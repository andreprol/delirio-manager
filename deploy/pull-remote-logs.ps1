<#
.SYNOPSIS
    Diagnostico do Acesso Remoto: puxa, de UMA maquina da frota, as linhas
    relevantes de agent.log (servico), companion-system.log (companion SYSTEM)
    e companion.log (companion do usuario) -- e a agentVersion. Read-only.

.DESCRIPTION
    O caminho adminControl (controle de janela elevada) decide o handoff no
    SERVICO (agent.log) e injeta no companion SYSTEM (companion-system.log);
    o companion.log do usuario NAO mostra nada disso. Este script traz os tres.
    Mesmo mecanismo do pull-companion-log.ps1: GET /api/machines (resolve +
    imprime agentVersion) e POST /api/machines/:id/run (run_powershell,
    X-Admin-Secret) rodando como SYSTEM dentro do DelirioAgent.

.PARAMETER Filter
    Regex sobre o hostname (default "DANIELA-ESC").

.PARAMETER AdminSecretPath
    Arquivo com o adminSecret (default .secrets/admin-secret.txt na raiz).

.EXAMPLE
    .\pull-remote-logs.ps1
    .\pull-remote-logs.ps1 -Filter DANIELA-ESC
#>
param(
    [string]$Filter = "DANIELA-ESC",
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

# Script read-only rodado na maquina (SYSTEM). Puxa so as linhas relevantes de
# cada log pra nao estourar o corpo da resposta de /run.
$readScript = @'
$pf = "C:\Program Files\DelirioAgent"
$al = Join-Path $pf "agent.log"
if (Test-Path $al) {
    $i = Get-Item $al
    Write-Output "=== agent.log (servico) | mod=$($i.LastWriteTime) | $($i.Length)B | filtro handoff/elevacao ==="
    Get-Content $al | Select-String -Pattern 'liveHandoff|companion SYSTEM|adminControl|elevad|foreground' | Select-Object -Last 45 | ForEach-Object { $_.Line }
} else { Write-Output "=== agent.log : AUSENTE ===" }
$cs = Join-Path $pf "companion-system.log"
if (Test-Path $cs) {
    $i = Get-Item $cs
    Write-Output "`n=== companion-system.log (companion SYSTEM) | mod=$($i.LastWriteTime) | $($i.Length)B ==="
    Get-Content $cs -Tail 40
} else { Write-Output "`n=== companion-system.log : AUSENTE (companion SYSTEM nunca rodou) ===" }
$uc = @()
$pfc = Join-Path $pf "companion.log"
if (Test-Path $pfc) { $uc += Get-Item $pfc }
$uc += Get-ChildItem "C:\Users\*\AppData\Local\Temp\companion.log" -ErrorAction SilentlyContinue
if ($uc) {
    $c = $uc | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    Write-Output "`n=== $($c.FullName) (companion usuario) | mod=$($c.LastWriteTime) ==="
    Get-Content $c.FullName -Tail 12
}
'@

$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($readScript))
$remote = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remote } | ConvertTo-Json

Write-Host "`nLendo logs de $($t.hostname)..." -ForegroundColor Yellow
$resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($t.id)/run" -Method Post `
    -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" -Body $body -TimeoutSec 45

Write-Host "`n--- logs ($($t.hostname)) ---" -ForegroundColor Green
$resp.output
Write-Host "--- fim ---" -ForegroundColor Green
