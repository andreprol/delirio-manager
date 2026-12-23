<#
.SYNOPSIS
    Publica a versao atual do agent (agent/main.go) pro servidor e manda
    atualizar sozinho em todas as maquinas online -- sem digitar versao,
    sem escolher arquivo na mao, sem rodar comando PowerShell maquina por
    maquina. Equivalente do `npm run release:auto` do dashboard, mas pro
    agent (Go).

.DESCRIPTION
    1. Le a Version de agent/main.go (fonte unica da verdade -- ja e
       bumpada manualmente a cada feature, junto do commit "chore(agent):
       bump versao pra X.Y.Z", igual sempre foi feito neste repo).
    2. Builda o binario Windows (-ldflags="-s -w", mesma flag do CI em
       .github/workflows/release-agent.yml).
    3. Confirma que o binario buildado realmente reporta essa versao
       (`-version`) antes de publicar -- nunca publica as cegas.
    4. POST /api/update/publish (sobe o .exe + version.json no servidor).
    5. POST /api/update/broadcast (manda o comando "update" de verdade --
       agent/commands.go:handleUpdate, self-update real do agent, NAO o
       hack de rename do push-agent-to-machines.ps1 -- pra TODAS as
       maquinas que estiverem online nesse instante).

    Os dois endpoints agora exigem X-Admin-Secret (fix da RCE de 17/11/2026
    -- /publish e /broadcast estavam sem middleware de auth nenhum, qualquer
    requisicao na URL publica publicava .exe arbitrario e disparava execucao
    em ~130 maquinas de loja, ver [[project_delirio_update_endpoints_sem_auth]]).
    Le .secrets/admin-secret.txt, mesmo arquivo que push-agent-to-machines.ps1
    usa pro canal run_powershell.

.NOTES
    Autorizado por Andre em 13/11/2026 (sessao de atualizacao de frota)
    como MEDIUM -- igual o release:auto do dashboard, sempre logar em
    .claude/decision.log, nao pausar. Ver CLAUDE.md secao "Agent — Release
    Automatico".

    Travas anti-loop (incidente 06-14/12/2026, version.json com BOM, ~R$ 20,9 mil
    de egress): version.json gravado SEM BOM em qualquer PowerShell, e o broadcast
    so sai se as 2 VMs devolverem, pelo proprio servidor (localhost:3847), a
    mesma versao + sha256 recem-publicados. Validacao manual feita em 18/12/2026:
    escrita sem BOM conferida no PS 5.1 e 7; parse da saida do run-command
    conferido com 4 casos (ok, 503, exe divergente, API fora do ar) nos 2 PS.

    Maquinas OFFLINE no momento do broadcast nao recebem nada agora --
    so vao pegar a versao nova no proximo heartbeat depois de reconectar
    (agent confere a propria Version contra version.json a cada
    heartbeat -- auto-update e pull-based, ver
    feedback_agent_autoupdate_pull_based_any_heartbeat.md).
#>
param(
    [string]$ServerURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath = (Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt")
)

$ErrorActionPreference = "Stop"
$agentDir = $PSScriptRoot

if (-not (Test-Path $AdminSecretPath)) { throw "Admin secret nao encontrado em $AdminSecretPath" }
$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
if (-not $adminSecret) { throw "Nao consegui extrair o valor de $AdminSecretPath" }

# 1. Versao atual (fonte unica: agent/main.go)
$mainGo = Get-Content (Join-Path $agentDir "main.go") -Raw
if ($mainGo -notmatch 'Version\s*=\s*"([^"]+)"') {
    throw 'Nao consegui achar a linha Version = "..." em agent/main.go'
}
$version = $Matches[1]
if ($version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Version '$version' em main.go nao parece semver valido (X.Y.Z)"
}
Write-Host "Versao em main.go: v$version" -ForegroundColor Cyan

$decisionLog = Join-Path $agentDir "..\.claude\decision.log"
function Write-DecisionLog([string]$line) {
    Add-Content -Path $decisionLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm')] MEDIUM | release-auto.ps1 (agent) -> $line"
}

# 2. Build -- remove exe velho ANTES: se o build falhar, Test-Path tem que
# falhar tambem, nunca deixar passar um .exe de uma tentativa anterior.
Write-Host "Buildando delirio-agent.exe..." -ForegroundColor Cyan
$exePath = Join-Path $agentDir "delirio-agent.exe"
Remove-Item $exePath -ErrorAction SilentlyContinue
Push-Location $agentDir
try {
    $env:GOOS = "windows"
    $env:GOARCH = "amd64"
    go build -ldflags="-s -w" -o delirio-agent.exe .
    if ($LASTEXITCODE -ne 0) { throw "go build falhou (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}
if (-not (Test-Path $exePath)) { throw "Build nao gerou $exePath" }

# 3. Confirma que o binario buildado E a versao que vamos publicar --
# -First 1 + .Trim() pra nunca comparar array (saida multi-linha quebraria
# o -ne silenciosamente, virando filtro em vez de bool).
$builtVersion = (& $exePath -version | Select-Object -First 1).Trim() -replace '^DelirioAgent v', ''
if ($builtVersion -ne $version) {
    throw "Build gerou v$builtVersion mas main.go diz v$version -- binario desatualizado ou flag errada. Abortando, NAO publicando."
}
Write-Host "Build confirmado: v$builtVersion" -ForegroundColor Green

# Exe recem-criado e recem-executado pode ficar preso por instantes por outro
# programa (tipico de antivirus varrendo arquivo novo). Visto em 23/12/2026: o
# -InFile do PS 5.1 abre pra leitura E escrita e falhou com "sendo usado por
# outro processo". Espera liberar, abrindo do mesmo jeito que ele abre.
function Wait-FileFree([string]$path, [int]$timeoutSecs = 60) {
    $deadline = (Get-Date).AddSeconds($timeoutSecs)
    while ($true) {
        try {
            [System.IO.File]::Open($path, 'Open', 'ReadWrite', 'Read').Close()
            return
        } catch {
            if ((Get-Date) -ge $deadline) { throw "$path continua preso por outro programa apos ${timeoutSecs}s. NADA foi publicado. Detalhe: $($_.Exception.Message)" }
            Start-Sleep -Milliseconds 500
        }
    }
}
Wait-FileFree $exePath

# 4. Publica no servidor
Write-Host "Publicando v$version no servidor..." -ForegroundColor Cyan
$publishResp = Invoke-RestMethod -Uri "$ServerURL/api/update/publish" -Method Post -TimeoutSec 60 `
    -InFile $exePath -ContentType "application/octet-stream" `
    -Headers @{ "X-Agent-Version" = $version; "X-Admin-Secret" = $adminSecret }
if (-not $publishResp.ok) { throw "Publish falhou: $($publishResp | ConvertTo-Json -Compress)" }
$shaPrefix = $publishResp.sha256.Substring(0, [Math]::Min(16, $publishResp.sha256.Length))
Write-Host "Publicado: v$($publishResp.version), sha256 $shaPrefix..., $([math]::Round($publishResp.sizeBytes/1KB))KB" -ForegroundColor Green
# Loga o publish JA AQUI -- e irreversivel (feed atualizado, qualquer
# heartbeat futuro puxa esse binario) mesmo que o broadcast abaixo falhe.
Write-DecisionLog "publish v$version ok (sha256 $shaPrefix) | razao: deploy automatico padrao do agent, autorizado em CLAUDE.md (elevate, igual dashboard)"

# 4b. Sincroniza version.json + delirio-agent.exe nas 2 VMs do par HA --
# achado ao vivo 03/12/2026: /api/update/publish grava em disco LOCAL da
# VM que o load balancer escolheu pra essa requisicao; TODO heartbeat
# (server/routes/agent.js, readVersionInfo) le version.json local da VM
# que RECEBEU aquele heartbeat especifico -- maquina cujo heartbeat cai na
# VM que nao recebeu o publish le a versao VELHA e nao atualiza (sem erro
# nenhum, nem no agent nem no dashboard). Mesmo bug estrutural que o
# dashboard tinha (ja corrigido em dashboard/scripts/release.sh), aqui
# bem mais grave: explica maquinas que ficam presas na versao antiga
# mesmo apos "sent: N/N" do broadcast. Mesmo padrao Blob+SAS+run-command
# de deploy/push-agent-to-machines.ps1/dashboard release.sh.
Write-Host "Sincronizando version.json + delirio-agent.exe nas 2 VMs (HA)..." -ForegroundColor Cyan
$storageAccount = "dtmanagerdr"
$blobContainer  = "deploy"
$exeBlobName    = "agent-$version.exe"
$versionJson    = @{ version = $version; sha256 = $publishResp.sha256; publishedAt = (Get-Date).ToUniversalTime().ToString("o"); sizeBytes = $publishResp.sizeBytes } | ConvertTo-Json -Compress
$versionTmpFile = Join-Path $env:TEMP "dt-agent-version-$version.json"
# SEM BOM, em qualquer PowerShell. Incidente 06-14/12/2026: no PS 5.1,
# Set-Content -Encoding utf8 grava BOM (EF BB BF), o JSON.parse do servidor
# falhava e ele anunciava "1.0.0" sem sha256 -- ~119 agents baixaram o exe a
# cada 30 s por 8 dias (~R$ 20,9 mil de egress Azure).
[System.IO.File]::WriteAllText($versionTmpFile, $versionJson, (New-Object System.Text.UTF8Encoding($false)))
$ymlBlobName    = "agent-version-$version.json"

$storageKey = (az storage account keys list --account-name $storageAccount --resource-group rg-dt-manager --query "[0].value" -o tsv)
$env:AZURE_STORAGE_ACCOUNT = $storageAccount
$env:AZURE_STORAGE_KEY     = $storageKey

az storage blob upload --container-name $blobContainer --name $exeBlobName --file $exePath --overwrite true -o none
az storage blob upload --container-name $blobContainer --name $ymlBlobName --file $versionTmpFile --overwrite true -o none

$expiry = (Get-Date).ToUniversalTime().AddHours(1).ToString("yyyy-MM-ddTHH:mmZ")
$exeSas = az storage blob generate-sas --container-name $blobContainer --name $exeBlobName --permissions r --expiry $expiry --https-only -o tsv
$ymlSas = az storage blob generate-sas --container-name $blobContainer --name $ymlBlobName --permissions r --expiry $expiry --https-only -o tsv
$exeUrl = "https://$storageAccount.blob.core.windows.net/$blobContainer/${exeBlobName}?$exeSas"
$ymlUrl = "https://$storageAccount.blob.core.windows.net/$blobContainer/${ymlBlobName}?$ymlSas"

# Depois de copiar, cada VM devolve o sha256 do exe em disco e o que o PROPRIO
# servidor dela responde em /api/update/version (localhost, sem passar pelo
# load balancer). Sem aspas duplas no script: az e um .cmd e aspas aninhadas
# quebram a passagem de argumento.
$verifyScript = ' && echo EXE_SHA=$(sha256sum /opt/dt-manager/public/downloads/delirio-agent.exe | cut -c1-64) && echo API_JSON=$(curl -s --max-time 10 http://127.0.0.1:3847/api/update/version)'
# Atomico: baixa os 2 arquivos pra .tmp e so entao faz mv (rename no mesmo
# disco). Se qualquer curl falhar, os arquivos em producao nao sao tocados
# (antes: curl -o truncava o exe servido e, se o 2o curl falhasse, a VM ficava
# com exe novo + version.json velho = sha divergente pra frota inteira).
$pubDir = '/opt/dt-manager/public'
$syncScript = "mkdir -p $pubDir/downloads && rm -f $pubDir/downloads/delirio-agent.exe.tmp $pubDir/version.json.tmp && curl -sf '$exeUrl' -o $pubDir/downloads/delirio-agent.exe.tmp && curl -sf '$ymlUrl' -o $pubDir/version.json.tmp && mv -f $pubDir/downloads/delirio-agent.exe.tmp $pubDir/downloads/delirio-agent.exe && mv -f $pubDir/version.json.tmp $pubDir/version.json && echo OK_SYNC" + $verifyScript + "; rm -f $pubDir/downloads/delirio-agent.exe.tmp $pubDir/version.json.tmp"
$expectedSha = $publishResp.sha256
try {
foreach ($vm in @("vm-dt-manager", "vm-dt-manager-2")) {
    Write-Host "  -> $vm" -ForegroundColor Cyan
    $result = az vm run-command invoke --resource-group rg-dt-manager --name $vm --command-id RunShellScript --scripts $syncScript --query "value[0].message" -o tsv
    $resultStr = $result -join "`n" # az pode devolver array (multilinha); -notmatch em array sempre verdadeiro
    if ($resultStr -notmatch "OK_SYNC") { throw "Falha ao sincronizar $vm`: $resultStr" }

    # Trava antes do broadcast: as 2 VMs TEM que servir exatamente a mesma
    # versao + sha256 que acabou de ser publicada. Qualquer divergencia aborta
    # (sem broadcast) -- o publish ja feito fica registrado no decision.log.
    if ($resultStr -notmatch 'EXE_SHA=([a-f0-9]{64})') { throw "ABORTADO sem broadcast: $vm nao devolveu sha256 do exe. Saida: $resultStr" }
    $vmExeSha = $Matches[1]
    if ($vmExeSha -ne $expectedSha) { throw "ABORTADO sem broadcast: exe em $vm tem sha256 $vmExeSha, esperado $expectedSha" }
    if ($resultStr -notmatch 'API_JSON=(\{.*\})') { throw "ABORTADO sem broadcast: servidor de $vm nao respondeu /api/update/version. Saida: $resultStr" }
    $vmApiJson = $Matches[1]
    $vmInfo = $null
    try { $vmInfo = $vmApiJson | ConvertFrom-Json } catch { throw "ABORTADO sem broadcast: /api/update/version de $vm nao e JSON: $vmApiJson" }
    if ($vmInfo.version -ne $version -or $vmInfo.sha256 -ne $expectedSha) {
        throw "ABORTADO sem broadcast: $vm anuncia v$($vmInfo.version) sha256 $($vmInfo.sha256), esperado v$version sha256 $expectedSha. Resposta: $vmApiJson"
    }
    Write-Host "     $vm OK: anuncia v$($vmInfo.version), exe sha256 $($vmExeSha.Substring(0,16))..." -ForegroundColor Green
}
} finally {
    # Limpa blobs (SAS ainda valido) e o tmp local mesmo quando a verificacao aborta.
    az storage blob delete --container-name $blobContainer --name $exeBlobName -o none
    az storage blob delete --container-name $blobContainer --name $ymlBlobName -o none
    Remove-Item $versionTmpFile -ErrorAction SilentlyContinue
}
Write-Host "As 2 VMs sincronizadas e conferidas (mesma versao + sha256 via /api/update/version local)" -ForegroundColor Green
Write-DecisionLog "sync+verificacao version.json+exe nas 2 VMs (vm-dt-manager, vm-dt-manager-2) via Blob+SAS: ambas anunciam v$version sha256 $shaPrefix | razao: /publish so grava 1 VM, heartbeat le a local -- sem isso update fica inconsistente por maquina"

# 5. Dispara update pra todo mundo online
try {
    Write-Host "Disparando update pras maquinas online..." -ForegroundColor Cyan
    $broadcastResp = Invoke-RestMethod -Uri "$ServerURL/api/update/broadcast" -Method Post -TimeoutSec 60 `
        -ContentType "application/json" -Body "{}" -Headers @{ "X-Admin-Secret" = $adminSecret }
    Write-Host "Comando enviado: $($broadcastResp.sent) de $($broadcastResp.total) maquina(s) online. Atualizam sozinhas nos proximos ~30s." -ForegroundColor Green
    Write-DecisionLog "broadcast $($broadcastResp.sent)/$($broadcastResp.total) maquina(s) online | razao: push imediato apos publish bem-sucedido"
} catch {
    Write-DecisionLog "broadcast FALHOU ($($_.Exception.Message)) apos publish v$version ja confirmado | razao: maquinas pegam a versao no proximo heartbeat de qualquer forma (pull-based)"
    throw
}

Write-Host "`nRelease v$version concluido. Maquinas offline pegam a versao nova sozinhas no proximo heartbeat apos reconectar." -ForegroundColor Green
