<#
.SYNOPSIS
    Confere, SO LEITURA, se o Acesso Remoto completo (tela de login, bloqueio
    e reinicio) esta ativo em cada maquina: versao do agent, as 2 chaves do
    config.json e restos do teste antigo de driver.

.DESCRIPTION
    Nao muda nada nas maquinas: nao edita arquivo, nao reinicia servico.
    Usa POST /api/machines/:id/run (mesmo canal de read-agent-log.ps1), em
    lotes pequenos com pausa entre eles, pra nao concentrar carga no servidor.

    Resultado de cada maquina:
      OK            versao esperada, as 2 chaves ligadas e a marca gravada
      PENDENTE      respondeu, mas falta versao ou chave (coluna "falta")
      SEM RESPOSTA  nao respondeu a tempo -- rodar de novo so nela
      OFFLINE       nao consultada

.PARAMETER Versao
    Versao esperada (X.Y.Z). Default: a de agent/main.go.

.PARAMETER Filter
    Regex sobre o hostname (ex: "BOH"). Default: todas.

.PARAMETER MachineIds
    Lista de IDs, alternativa a -Filter.

.EXAMPLE
    .\verificar-acesso-remoto.ps1

.EXAMPLE
    .\verificar-acesso-remoto.ps1 -Filter '^(AUXILIAR-ASS|ASSBOH)$'
#>
param(
    [string]$Versao,
    [string]$Filter = ".",
    [string[]]$MachineIds,
    [ValidateRange(1, 20)][int]$Lote = 10,
    [int]$PausaSecs = 3,
    [string]$PastaRelatorio = "F:\Temp",
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath = (Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt")
)

$ErrorActionPreference = "Stop"

if ($ServidorURL -notmatch '^https://') { throw "ServidorURL precisa ser https (admin secret vai no header)." }
if (-not (Test-Path $AdminSecretPath)) { throw "Admin secret nao encontrado em $AdminSecretPath" }
$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
if (-not $adminSecret) { throw "Nao consegui extrair o valor de $AdminSecretPath" }

if (-not $Versao) {
    $mainGo = Get-Content (Join-Path $PSScriptRoot "..\agent\main.go") -Raw
    if ($mainGo -notmatch 'Version\s*=\s*"(\d+\.\d+\.\d+)"') { throw "Nao achei a Version em agent/main.go -- passe -Versao" }
    $Versao = $Matches[1]
}

# So leitura. Saida = 1 linha JSON curta.
$remoteScript = @'
$o = [ordered]@{ live = $null; sz = $null; marca = $null; sha = ''; driver = $null; modoTeste = $null; erro = '' }
try {
    $svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
    $exe = ($svc.PathName -replace '"','').Trim()
    $cfg = Get-Content (Join-Path (Split-Path $exe) 'config.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    $o.live  = [bool]$cfg.featureLiveAccess
    $o.sz    = [bool]$cfg.featureSessionZeroCapture
    $o.marca = [bool]$cfg.remoteAccessDefaultsApplied
    $o.sha   = (Get-FileHash $exe -Algorithm SHA256).Hash.Substring(0,16).ToLower()
    $o.driver = @(Get-ChildItem "$env:SystemRoot\System32\DriverStore\FileRepository" -Directory -Filter 'iddsampledriver.inf_*').Count -gt 0
    $opt = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control').SystemStartOptions
    $o.modoTeste = "$opt" -match 'TESTSIGNING'
} catch { $o.erro = "$($_.Exception.Message)" }
Write-Output ('@@' + ($o | ConvertTo-Json -Compress) + '@@')
'@
$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remoteScript))
$remoteCommand = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remoteCommand } | ConvertTo-Json

$maquinas = Invoke-RestMethod -Uri "$ServidorURL/api/machines" -Method Get -TimeoutSec 30
if ($MachineIds) {
    $alvo = @($maquinas | Where-Object { $MachineIds -contains $_.id })
} else {
    $alvo = @($maquinas | Where-Object { $_.hostname -match $Filter })
}
if ($alvo.Count -eq 0) { throw "Nenhuma maquina encontrada." }
$online = @($alvo | Where-Object { $_.status -eq 'online' })
Write-Host "Versao esperada: $Versao | $($online.Count) online, $($alvo.Count - $online.Count) offline. So leitura." -ForegroundColor Cyan

function New-Linha($m, $resultado, $falta, $r) {
    [PSCustomObject]@{
        hostname = $m.hostname; loja = $m.location; versao = $m.agentVersion
        resultado = $resultado; falta = $falta
        featureLiveAccess = $r.live; featureSessionZeroCapture = $r.sz; marca = $r.marca
        driverTeste = $r.driver; modoTeste = $r.modoTeste; sha = $r.sha; id = $m.id
    }
}

