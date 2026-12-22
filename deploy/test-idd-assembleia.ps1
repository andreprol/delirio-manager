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
    FASE L (so leitura, companion SYSTEM / tela de login sem driver):
           flags do config.json, sessao do console, processos
           delirio-agent.exe (sessao, dono, --system-session), LogonUI e o
           fim do companion-system.log + linhas do agent.log sobre o
           companion SYSTEM. Rodar logo depois de abrir o Acesso Remoto.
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
    [Parameter(Mandatory)][ValidateSet("A", "B", "C", "D", "E", "U", "S", "L")][string]$Phase,
    [Parameter(Mandatory)][string]$MachineId,
    [switch]$Confirm,
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$StorageAccount = "dtmanagerdr",
    [string]$Container = "deploy",
    [string]$AdminSecretPath = (Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt"),
    [string]$DriverDir = (Join-Path $PSScriptRoot "..\agent\driver-idd\x64\Debug\IddSampleDriver"),
    [string]$AgentExePath = (Join-Path $PSScriptRoot "..\agent\delirio-agent-idd-test.exe"),
    # Cert de teste gerado pelo MSBuild (WDKTestCert <host>). Sem confiar ele em
    # Root+TrustedPublisher o pnputil falha com CERT_E_UNTRUSTEDROOT (visto ao
    # vivo em AUXILIAR-ASS 09/12 e ESTOQUE-ASS 10/12).
    [string]$CertPath = (Join-Path $PSScriptRoot "..\agent\driver-idd\x64\Debug\IddSampleDriver.cer"),
    # Fase C: URLs impressas pela Fase A (evita editar o script na mao).
    [string]$InfUrl,
    [string]$DllUrl,
    [string]$CatUrl,
    [string]$AgentUrl,
    [string]$CertUrl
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
        if (-not (Test-Path $CertPath)) { throw "Cert de teste nao encontrado em $CertPath" }

        $stamp = Get-Date -Format yyyyMMdd-HHmmss
        $infUrl = Upload-ToBlob (Join-Path $DriverDir "IddSampleDriver.inf") "idd-test-$stamp.inf"
        $dllUrl = Upload-ToBlob (Join-Path $DriverDir "IddSampleDriver.dll") "idd-test-$stamp.dll"
        $catUrl = Upload-ToBlob (Join-Path $DriverDir "iddsampledriver.cat") "idd-test-$stamp.cat"
        $agentUrl = Upload-ToBlob $AgentExePath "idd-test-agent-$stamp.exe"
        $certUrl = Upload-ToBlob $CertPath "idd-test-cert-$stamp.cer"

        Write-Host "`nURLs geradas (validas 3h) -- salve pra usar na Fase C:" -ForegroundColor Green
        $urls = [ordered]@{ inf = $infUrl; dll = $dllUrl; cat = $catUrl; agent = $agentUrl; cert = $certUrl }
        $urls | ConvertTo-Json | Write-Host
        # Fase C le daqui sozinha (copiar SAS de print/terminal na mao corrompe a assinatura).
        # .secrets/ esta no .gitignore -- SAS de leitura, 3h, mas nao vai pro repo publico.
        $urlsFile = Join-Path $PSScriptRoot "..\.secrets\idd-urls-$MachineId.json"
        $urls | ConvertTo-Json | Set-Content -Path $urlsFile -Encoding UTF8
        Write-Host "URLs salvas em $urlsFile (Fase C usa automaticamente)." -ForegroundColor Green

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
        $urlsFile = Join-Path $PSScriptRoot "..\.secrets\idd-urls-$MachineId.json"
        if (-not $InfUrl -and (Test-Path $urlsFile)) {
            $u = Get-Content $urlsFile -Raw | ConvertFrom-Json
            $InfUrl = $u.inf; $DllUrl = $u.dll; $CatUrl = $u.cat; $AgentUrl = $u.agent; $CertUrl = $u.cert
            Write-Host "URLs lidas de $urlsFile (gravado $((Get-Item $urlsFile).LastWriteTime), SAS vale 3h)." -ForegroundColor Cyan
        }
        if (-not $InfUrl -or -not $DllUrl -or -not $CatUrl -or -not $AgentUrl -or -not $CertUrl) {
            throw "Rode a Fase A antes (grava $urlsFile) ou passe -InfUrl/-DllUrl/-CatUrl/-AgentUrl/-CertUrl."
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
        # URL entra literal no script que roda como SYSTEM: so aceitar SAS do nosso blob.
        $urlPattern = '^https://' + [regex]::Escape("$StorageAccount.blob.core.windows.net/$Container/") + '[\w\-.]+\?[\w%&=:\-.]+$'
        foreach ($u in @($InfUrl, $DllUrl, $CatUrl, $AgentUrl, $CertUrl)) {
            if ($u -notmatch $urlPattern) { throw "URL fora do padrao esperado do blob: $u" }
        }
        $remote = @'
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # barra de progresso deixa Invoke-WebRequest MUITO lento no PS 5.1 (timeout do agent e 30s)
$tmpDir = "$env:windir\Temp\idd-test"
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
$logFile = "$tmpDir\fase-c.log"
function Log([string]$m) { $l = "[$(Get-Date -Format 'HH:mm:ss')] $m"; Add-Content -Path $logFile -Value $l; Write-Output $l }

$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
if (-not $svc) { throw "Servico DelirioAgent nao encontrado" }
if ($svc.PathName -notmatch '^"([^"]+)"') { throw "PathName inesperado: $($svc.PathName)" }
$exePath = $matches[1]
$oldPath = "$exePath.idd-test-backup"
# Rodar a Fase C 2x sobrescreveria o backup do agent ORIGINAL com o exe de teste.
if (Test-Path $oldPath) { throw "backup ja existe em $oldPath -- Fase C ja aplicada nesta maquina, rode a Fase E antes de repetir" }

Invoke-WebRequest -UseBasicParsing -Uri "__INF_URL__" -OutFile "$tmpDir\IddSampleDriver.inf" -TimeoutSec 20
Invoke-WebRequest -UseBasicParsing -Uri "__DLL_URL__" -OutFile "$tmpDir\IddSampleDriver.dll" -TimeoutSec 20
Invoke-WebRequest -UseBasicParsing -Uri "__CAT_URL__" -OutFile "$tmpDir\iddsampledriver.cat" -TimeoutSec 20
Invoke-WebRequest -UseBasicParsing -Uri "__CERT_URL__" -OutFile "$tmpDir\IddSampleDriver.cer" -TimeoutSec 20
Invoke-WebRequest -UseBasicParsing -Uri "__AGENT_URL__" -OutFile "$tmpDir\delirio-agent-idd-test.exe" -TimeoutSec 20
$len = (Get-Item "$tmpDir\delirio-agent-idd-test.exe").Length
if ($len -lt 1000000) { throw "download do agent suspeito: $len bytes" }
Log "downloads ok (agent $len bytes)"

# Nativos com EAP=Continue: no PS 5.1, stderr via 2>&1 sob Stop vira excecao
# antes do check de $LASTEXITCODE (mensagem inutil).
$ErrorActionPreference = "Continue"
foreach ($store in @("Root", "TrustedPublisher")) {
    $certOut = certutil -addstore -f $store "$tmpDir\IddSampleDriver.cer" 2>&1
    if ($LASTEXITCODE -ne 0) { throw "certutil -addstore $store falhou (exit $LASTEXITCODE): $certOut" }
}
Log "cert de teste confiado (Root+TrustedPublisher)"
$pnpOut = pnputil /add-driver "$tmpDir\IddSampleDriver.inf" /install 2>&1
Log "pnputil (exit $LASTEXITCODE): $pnpOut"
if ($LASTEXITCODE -ne 0) { throw "pnputil /add-driver falhou (exit $LASTEXITCODE): $pnpOut" }
DisplaySwitch.exe /extend
$ErrorActionPreference = "Stop"

$targetPid = $svc.ProcessId
Rename-Item $exePath $oldPath -Force
Move-Item "$tmpDir\delirio-agent-idd-test.exe" $exePath -Force
Log "OK: agent de teste em $exePath (original em $oldPath). Matando agent atual (PID $targetPid) -- esta saida pode nao voltar pro servidor, ver $logFile"
# POR ULTIMO: mata o proprio agent que esta executando este script.
if ($targetPid -and $targetPid -ne 0) { Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue }
'@
        $remote = $remote.Replace('__INF_URL__', $InfUrl).Replace('__DLL_URL__', $DllUrl).Replace('__CAT_URL__', $CatUrl).Replace('__AGENT_URL__', $AgentUrl).Replace('__CERT_URL__', $CertUrl)
        $remoteB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remote))
        $cmd = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $remoteB64
        Invoke-RemoteScript -Script $cmd -WaitTimeoutSec 40
        Write-Host "`n'sem resposta' aqui e ESPERADO (o script mata o agent no fim pra trocar o exe). NAO rode a Fase C de novo -- confirme o agent voltando online no dashboard e rode a Fase D (ela mostra $env:windir\Temp\idd-test\fase-c.log)." -ForegroundColor Yellow
    }

    "U" {
        # Fase U: troca SO o agent de teste por um build novo (driver/cert/
        # testsigning ja aplicados pela Fase C). Nao toca no backup do agent
        # ORIGINAL (.idd-test-backup) -- a Fase E continua restaurando ele.
        Write-Host "FASE U: atualiza so o agent de teste (rode a Fase A antes pra subir o exe novo)." -ForegroundColor Cyan
        $urlsFile = Join-Path $PSScriptRoot "..\.secrets\idd-urls-$MachineId.json"
        if (-not $AgentUrl -and (Test-Path $urlsFile)) {
            $u = Get-Content $urlsFile -Raw | ConvertFrom-Json
            $AgentUrl = $u.agent
            # Driver novo vai junto (21/12: fix de permissao do IPC no Driver.cpp).
            if (-not $InfUrl) { $InfUrl = $u.inf }
            if (-not $DllUrl) { $DllUrl = $u.dll }
            if (-not $CatUrl) { $CatUrl = $u.cat }
            Write-Host "URLs lidas de $urlsFile (gravado $((Get-Item $urlsFile).LastWriteTime), SAS vale 3h)." -ForegroundColor Cyan
        }
        if (-not $AgentUrl) { throw "Rode a Fase A antes ou passe -AgentUrl." }
        $urlPattern = '^https://' + [regex]::Escape("$StorageAccount.blob.core.windows.net/$Container/") + '[\w\-.]+\?[\w%&=:\-.]+$'
        foreach ($x in @($AgentUrl, $InfUrl, $DllUrl, $CatUrl)) {
            if ($x -and $x -notmatch $urlPattern) { throw "URL fora do padrao esperado do blob: $x" }
        }
        $nDrv = @(@($InfUrl, $DllUrl, $CatUrl) | Where-Object { $_ }).Count
        if ($nDrv -ne 0 -and $nDrv -ne 3) { throw "URLs do driver incompletas ($nDrv de 3: inf/dll/cat) -- rode a Fase A de novo." }
        $atualizaDriver = ($nDrv -eq 3)
        Write-Host ("Driver: " + $(if ($atualizaDriver) { "sera atualizado junto (pnputil /add-driver /install)" } else { "mantido (sem URLs de .inf/.dll/.cat)" })) -ForegroundColor Cyan
        if (-not $Confirm) { throw "Troca o agent em execucao numa maquina real. Rode com -Confirm." }
        $remote = @'
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$tmpDir = "$env:windir\Temp\idd-test"
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
$logFile = "$tmpDir\fase-u.log"
function Log([string]$m) { $l = "[$(Get-Date -Format 'HH:mm:ss')] $m"; Add-Content -Path $logFile -Value $l; Write-Output $l }
$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
if (-not $svc) { throw "Servico DelirioAgent nao encontrado" }
if ($svc.PathName -notmatch '^"([^"]+)"') { throw "PathName inesperado: $($svc.PathName)" }
$exePath = $matches[1]
if (-not (Test-Path "$exePath.idd-test-backup")) { throw "sem $exePath.idd-test-backup -- Fase C nao aplicada aqui, use a Fase C" }
# Driver ANTES do exe: se o pnputil falhar, nada e trocado (throw para tudo).
# Sem sessao de Acesso Remoto aberta o SwDevice nao existe, entao o driver
# novo (DriverVer mais novo) so passa a valer na proxima sessao.
if ("__INF_URL__" -ne "") {
    $drvDir = "$tmpDir\drv-u"
    if (Test-Path $drvDir) { Remove-Item $drvDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $drvDir | Out-Null
    Invoke-WebRequest -UseBasicParsing -Uri "__INF_URL__" -OutFile "$drvDir\IddSampleDriver.inf" -TimeoutSec 20
    Invoke-WebRequest -UseBasicParsing -Uri "__DLL_URL__" -OutFile "$drvDir\IddSampleDriver.dll" -TimeoutSec 20
    Invoke-WebRequest -UseBasicParsing -Uri "__CAT_URL__" -OutFile "$drvDir\iddsampledriver.cat" -TimeoutSec 20
    # PS 5.1 + EAP Stop: linha no stderr do pnputil vira excecao antes do Log
    # (mesmo problema documentado na Fase C).
    $ErrorActionPreference = "Continue"
    $pnpOut = (pnputil /add-driver "$drvDir\IddSampleDriver.inf" /install 2>&1) -join " | "
    $pnpExit = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    Log "pnputil /add-driver (exit $pnpExit): $pnpOut"
    if ($pnpExit -ne 0 -and $pnpExit -ne 3010) { throw "pnputil falhou (exit $pnpExit) -- exe NAO trocado" }
}
Invoke-WebRequest -UseBasicParsing -Uri "__AGENT_URL__" -OutFile "$tmpDir\delirio-agent-idd-test.exe" -TimeoutSec 20
$len = (Get-Item "$tmpDir\delirio-agent-idd-test.exe").Length
if ($len -lt 1000000) { throw "download do agent suspeito: $len bytes" }
$prevPath = "$exePath.idd-test-prev"
if (Test-Path $prevPath) { Remove-Item $prevPath -Force }
$targetPid = $svc.ProcessId
Rename-Item $exePath $prevPath -Force
Move-Item "$tmpDir\delirio-agent-idd-test.exe" $exePath -Force
Log "OK: agent de teste novo ($len bytes) em $exePath (build anterior em $prevPath). Matando agent atual (PID $targetPid)"
if ($targetPid -and $targetPid -ne 0) { Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue }
'@
        $remote = $remote.Replace('__AGENT_URL__', $AgentUrl)
        if ($atualizaDriver) {
            $remote = $remote.Replace('__INF_URL__', $InfUrl).Replace('__DLL_URL__', $DllUrl).Replace('__CAT_URL__', $CatUrl)
        } else {
            $remote = $remote.Replace('__INF_URL__', '').Replace('__DLL_URL__', '').Replace('__CAT_URL__', '')
        }
        $remoteB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remote))
        $cmd = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $remoteB64
        Invoke-RemoteScript -Script $cmd -WaitTimeoutSec 60
        Write-Host "`n'sem resposta'/504 aqui e ESPERADO (agent morto pra trocar o exe). Espere voltar online e rode a Fase D." -ForegroundColor Yellow
    }

    "D" {
        Write-Host "FASE D: abra uma sessao de Acesso Remoto pra esta maquina no dashboard AGORA, espere ~5s, depois confirme aqui." -ForegroundColor Cyan
        Read-Host "Sessao aberta? Enter pra checar o log"
        $script = @'
$candidates = @("$env:ProgramFiles\DelirioAgent\companion.log", "$env:TEMP\companion.log", "$env:windir\Temp\idd-test\fase-c.log", "$env:windir\Temp\idd-test\fase-u.log", "$env:windir\Temp\idd-test\rollback.log")
# Filtra: o GDI loga 1 aviso BI_BITFIELDS por frame e afoga o -Tail (visto
# ao vivo 10/12). So as linhas que dizem QUAL backend e POR QUE.
$pat = '(?i)idd|backend de captura|Companion iniciado|DXGI|session-zero|SwDevice'
foreach ($p in $candidates) {
    if (Test-Path $p) {
        Write-Output "--- $p ---"
        Select-String -Path $p -Pattern $pat | Select-Object -Last 25 | ForEach-Object { $_.Line }
    }
}
'@
        $result = Invoke-RemoteScript -Script $script
        Write-Host "`nLog do companion (procure por 'usando backend de captura idd'):" -ForegroundColor Green
        $result | ConvertTo-Json -Compress | Write-Host
    }

    "S" {
        # So leitura: mostra em que estado o teste deixou a maquina, pra decidir
        # o proximo passo sem chute (o auto-update pode ter trocado o exe de teste).
        Write-Host "FASE S: status so-leitura (testsigning, driver, cert, exe, backups)." -ForegroundColor Cyan
        $script = @'
$o = [ordered]@{}
$o.testsigning = ((bcdedit /enum | Select-String "testsigning") -join " ").Trim()
$blocks = ((pnputil /enum-drivers) -join "`n") -split "`n\s*`n"
$o.driverIdd = @($blocks | Where-Object { $_ -match '(?i)iddsampledriver\.inf' } | ForEach-Object { if ($_ -match '(?i)(oem\d+\.inf)') { $matches[1] } }) -join ","
$o.certTeste = @(foreach ($s in "Root","TrustedPublisher") { Get-ChildItem "Cert:\LocalMachine\$s" | Where-Object { $_.Subject -like "*WDKTestCert*" } | ForEach-Object { "${s}:$($_.Thumbprint)" } }) -join ","
$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
$o.servico = "$($svc.State)"
if ($svc.PathName -match '^"([^"]+)"') {
    $exe = $matches[1]
    foreach ($f in @($exe, "$exe.idd-test-backup", "$exe.idd-test-prev", "$exe.idd-test-failed")) {
        if (Test-Path $f) { $i = Get-Item $f; $o[(Split-Path $f -Leaf)] = "$($i.Length) bytes, $($i.LastWriteTime.ToString('dd/MM HH:mm'))" }
    }
    try { $o.versaoExe = (& $exe -version 2>&1 | Select-Object -First 1) } catch { $o.versaoExe = "erro: $($_.Exception.Message)" }
}
$o.uptime = ((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToString("d\.hh\:mm")
$o.usuarioLogado = (Get-CimInstance Win32_ComputerSystem).UserName
$o | ConvertTo-Json -Compress
'@
        $result = Invoke-RemoteScript -Script $script
        $result | ConvertTo-Json -Compress | Write-Host
    }

    "L" {
        # So leitura: diagnostico do companion SYSTEM (commit 6310c898). Mostra
        # se o processo SYSTEM nasceu, em qual sessao, e o que ele logou.
        Write-Host "FASE L: diagnostico so-leitura do companion SYSTEM (tela de login)." -ForegroundColor Cyan
        $script = @'
$o = [ordered]@{}
$svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
$o.servico = "$($svc.State)"
$dir = $null
if ($svc.PathName -match '^"([^"]+)"') {
    $exe = $matches[1]; $dir = Split-Path $exe
    $i = Get-Item $exe
    $o.exe = "$($i.Length) bytes, $($i.LastWriteTime.ToString('dd/MM HH:mm')), sha $((Get-FileHash $exe -Algorithm SHA256).Hash.Substring(0,16).ToLower())"
    try { $o.versaoExe = (& $exe -version 2>&1 | Select-Object -First 1) } catch { $o.versaoExe = "erro: $($_.Exception.Message)" }
    $cfgPath = Join-Path $dir "config.json"
    if (Test-Path $cfgPath) {
        $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
        $o.featureLiveAccess = "$($cfg.featureLiveAccess)"
        $o.featureSessionZeroCapture = "$($cfg.featureSessionZeroCapture)"
    }
}
$o.sessoes = ((query session 2>&1) -join " | ") -replace '\s{2,}', ' '
$o.logonUI = @(Get-Process LogonUI -ErrorAction SilentlyContinue | ForEach-Object { "sessao $($_.SessionId)" }) -join ","
$o.usuarioLogado = (Get-CimInstance Win32_ComputerSystem).UserName
$o.processos = @(Get-CimInstance Win32_Process -Filter "Name='delirio-agent.exe'" | ForEach-Object {
    $own = Invoke-CimMethod -InputObject $_ -MethodName GetOwner
    $modo = if ($_.CommandLine -match '--system-session') { "companion-SYSTEM" } elseif ($_.CommandLine -match '--companion') { "companion-usuario" } else { "servico" }
    "$modo pid=$($_.ProcessId) sessao=$($_.SessionId) dono=$($own.Domain)\$($own.User)"
})
if ($dir) {
    $sysLog = Join-Path $dir "companion-system.log"
    if (Test-Path $sysLog) {
        # "$_" forca string pura: sem isso o ConvertTo-Json serializa as
        # propriedades PS* de cada linha e a saida estoura o limite (visto 21/12).
        $o.companionSystemLog = @(Get-Content $sysLog -Tail 400 | Where-Object { $_ -notmatch '(?i)BI_BITFIELDS|falha ao injetar|recriando captura|usando backend|recuperada ap|ainda sem nenhum frame' } | Select-Object -Last 30 | ForEach-Object { "$_" })
    } else { $o.companionSystemLog = "nao existe (companion SYSTEM nunca rodou nesta maquina)" }
    $agLog = Join-Path $dir "agent.log"
    if (Test-Path $agLog) {
        $o.agentLog = @(Select-String -Path $agLog -Pattern '(?i)companion SYSTEM|START-LIVE-SESSION|stop-live-session|session-zero' | Select-Object -Last 15 | ForEach-Object { $_.Line })
    }
}
$o | ConvertTo-Json -Compress -Depth 3
'@
        $result = Invoke-RemoteScript -Script $script
        $result | ConvertTo-Json -Compress -Depth 4 | Write-Host
    }

    "E" {
        if (-not $Confirm) { throw "Fase E desliga testsigning + REBOOT (HIGH risk) e restaura o agent original. Rode com -Confirm, sempre ANTES da loja reabrir, independente do resultado do teste." }
        Write-Host "FASE E: rollback -- restaura agent.exe original, remove driver, desliga testsigning, reboot." -ForegroundColor Yellow
        # Ordem (code-reviewer 21/12): o run_powershell do agent MATA o
        # powershell em 30s (agent/commands.go). Por isso: 1) agent primeiro,
        # com copia preparada (.new) e 2 renames seguidos -- se o processo
        # morrer em qualquer ponto, o exe nunca some do caminho do servico;
        # 2) testsigning off; 3) driver; 4) cert; 5) reboot POR ULTIMO e so
        # com o exe no lugar. Morreu antes do reboot = rodar a Fase E de novo
        # (cada passo e idempotente). O agent NAO e morto: o reboot sobe o exe
        # restaurado, e a saida inteira volta pro servidor.
        $script = @'
$ErrorActionPreference = "Continue"
$tmpDir = "$env:windir\Temp\idd-test"
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
$logFile = "$tmpDir\rollback.log"
function Log([string]$m) { $l = "[$(Get-Date -Format 'HH:mm:ss')] $m"; Add-Content -Path $logFile -Value $l; Write-Output $l }
function ShaOf([string]$p) { if (Test-Path $p) { (Get-FileHash $p -Algorithm SHA256).Hash.ToLower() } else { "" } }

# 1) Agent: so troca o exe se o que roda for o BUILD DE TESTE (sha conhecido)
# e existir copia com o sha OFICIAL. Qualquer outro caso = nao mexe (rebaixar
# pra 1.10.7/1.10.8 traria de volta o updater sem as travas anti-loop).
$officialSha = "__OFFICIAL_SHA__"
$testSha = "__TEST_SHA__"
$exePath = $null
$agentOk = $false
try {
    $svc = Get-WmiObject Win32_Service -Filter "Name='DelirioAgent'"
    if (-not $svc -or $svc.PathName -notmatch '^"([^"]+)"') { throw "servico/PathName inesperado: $($svc.PathName)" }
    $exePath = $matches[1]
    $running = ShaOf $exePath
    if ($running -eq $officialSha) {
        Log "agent em execucao ja e o oficial -- nada a restaurar"
        $agentOk = $true
    } elseif ($running -ne $testSha) {
        Log "AVISO: agent em execucao nao e o oficial nem o build de teste conhecido (sha $running) -- NAO mexido"
    } else {
        $restoreFrom = $null
        foreach ($cand in @("$exePath.idd-test-prev", "$exePath.idd-test-backup")) {
            if ((ShaOf $cand) -eq $officialSha) { $restoreFrom = $cand; break }
        }
        if (-not $restoreFrom) {
            Log "AVISO: nenhuma copia com o sha oficial -- build de teste MANTIDO (sem IDD sem driver; sai na proxima release)"
        } else {
            $newPath = "$exePath.new"
            $failedPath = "$exePath.idd-test-failed"
            Copy-Item $restoreFrom $newPath -Force -ErrorAction Stop
            if ((ShaOf $newPath) -ne $officialSha) { throw "copia preparada em $newPath com sha errado" }
            if (Test-Path $failedPath) { Remove-Item $failedPath -Force -ErrorAction Stop }
            # renomear o exe EM EXECUCAO e permitido (deletar nao) -- ver memoria
            Rename-Item $exePath $failedPath -Force -ErrorAction Stop
            try {
                Rename-Item $newPath $exePath -Force -ErrorAction Stop
            } catch {
                Rename-Item $failedPath $exePath -Force -ErrorAction SilentlyContinue
                throw "2o rename falhou, exe de teste devolvido ao lugar: $($_.Exception.Message)"
            }
            if ((ShaOf $exePath) -eq $officialSha) {
                Log "agent oficial restaurado de $restoreFrom (sha conferido); build de teste em $failedPath; sobe no reboot"
                $agentOk = $true
            } else {
                Log "AVISO: sha do exe restaurado nao confere"
            }
        }
    }
    if ($agentOk) {
        foreach ($extra in @("$exePath.idd-test-prev", "$exePath.idd-test-backup")) {
            if (Test-Path $extra) {
                Remove-Item $extra -Force -ErrorAction SilentlyContinue
                if (Test-Path $extra) { Log "AVISO: nao consegui remover $extra" } else { Log "removido $extra" }
            }
        }
    }
} catch { Log "AVISO: restauracao do agent falhou: $($_.Exception.Message)" }

# 2) testsigning off (so vale no reboot)
$bcdOut = bcdedit /set testsigning off 2>&1
Log "bcdedit testsigning off (exit $LASTEXITCODE): $bcdOut"

# 3) driver
try {
    $blocks = ((pnputil /enum-drivers) -join "`n") -split "`n\s*`n"
    $achou = 0
    foreach ($b in $blocks) {
        if ($b -match '(?i)iddsampledriver\.inf' -and $b -match '(?i)(oem\d+\.inf)') {
            $oem = $matches[1]; $achou++
            $delOut = pnputil /delete-driver $oem /uninstall /force 2>&1
            Log "pnputil /delete-driver $oem (exit $LASTEXITCODE): $delOut"
        }
    }
    if ($achou -eq 0) { Log "nenhum driver IddSampleDriver publicado" }
} catch { Log "AVISO: remocao do driver falhou: $($_.Exception.Message)" }

# 4) Cert de teste como raiz confiavel numa maquina de loja nao pode ficar pra tras.
# Preferir thumbprint do .cer baixado na Fase C; fallback por Subject.
try {
    $thumb = $null
    if (Test-Path "$tmpDir\IddSampleDriver.cer") {
        $thumb = (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 "$tmpDir\IddSampleDriver.cer").Thumbprint
    }
    foreach ($store in @("Root", "TrustedPublisher")) {
        $alvos = @(Get-ChildItem "Cert:\LocalMachine\$store" | Where-Object { ($thumb -and $_.Thumbprint -eq $thumb) -or $_.Subject -like "*WDKTestCert*" })
        if ($alvos.Count -eq 0) { Log "nenhum cert de teste em $store" }
        foreach ($c in $alvos) {
            try { Remove-Item $c.PSPath -Force -ErrorAction Stop; Log "cert removido de ${store}: $($c.Subject) $($c.Thumbprint)" }
            catch { Log "AVISO: falha removendo cert de ${store}: $($_.Exception.Message)" }
        }
    }
} catch { Log "AVISO: remocao do cert falhou: $($_.Exception.Message)" }

# 5) reboot por ultimo, e nunca com o caminho do servico vazio
if ($exePath -and -not (Test-Path $exePath)) {
    Log "REBOOT NAO AGENDADO -- exe ausente em $exePath. Agent atual segue vivo ate reboot: corrigir antes de reiniciar."
} else {
    $shOut = shutdown /r /t 90 /c "Teste IDD Delirio Manager - rollback, reboot programado" 2>&1
    Log "shutdown /r /t 90 agendado (exit $LASTEXITCODE): $shOut"
}
'@
        $verInfo = Invoke-RestMethod -Uri "$ServidorURL/api/update/version" -TimeoutSec 15
        $officialSha = "$($verInfo.sha256)".ToLower()
        if ($officialSha -notmatch '^[0-9a-f]{64}$') { throw "sha256 oficial invalido vindo do servidor: '$officialSha'" }
        # version.json defasado numa das VMs do par HA ja aconteceu: so confia
        # no sha se a versao bater com a do codigo (agent/main.go).
        $mainGo = Get-Content (Join-Path $PSScriptRoot "..\agent\main.go") -Raw
        if ($mainGo -notmatch 'Version\s*=\s*"([0-9.]+)"') { throw "Version nao encontrada em agent/main.go" }
        if ("$($verInfo.version)" -ne $matches[1]) { throw "servidor anuncia v$($verInfo.version) mas agent/main.go e v$($matches[1]) -- version.json defasado? Abortado." }
        if (-not (Test-Path $AgentExePath)) { throw "build de teste nao encontrado em $AgentExePath (precisa do sha dele pra reconhecer o exe de teste)" }
        $testSha = (Get-FileHash $AgentExePath -Algorithm SHA256).Hash.ToLower()
        Write-Host "Agent oficial no servidor: v$($verInfo.version) sha256 $officialSha" -ForegroundColor Cyan
        Write-Host "Build de teste local:      sha256 $testSha" -ForegroundColor Cyan
        $script = $script.Replace('__OFFICIAL_SHA__', $officialSha).Replace('__TEST_SHA__', $testSha)
        Invoke-RemoteScript -Script $script -WaitTimeoutSec 40
        Write-Host "Rollback disparado (restaura agent oficial + testsigning off + remove driver + remove cert de teste + reboot em 90s). Confira cada linha acima; copia tambem em $env:windir\Temp\idd-test\rollback.log na maquina (Fase D le depois do reboot)." -ForegroundColor Yellow
    }
}
