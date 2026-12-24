<#
.SYNOPSIS
    Puxa o tail do companion.log de uma maquina da frota (diagnostico) e mostra
    a agentVersion que ela reporta. Read-only: NAO troca binario, NAO toca
    version.json, so le arquivo e devolve stdout.

.DESCRIPTION
    1. GET /api/machines (sem auth) resolve a maquina pelo -Filter (hostname) e
       ja imprime a agentVersion dela -- serve pra confirmar se um push pegou.
    2. POST /api/machines/:id/run (run_powershell, X-Admin-Secret) roda, DENTRO
       do processo DelirioAgent (SYSTEM), um script que acha o companion.log
       mais recente (Program Files primeiro, senao o %TEMP% de cada usuario --
       o companion cai pro temp do usuario quando nao consegue escrever em
       Program Files) e devolve as ultimas -Tail linhas.
    3. /run aguarda o resultado sincrono (ate 35s) e devolve o stdout no corpo
       da resposta -- a redacao de `result` do commit 59d61a90 e so na rota
       GET /commands, nao afeta esta.

.PARAMETER Filter
    Regex sobre o hostname (default "DANIELA-ESC").

.PARAMETER Tail
    Quantas linhas finais do log trazer (default 80).

.PARAMETER AdminSecretPath
    Arquivo com o adminSecret (default .secrets/admin-secret.txt na raiz do
    repo, gitignored). Mesmo formato do push-agent-to-machines.ps1.

.EXAMPLE
    .\pull-companion-log.ps1
    .\pull-companion-log.ps1 -Filter DANIELA-ESC -Tail 120
#>
param(
    [string]$Filter = "DANIELA-ESC",
    [int]$Tail = 80,
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath
)

$ErrorActionPreference = "Stop"
if (-not $AdminSecretPath) { $AdminSecretPath = Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt" }
if (-not (Test-Path $AdminSecretPath)) { throw "Admin secret nao encontrado em $AdminSecretPath (passe -AdminSecretPath)" }

$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
if (-not $adminSecret) { throw "Nao consegui extrair o valor de $AdminSecretPath" }

$machines = Invoke-RestMethod -Uri "$ServidorURL/api/machines" -TimeoutSec 15
$targets = @($machines | Where-Object { $_.hostname -match $Filter })
if (-not $targets -or $targets.Count -eq 0) { throw "Nenhuma maquina casou com '$Filter'." }

Write-Host "`nAlvo(s):" -ForegroundColor Cyan
$targets | ForEach-Object {
    Write-Host "  - $($_.hostname) ($($_.location)) [$($_.id)] agentVersion=$($_.agentVersion) $($_.status)" -ForegroundColor Cyan
}
$t = $targets | Select-Object -First 1

# Script read-only rodado na maquina. Acha o companion.log mais recente e
# devolve o tail. Nenhum segredo: companion.log ja redige token/URL (ver
# redactLiveSessionURL no agent).
$readScript = @'
$cands = @()
$pf = "C:\Program Files\DelirioAgent\companion.log"
if (Test-Path $pf) { $cands += Get-Item $pf }
$cands += Get-ChildItem "C:\Users\*\AppData\Local\Temp\companion.log" -ErrorAction SilentlyContinue
if (-not $cands) { Write-Output "NENHUM companion.log encontrado (nem Program Files nem %TEMP% de usuario)"; return }
$log = $cands | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Write-Output "=== $($log.FullName) | mod=$($log.LastWriteTime) | tamanho=$($log.Length) bytes ==="
Get-Content $log.FullName -Tail __TAIL__
'@.Replace('__TAIL__', "$Tail")

$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($readScript))
$remote = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remote } | ConvertTo-Json

Write-Host "`nLendo companion.log de $($t.hostname)..." -ForegroundColor Yellow
$resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($t.id)/run" -Method Post `
    -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" -Body $body -TimeoutSec 45

Write-Host "`n--- companion.log ($($t.hostname)) ---" -ForegroundColor Green
$resp.output
Write-Host "--- fim ---" -ForegroundColor Green