$linhas = @()
for ($i = 0; $i -lt $online.Count; $i += $Lote) {
    $fatia = @($online[$i..([Math]::Min($i + $Lote, $online.Count) - 1)])
    $jobs = @{}
    foreach ($m in $fatia) {
        $jobs[$m.id] = Start-Job -ScriptBlock {
            param($uri, $secret, $body)
            Invoke-RestMethod -Uri $uri -Method Post -Headers @{ "X-Admin-Secret" = $secret } `
                -ContentType "application/json" -Body $body -TimeoutSec 60
        } -ArgumentList "$ServidorURL/api/machines/$($m.id)/run", $adminSecret, $body
    }
    # O servidor responde em ate 35s; a folga cobre o inicio dos jobs.
    Wait-Job -Job @($jobs.Values) -Timeout 55 | Out-Null

    foreach ($m in $fatia) {
        $job = $jobs[$m.id]
        $r = $null; $motivo = 'sem resposta em 55s'
        if ($job.State -ne 'Running') {
            try {
                $resp = Receive-Job $job -ErrorAction Stop
                if ("$($resp.output)" -match '@@(\{.*\})@@') { $r = $Matches[1] | ConvertFrom-Json }
                else { $motivo = 'resposta fora do formato' }
            } catch { $motivo = $_.Exception.Message }
        }
        Stop-Job $job -ErrorAction SilentlyContinue | Out-Null
        Remove-Job $job -Force -ErrorAction SilentlyContinue

        if (-not $r) { $linhas += New-Linha $m 'SEM RESPOSTA' $motivo $null; continue }
        $falta = @()
        if ($r.erro) { $falta += "erro: $($r.erro)" }
        if ($m.agentVersion -ne $Versao) { $falta += "versao $($m.agentVersion)" }
        if (-not $r.erro) {
            if (-not $r.live)  { $falta += 'featureLiveAccess' }
            if (-not $r.sz)    { $falta += 'featureSessionZeroCapture' }
            # Sem a marca, o proximo start religa uma chave desligada a mao.
            if (-not $r.marca) { $falta += 'marca' }
        }
        $res = if ($falta.Count) { 'PENDENTE' } else { 'OK' }
        $linhas += New-Linha $m $res ($falta -join ', ') $r
    }
    Write-Host "  $([Math]::Min($i + $Lote, $online.Count))/$($online.Count) conferidas"
    if ($i + $Lote -lt $online.Count) { Start-Sleep -Seconds $PausaSecs }
}
foreach ($m in @($alvo | Where-Object { $_.status -ne 'online' })) {
    $linhas += New-Linha $m 'OFFLINE' "vista por ultimo $($m.lastSeen)" $null
}

Write-Host "`n=== RESUMO ===" -ForegroundColor Cyan
$linhas | Group-Object resultado | Sort-Object Name | ForEach-Object { Write-Host ("{0,-13} {1}" -f $_.Name, $_.Count) }
if ($linhas.Count -le 12) {
    $linhas | Format-List hostname, versao, resultado, falta, featureLiveAccess, featureSessionZeroCapture, marca, driverTeste, modoTeste, sha | Out-Host
} else {
    $linhas | Where-Object { $_.resultado -ne 'OK' } | Sort-Object resultado, hostname |
        Format-Table hostname, loja, versao, resultado, falta -AutoSize -Wrap | Out-Host
    $resto = @($linhas | Where-Object { $_.driverTeste -or $_.modoTeste })
    if ($resto.Count) { Write-Host "Com driver/Modo de Teste antigo: $($resto.hostname -join ', ')" -ForegroundColor Yellow }
}

if (-not (Test-Path $PastaRelatorio)) { New-Item -ItemType Directory -Path $PastaRelatorio | Out-Null }
$csv = Join-Path $PastaRelatorio "acesso-remoto-$(Get-Date -Format 'yyyyMMdd-HHmmss').csv"
$linhas | Export-Csv -Path $csv -NoTypeInformation -Encoding UTF8 -WarningAction SilentlyContinue
Write-Host "Lista completa: $csv"

$contagem = ($linhas | Group-Object resultado | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' '
Add-Content -Path (Join-Path $PSScriptRoot "..\.claude\decision.log") -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm')] MEDIUM | verificar-acesso-remoto.ps1 (so leitura, v$Versao) -> $contagem | razao: conferencia do rollout do Acesso Remoto completo"
