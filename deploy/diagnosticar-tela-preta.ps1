<#
.SYNOPSIS
    Diagnostico SO LEITURA de tela preta no Acesso Remoto de UMA maquina:
    processos do agent (inclusive companion orfao), sessoes do Windows, placas
    de video, monitores, energia da tela e o fim dos 3 logs.

.DESCRIPTION
    Nao muda nada na maquina: nao mata processo, nao edita arquivo, nao
    reinicia servico. Usa POST /api/machines/:id/run (mesmo canal de
    read-agent-log.ps1), em varias leituras curtas: o agent corta a saida em
    8000 caracteres e o PowerShell em 30s.

    Os comandos vao em TEXTO ABERTO de proposito. Codificado em base64 com
    Invoke-Expression, o Defender bloqueou como Trojan:PowerShell/Powdow
    (falso positivo, 23/12/2026).

    O relatorio fica em -PastaRelatorio. Tem nome de usuario do Windows: nao
    commitar (o repo e publico).

.PARAMETER Maquina
    Hostname exato (ex: DANIELA-ESC).

.EXAMPLE
    .\diagnosticar-tela-preta.ps1 -Maquina DANIELA-ESC
#>
param(
    [Parameter(Mandatory)][string]$Maquina,
    [string]$PastaRelatorio = "F:\Temp",
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath
)

$ErrorActionPreference = "Stop"
# Fora do param(): no PS 5.1 com -File, $PSScriptRoot chega vazio la dentro.
if (-not $AdminSecretPath) { $AdminSecretPath = Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt" }

if ($ServidorURL -notmatch '^https://') { throw "ServidorURL precisa ser https (admin secret vai no header)." }
if (-not (Test-Path $AdminSecretPath)) { throw "Admin secret nao encontrado em $AdminSecretPath" }
$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
if (-not $adminSecret) { throw "Nao consegui extrair o valor de $AdminSecretPath" }

# So leitura. $dir = pasta do agent na maquina.
$comum = @'
$ErrorActionPreference = 'SilentlyContinue'
$svc = Get-CimInstance Win32_Service -Filter "Name='DelirioAgent'"
$dir = Split-Path ($svc.PathName -replace '"','').Trim()
'@

$geral = $comum + @'

$so = Get-CimInstance Win32_OperatingSystem
'=== GERAL'
"agora $(Get-Date -Format 's') | boot $($so.LastBootUpTime.ToString('s')) | servico pid=$($svc.ProcessId) $($svc.State)"
'=== PROCESSOS DO AGENT'
Get-CimInstance Win32_Process -Filter "Name='delirio-agent.exe'" | ForEach-Object {
    $modo = if ($_.CommandLine -match '--system-session') { 'companion-SYSTEM' } elseif ($_.CommandLine -match '--companion') { 'companion-usuario' } else { 'servico' }
    $orfao = if ($modo -ne 'servico' -and $_.ParentProcessId -ne $svc.ProcessId) { ' ORFAO' } else { '' }
    "$modo pid=$($_.ProcessId) pai=$($_.ParentProcessId) sessao=$($_.SessionId) inicio=$($_.CreationDate.ToString('s')) ramMB=$([int]($_.WorkingSetSize/1MB))$orfao"
}
'=== SESSOES'
query session
'=== TELA DE BLOQUEIO'
Get-Process LogonUI, LockApp | ForEach-Object { "$($_.Name) pid=$($_.Id) sessao=$($_.SessionId) inicio=$($_.StartTime.ToString('s'))" }
'=== PLACAS DE VIDEO'
Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) | driver $($_.DriverVersion) | $($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution) | $($_.Status) cod $($_.ConfigManagerErrorCode)" }
'=== MONITORES'
Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorConnectionParams | ForEach-Object { "$($_.InstanceName) ativo=$($_.Active) conexao=$($_.VideoOutputTechnology)" }
'=== ENERGIA DA TELA (segundos em hexa: tomada, bateria)'
'apagar tela:'
powercfg /q SCHEME_CURRENT SUB_VIDEO 3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e | Select-String '0x' | Select-Object -Last 2 | ForEach-Object { "$_".Trim() }
'apagar tela bloqueada:'
powercfg /q SCHEME_CURRENT SUB_VIDEO 8ec4b3a5-6868-48c2-be75-4f3044be88a7 | Select-String '0x' | Select-Object -Last 2 | ForEach-Object { "$_".Trim() }
'@

