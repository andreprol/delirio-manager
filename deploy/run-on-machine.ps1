<#
.SYNOPSIS
    Roda um comando PowerShell numa maquina da frota via run_powershell (SYSTEM)
    e devolve a saida. Usa a API publica autenticada por X-Admin-Secret.

.DESCRIPTION
    Mesmo canal do pull-companion-log/diag-webcam. O comando roda como SYSTEM
    (acima do UIPI), entao serve pra recuperar situacoes em que a injecao de
    input do operador (companion do usuario, integridade media) nao alcanca uma
    janela elevada -- ex: matar o Gerenciador de Tarefas que travou o controle.

.PARAMETER Command
    Comando PowerShell a rodar na maquina alvo.

.PARAMETER Filter
    Regex sobre o hostname (default "DANIELA-ESC").

.EXAMPLE
    .\run-on-machine.ps1 -Filter DANIELA-ESC -Command "Stop-Process -Name Taskmgr -Force"
#>
param(
    [Parameter(Mandatory)][string]$Command,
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
$t = $targets | Select-Object -First 1
Write-Host "Alvo: $($t.hostname) [$($t.id)] $($t.status)" -ForegroundColor Cyan
Write-Host "Comando: $Command" -ForegroundColor Yellow

# Base64 evita problema de aspas/$ no JSON (mesmo padrao do push-agent).
$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Command))
$remote = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remote } | ConvertTo-Json

$resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($t.id)/run" -Method Post `
    -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" -Body $body -TimeoutSec 45

Write-Host "`n--- saida ($($t.hostname)) ---" -ForegroundColor Green
if ($resp.output) { $resp.output } else { "(sem saida)" }
Write-Host "--- fim ---" -ForegroundColor Green
