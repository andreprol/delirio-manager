<#
.SYNOPSIS
    Diagnostico read-only da webcam de uma maquina da frota: modelo/estado do
    dispositivo, politica de camera e quais apps estao usando a camera agora.
    Nao mexe em nada -- so le registro e PnP via run_powershell (SYSTEM).

.DESCRIPTION
    Usado pra investigar o HRESULT 0xC00D3704 (MF_E_HW_MFT_FAILED_START_STREAMING)
    na captura de webcam do Acesso Remoto: a camera abre mas falha ao iniciar o
    streaming. Decide entre "outro app segura a camera", "politica/privacidade
    bloqueia" e "camera nao transmite no formato pedido".

.PARAMETER Filter
    Regex sobre o hostname (default "DANIELA-ESC").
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
$t = $targets | Select-Object -First 1
Write-Host "Alvo: $($t.hostname) [$($t.id)] agentVersion=$($t.agentVersion) $($t.status)" -ForegroundColor Cyan

# Script read-only rodado na maquina (SYSTEM).
$diag = @'
Write-Output "=== Cameras (PnP) ==="
Get-PnpDevice -Class Camera,Image -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Output ("  {0} | Status={1} | Problem={2}" -f $_.FriendlyName, $_.Status, $_.Problem)
}
Write-Output "=== Politica de camera ==="
$k = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam"
try { Write-Output ("  HKLM ConsentStore webcam Value = " + (Get-ItemProperty $k -ErrorAction Stop).Value) } catch { Write-Output "  HKLM ConsentStore webcam: (sem chave)" }
$p = "HKLM:\SOFTWARE\Policies\Microsoft\Windows\AppPrivacy"
try { Write-Output ("  LetAppsAccessCamera (policy) = " + (Get-ItemProperty $p -ErrorAction Stop).LetAppsAccessCamera) } catch { Write-Output "  LetAppsAccessCamera: (sem policy)" }
Write-Output "=== Apps que usaram/usam a camera (ConsentStore por usuario) ==="
$achou = $false
foreach ($h in (Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue)) {
  foreach ($sub in @("webcam","webcam\NonPackaged")) {
    $base = "Registry::$($h.Name)\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\$sub"
    if (Test-Path $base) {
      Get-ChildItem $base -ErrorAction SilentlyContinue | ForEach-Object {
        $v = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
        if ($v.PSObject.Properties.Name -contains "LastUsedTimeStop") {
          $achou = $true
          $emuso = if ($v.LastUsedTimeStop -eq 0) { "<<< EM USO AGORA" } else { "parou" }
          Write-Output ("  {0} | stop={1} {2}" -f $_.PSChildName, $v.LastUsedTimeStop, $emuso)
        }
      }
    }
  }
}
if (-not $achou) { Write-Output "  (nenhum registro de uso de camera encontrado)" }
'@

$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($diag))
$remote = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remote } | ConvertTo-Json

Write-Host "`nColetando diagnostico de camera em $($t.hostname)..." -ForegroundColor Yellow
$resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($t.id)/run" -Method Post `
    -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" -Body $body -TimeoutSec 45

Write-Host "`n--- diagnostico webcam ($($t.hostname)) ---" -ForegroundColor Green
$resp.output
Write-Host "--- fim ---" -ForegroundColor Green
