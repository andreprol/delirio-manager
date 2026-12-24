<#
.SYNOPSIS
    Acha, numa maquina da frota, qual programa esta segurando a webcam (erro
    "camera em uso por outro programa", HRESULT 0xC00D3704). Read-only.

.DESCRIPTION
    Roda, DENTRO do DelirioAgent (SYSTEM), uma leitura do registro de uso de
    camera do Windows (CapabilityAccessManager\ConsentStore\webcam) em HKLM e
    em todas as hives de usuario carregadas (HKEY_USERS) -- LastUsedTimeStop=0
    = app segurando a camera AGORA. Como alguns apps (Intelbras/DVR via
    DirectShow ou SDK proprio) NAO passam por esse framework e nao aparecem no
    registro, tambem lista processos suspeitos rodando. Mesmo mecanismo do
    pull-remote-logs.ps1 (GET /api/machines + POST /api/machines/:id/run).

.PARAMETER Filter
    Regex sobre o hostname (default "DANIELA-ESC").

.PARAMETER AdminSecretPath
    Arquivo com o adminSecret (default .secrets/admin-secret.txt na raiz).

.EXAMPLE
    .\find-camera-holder.ps1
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

Write-Host "`nAlvo:" -ForegroundColor Cyan
$t = $targets | Select-Object -First 1
Write-Host "  - $($t.hostname) ($($t.location)) [$($t.id)] agentVersion=$($t.agentVersion) $($t.status)" -ForegroundColor Cyan

# Script read-only rodado na maquina (SYSTEM).
$readScript = @'
$paths = @("HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam")
Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch '_Classes$' } | ForEach-Object {
    $paths += "Registry::$($_.Name)\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam"
}
$rows = foreach ($base in $paths) {
    if (Test-Path $base) {
        Get-ChildItem $base -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
            $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
            if ($null -ne $p.LastUsedTimeStop) {
                [PSCustomObject]@{ EmUso = ($p.LastUsedTimeStop -eq 0); App = ($_.PSChildName -replace '#','\') }
            }
        }
    }
}
$uso = @($rows | Where-Object EmUso)
if ($uso.Count -gt 0) {
    Write-Output "=== CAMERA EM USO AGORA (registro) ==="
    $uso | Select-Object -ExpandProperty App -Unique
} else {
    Write-Output "=== Nenhum app com LastUsedTimeStop=0 no registro. O que segura a camera pode nao passar pelo framework do Windows (DirectShow/SDK proprio). Ver processos abaixo. ==="
}
Write-Output ""
Write-Output "=== Historico: apps que ja usaram a camera ==="
$rows | Select-Object -ExpandProperty App -Unique
Write-Output ""
Write-Output "=== Processos TeamViewer / suspeitos rodando ==="
$susp = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'team|^tv_|intelbras|^cam|dvr|nvr|sim.?next|smartpss|ivms|anydesk|webcam|rtsp' }
if ($susp) { $susp | Select-Object Name, Id, Path | Sort-Object Name | Format-Table -AutoSize | Out-String } else { Write-Output "(nenhum processo suspeito rodando)" }
Write-Output "=== Servicos TeamViewer ==="
$sv = Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'team' -or $_.DisplayName -match 'TeamViewer' }
if ($sv) { $sv | Select-Object Name, State, StartMode | Format-Table -AutoSize | Out-String } else { Write-Output "(nenhum servico TeamViewer)" }
Write-Output "=== Drivers TeamViewer ==="
$dv = Get-CimInstance Win32_SystemDriver -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'team|^tv_' }
if ($dv) { $dv | Select-Object Name, State, PathName | Format-Table -AutoSize | Out-String } else { Write-Output "(nenhum driver TeamViewer)" }
Write-Output "=== Dispositivos de camera (PnP) ==="
Get-PnpDevice -Class Camera, Image -ErrorAction SilentlyContinue | Select-Object Status, FriendlyName | Format-Table -AutoSize | Out-String
Write-Output "=== Auto-login (decide se reiniciar e seguro) ==="
$wl = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" -ErrorAction SilentlyContinue
Write-Output ("AutoAdminLogon={0}  DefaultUserName={1}" -f $wl.AutoAdminLogon, $wl.DefaultUserName)
'@

$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($readScript))
$remote = '$b="{0}";$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b));Invoke-Expression $s' -f $b64
$body = @{ script = $remote } | ConvertTo-Json

Write-Host "`nProcurando em $($t.hostname)..." -ForegroundColor Yellow
$resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($t.id)/run" -Method Post `
    -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" -Body $body -TimeoutSec 45

Write-Host "`n--- quem segura a camera ($($t.hostname)) ---" -ForegroundColor Green
$resp.output
Write-Host "--- fim ---" -ForegroundColor Green