# Pagina 1 = linhas mais novas. Cada pagina cabe no limite de saida do agent.
function New-LeituraLog([string]$obterArquivo, [string]$filtro, [int]$pagina) {
    $comum + @"

`$arq = $obterArquivo
if (-not `$arq) { 'log nao existe'; return }
`$l = @(Get-Content `$arq.FullName -Encoding UTF8 -Tail 3000 | Where-Object { `$_ -match '$filtro' -and `$_ -notmatch 'falha ao injetar|BI_BITFIELDS' } | ForEach-Object { `$_ -replace '([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}', '`$1' })
`$fim = `$l.Count - 1 - $(($pagina - 1) * 40)
if (`$fim -lt 0) { return }
`$l[([Math]::Max(0, `$fim - 39))..`$fim] | ForEach-Object { if (`$_.Length -gt 190) { `$_.Substring(0, 190) } else { `$_ } }
"@
}

$leituras = @(
    @{ titulo = $null; script = $geral }
    foreach ($p in 3, 2, 1) { @{ titulo = "companion-system.log, pagina $p"; script = New-LeituraLog "Get-Item (Join-Path `$dir 'companion-system.log')" '.' $p } }
    foreach ($p in 2, 1) { @{ titulo = "companion.log (usuario), pagina $p"; script = New-LeituraLog "Get-Item (Join-Path `$dir 'companion.log'), 'C:\Users\*\AppData\Local\Temp\companion.log' | Sort-Object LastWriteTime | Select-Object -Last 1" '.' $p } }
    foreach ($p in 2, 1) { @{ titulo = "agent.log (filtrado), pagina $p"; script = New-LeituraLog "Get-Item (Join-Path `$dir 'agent.log')" '(?i)companion|live-session|sessionWatch|Update|Agent.*inici' $p } }
)

$alvo = @(Invoke-RestMethod -Uri "$ServidorURL/api/machines" -Method Get -TimeoutSec 30 | ForEach-Object { $_ } | Where-Object { $_.hostname -eq $Maquina })
if ($alvo.Count -ne 1) { throw "Esperava 1 maquina com hostname '$Maquina', achei $($alvo.Count)." }
if ($alvo[0].status -ne 'online') { throw "$Maquina esta offline (vista por ultimo $($alvo[0].lastSeen))." }

$texto = New-Object System.Text.StringBuilder
Write-Host "Lendo $Maquina (so leitura, 1 a 3 minutos)..." -ForegroundColor Cyan
foreach ($l in $leituras) {
    if ($l.titulo) { [void]$texto.AppendLine("=== $($l.titulo)") }
    try {
        $resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($alvo[0].id)/run" -Method Post `
            -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json; charset=utf-8" `
            -Body (@{ script = $l.script } | ConvertTo-Json) -TimeoutSec 60
        $saida = "$($resp.output)"
    } catch { $saida = "FALHOU: $($_.Exception.Message)" }
    [void]$texto.AppendLine($saida)
    if ($l.titulo) { Write-Host "  $($l.titulo): $(@($saida -split "`n").Count) linhas" } else { Write-Host $saida }
}

if (-not (Test-Path $PastaRelatorio)) { New-Item -ItemType Directory -Path $PastaRelatorio | Out-Null }
$arquivo = Join-Path $PastaRelatorio "tela-preta-$Maquina-$(Get-Date -Format 'yyyyMMdd-HHmmss').txt"
[System.IO.File]::WriteAllText($arquivo, $texto.ToString(), (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Relatorio completo: $arquivo" -ForegroundColor Green
Add-Content -Path (Join-Path $PSScriptRoot "..\.claude\decision.log") -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm')] MEDIUM | diagnosticar-tela-preta.ps1 (so leitura) -> $Maquina | razao: tela preta intermitente no Acesso Remoto"
