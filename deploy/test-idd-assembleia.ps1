<#
.SYNOPSIS
    Teste manual, faseado, do prototipo IDD (Indirect Display Driver) numa
    UNICA maquina real da loja Assembleia -- NUNCA fleet-wide, NUNCA via
    release:auto/update-publish (ver agent/CLAUDE.md "Agent -- Release
    Automatico"). Isto e pesquisa (Fase 0/0.5 de
    project_delirio_acesso_remoto_idd), nao deploy de producao.

.DESCRIPTION
    Dividido em fases porque a Fase B exige reboot da maquina (testsigning
    so vale depois de reiniciar) -- cada fase roda via run_powershell
    (mesmo canal/API de deploy/push-agent-to-machines.ps1), uma de cada vez,
    com confirmacao manual entre elas. NUNCA roda tudo de uma vez.

    FASE A (preparacao, sem risco): sobe driver (.inf/.dll/.cat) e o
           delirio-agent-idd-test.exe pro Azure Blob, checa testsigning
           atual da maquina alvo. Nao muda nada na maquina.
    FASE B (ALTO RISCO -- liga testsigning + reboot): so chamar com
           -Confirm explicito. Maquina fica inacessivel por alguns minutos
           (ver incidente documentado: ~15-20min, pode incluir Windows
           Update no meio).
    FASE C (instala driver + agent de teste): baixa do blob, pnputil
           /add-driver, troca o agent.exe via rename-trick (mesma tecnica
           de push-agent-to-machines.ps1 -- NUNCA Stop-Service aqui, mesmo
           bug documentado la: derruba o processo que esta rodando o
           proprio comando).
    FASE D (verificacao): aponta uma sessao de Acesso Remoto pra essa
           maquina no dashboard, depois roda isto pra confirmar no
           companion.log se o backend escolhido foi "idd".
    FASE E (rollback -- ALTO RISCO, reboot de novo): desliga testsigning,
           remove o driver, restaura o agent.exe original (.old que a
           Fase C preservou). Roda isso ANTES de a loja reabrir, nao
           importa o resultado do teste.

.NOTES
    Toda chamada via run_powershell grava MEDIUM em .claude/decision.log
    (mesma regra de push-agent-to-machines.ps1). Fases B e E sao HIGH
    (reboot + driver nao assinado) -- pedem -Confirm explicito, nunca
    rodam sem ele, mesmo que o resto do script passe limpo.

    Preferir uma maquina BOH/sem atendimento direto ao cliente na loja
    Assembleia -- Andre escolhe o ID exato na hora (19h, loja vazia).
#>
param(
    [Parameter(Mandatory)][ValidateSet("A", "B", "C", "D", "E")][string]$Phase,
    [Parameter(Mandatory)][string]$MachineId,
    [switch]$Confirm,
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$StorageAccount = "dtmanagerdr",
    [string]$Container = "deploy",
    [string]$AdminSecretPath = (Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt"),
    [string]$DriverDir = (Join-Path $PSScriptRoot "..\agent\driver-idd\x64\Debug\IddSampleDriver"),
    [string]$AgentExePath = (Join-Path $PSScriptRoot "..\agent\delirio-agent-idd-test.exe"),
    # Fase C: URLs impressas pela Fase A (evita editar o script na mao).
    [string]$InfUrl,
    [string]$DllUrl,
    [string]$CatUrl,
    [string]$AgentUrl
)

$ErrorActionPreference = "Stop"

if ($ServidorURL -notmatch '^https://') { throw "ServidorURL precisa ser https (admin secret vai no header)." }
if (-not (Test-Path $AdminSecretPath)) { throw "Admin secret nao encontrado em $AdminSecretPath" }
$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
if (-not $adminSecret) { throw "Nao consegui extrair o valor de $AdminSecretPath" }

function Invoke-RemoteScript {
    param([string]$Script, [int]$WaitTimeoutSec = 25)
    $body = @{ script = $Script } | ConvertTo-Json
    $job = Start-Job -ScriptBlock {
        param($uri, $secret, $body)
        Invoke-RestMethod -Uri $uri -Method Post `
            -Headers @{ "X-Admin-Secret" = $secret } -ContentType "application/json" `
            -Body $body -TimeoutSec 60
    } -ArgumentList "$ServidorURL/api/machines/$MachineId/run", $adminSecret, $body

    $logLine = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm')] MEDIUM | test-idd-assembleia.ps1 Fase $Phase -> maquina $MachineId | razao: teste manual isolado do prototipo IDD, nao fleet-wide"
    $logMutex = New-Object System.Threading.Mutex($false, "Global\DelirioDecisionLogMutex")
    try {
        $logMutex.WaitOne(5000) | Out-Null
        Add-Content -Path (Join-Path $PSScriptRoot "..\.claude\decision.log") -Value $logLine
    } finally {
        $logMutex.ReleaseMutex()
        $logMutex.Dispose()
    }

    if (Wait-Job $job -Timeout $WaitTimeoutSec) {
        try { return Receive-Job $job -ErrorAction Stop }
        catch { Write-Host "ERRO: $($_.Exception.Message)" -ForegroundColor Red; return $null }
        finally { Stop-Job $job -ErrorAction SilentlyContinue | Out-Null; Remove-Job $job -Force -ErrorAction SilentlyContinue }
    } else {
        Write-Host "sem resposta em ${WaitTimeoutSec}s -- disparado, confirmar manualmente depois" -ForegroundColor Yellow
        Stop-Job $job -ErrorAction SilentlyContinue | Out-Null
        Remove-Job $job -Force -ErrorAction SilentlyContinue
        return $null
    }
}

function Upload-ToBlob {
    param([string]$FilePath, [string]$BlobName)
    $accountKey = az storage account keys list --account-name $StorageAccount --query "[0].value" -o tsv
    if ($LASTEXITCODE -ne 0 -or -not $accountKey) { throw "Nao consegui obter a account key de $StorageAccount." }
    az storage blob upload --account-name $StorageAccount --account-key $accountKey `
        --container-name $Container --name $BlobName --file $FilePath --overwrite true | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Upload falhou pra $BlobName (exit $LASTEXITCODE)." }
    $expiry = (Get-Date).ToUniversalTime().AddHours(3).ToString("yyyy-MM-ddTHH:mmZ")
    $sas = az storage blob generate-sas --account-name $StorageAccount --account-key $accountKey `
        --container-name $Container --name $BlobName --permissions r --expiry $expiry --https-only -o tsv
    if ($LASTEXITCODE -ne 0 -or -not $sas) { throw "Nao consegui gerar SAS pra $BlobName." }
    return "https://$StorageAccount.blob.core.windows.net/$Container/$BlobName" + "?" + $sas
}

switch ($Phase) {

    "A" {
        Write-Host "FASE A: upload driver + agent de teste pro blob, checagem de testsigning atual." -ForegroundColor Cyan
        if (-not (Test-Path (Join-Path $DriverDir "IddSampleDriver.inf"))) { throw "Driver nao buildado em $DriverDir" }
        if (-not (Test-Path $AgentExePath)) { throw "Agent de teste nao encontrado em $AgentExePath" }

        $stamp = Get-Date -Format yyyyMMdd-HHmmss
        $infUrl = Upload-ToBlob (Join-Path $DriverDir "IddSampleDriver.inf") "idd-test-$stamp.inf"
        $dllUrl = Upload-ToBlob (Join-Path $DriverDir "IddSampleDriver.dll") "idd-test-$stamp.dll"
        $catUrl = Upload-ToBlob (Join-Path $DriverDir "iddsampledriver.cat") "idd-test-$stamp.cat"
        $agentUrl = Upload-ToBlob $AgentExePath "idd-test-agent-$stamp.exe"

        Write-Host "`nURLs geradas (validas 3h) -- salve pra usar na Fase C:" -ForegroundColor Green
        @{ inf = $infUrl; dll = $dllUrl; cat = $catUrl; agent = $agentUrl } | ConvertTo-Json | Write-Host

        $status = Invoke-RemoteScript -Script 'bcdedit /enum | Select-String "testsigning"'
        Write-Host "`nTestsigning atual na maquina alvo:" -ForegroundColor Cyan
        $status | ConvertTo-Json -Compress | Write-Host
    }

    "B" {
        if (-not $Confirm) { throw "Fase B liga testsigning + REBOOT (HIGH risk). Rode com -Confirm explicito depois de confirmar com Andre." }
        Write-Host "FASE B: ligando testsigning + reboot em 60s." -ForegroundColor Yellow
        $script = 'bcdedit /set testsigning on; shutdown /r /t 60 /c "Teste IDD Delirio Manager - reboot programado"'
        Invoke-RemoteScript -Script $script
        Write-Host "Reboot disparado. Maquina pode ficar fora por 15-20min (ver incidente documentado). Esperar reconectar (GET /api/machines) antes da Fase C." -ForegroundColor Yellow
    }

    "C" {
        Write-Host "FASE C: instala driver + troca agent.exe." -ForegroundColor Cyan
        if (-not $InfUrl -or -not $DllUrl -or -not $CatUrl -or -not $AgentUrl) {
            throw "Passe -InfUrl/-DllUrl/-CatUrl/-AgentUrl com o que a Fase A imprimiu."
        }
        if (-not $Confirm) { throw "Instala driver nao assinado numa maquina real. Rode com -Confirm." }

        # DisplaySwitch.exe /extend abaixo roda no contexto do processo
        # DelirioAgent (SYSTEM/Session 0) -- NAO necessariamente afeta a
        # sessao INTERATIVA de um usuario eventualmente logado na tela
        # (mesma classe de limitacao de sessao que motivou toda a Fase 0:
        # comandos de SYSTEM nem sempre alcancam a sessao do usuario). Se a
        # Fase D mostrar que o monitor virtual nunca ficou "estendido" de
        # verdade, estender manualmente (fisicamente ou via RDP/Zamak real)
        # antes de testar de novo -- nao e bug deste script, e limitacao
        # conhecida do mecanismo.
        $remote = @'
$ErrorActionPreference = "Stop"
$tmpDir = "$env:TEMP\idd-test"
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
Invoke-WebRequest -Uri "__INF_URL__" -OutFile "$tmpDir\IddSampleDriver.inf" -TimeoutSec 20
Invoke-WebRequest -Uri "__DLL_URL__" -OutFile "$tmpDir\IddSampleDriver.dll" -TimeoutSec 20
Invoke-WebRequest -Uri "__CAT_URL__" -OutFile "$tmpDir\iddsampledriver.cat" -TimeoutSec 20
Invoke-WebRequest -Uri "__AGENT_URL__" -OutFile "$tmpDir\delirio-agent-idd-test.exe" -TimeoutSec 20
'@
        $remote = $remote.Replace('__INF_URL__', $InfUrl).Replace('__DLL_URL__', $DllUrl).Replace('__CAT_URL__', $CatUrl).Replace('__AGENT_URL__', $AgentUrl)
        $remote += @'

$pnpOut = pnputil /add-driver "$tmpDir\IddSampleDriver.inf" /install 2>&1
Write-Output "pnputil: $pnpOut"
if ($LASTEXITCODE -ne 0) { throw "pnputil /add-driver falhou (exit $LASTEXITCODE): $pnpOut" }

$len = (Get-Item "$tmpDir\delirio-agent-idd-test.exe").Length
if ($len -lt 1000000) { throw "download do agent suspeito: $len bytes" }
$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
if (-not $svc) { throw "Servico DelirioAgent nao encontrado" }
if ($svc.PathName -notmatch '^"([^"]+)"') { throw "PathName inesperado: $($svc.PathName)" }
$exePath = $matches[1]
$oldPath = "$exePath.idd-test-backup"
$targetPid = $svc.ProcessId
Remove-Item $oldPath -Force -ErrorAction SilentlyContinue
Rename-Item $exePath $oldPath -Force
Move-Item "$tmpDir\delirio-agent-idd-test.exe" $exePath -Force
if ($targetPid -and $targetPid -ne 0) { Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue }

DisplaySwitch.exe /extend
Write-Output "OK: driver instalado, agent de teste em $exePath (original em $oldPath), display estendido"
'@
        $remoteFilled = $remote
        $remoteB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remoteFilled))
        $cmd = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $remoteB64
        Invoke-RemoteScript -Script $cmd -WaitTimeoutSec 40
    }

    "D" {
        Write-Host "FASE D: abra uma sessao de Acesso Remoto pra esta maquina no dashboard AGORA, espere ~5s, depois confirme aqui." -ForegroundColor Cyan
        Read-Host "Sessao aberta? Enter pra checar o log"
        $script = @'
$candidates = @("$env:ProgramFiles\DelirioAgent\companion.log", "$env:TEMP\companion.log")
foreach ($p in $candidates) {
    if (Test-Path $p) {
        Write-Output "--- $p ---"
        Get-Content $p -Tail 30
    }
}
'@
        $result = Invoke-RemoteScript -Script $script
        Write-Host "`nLog do companion (procure por 'usando backend de captura idd'):" -ForegroundColor Green
        $result | ConvertTo-Json -Compress | Write-Host
    }

    "E" {
        if (-not $Confirm) { throw "Fase E desliga testsigning + REBOOT (HIGH risk) e restaura o agent original. Rode com -Confirm, sempre ANTES da loja reabrir, independente do resultado do teste." }
        Write-Host "FASE E: rollback -- restaura agent.exe original, remove driver, desliga testsigning, reboot." -ForegroundColor Yellow
        $script = @'
$ErrorActionPreference = "Stop"
$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
if (-not $svc) { throw "Servico DelirioAgent nao encontrado" }
if ($svc.PathName -notmatch '^"([^"]+)"') { throw "PathName inesperado: $($svc.PathName)" }
$exePath = $matches[1]
$backupPath = "$exePath.idd-test-backup"
if (Test-Path $backupPath) {
    $targetPid = $svc.ProcessId
    $failedPath = "$exePath.idd-test-failed"
    Remove-Item $failedPath -Force -ErrorAction SilentlyContinue
    Rename-Item $exePath $failedPath -Force
    Rename-Item $backupPath $exePath -Force
    if ($targetPid -and $targetPid -ne 0) { Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue }
    Write-Output "agent.exe original restaurado (exe de teste renomeado pra $failedPath)"
} else {
    Write-Output "AVISO: backup do agent original nao encontrado em $backupPath -- nao restaurado"
}
$pub = (pnputil /enum-drivers | Select-String -Pattern "IddSampleDriver.inf" -Context 2,0)
Write-Output "drivers publicados com IddSampleDriver: $pub"
bcdedit /set testsigning off
shutdown /r /t 60 /c "Teste IDD Delirio Manager - rollback, reboot programado"
'@
        Invoke-RemoteScript -Script $script
        Write-Host "Rollback disparado (restaura agent + desliga testsigning + reboot). Remova o driver manualmente (pnputil /delete-driver oemXX.inf) se o enum-drivers acima mostrar ele publicado -- o nome oemXX.inf muda a cada instalacao." -ForegroundColor Yellow
    }
}
