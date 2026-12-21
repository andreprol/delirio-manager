# set-shelly-devices.ps1 -- grava SHELLY_DEVICES no .env do clock-proxy a partir do
# cadastro feito pelo shelly-relogio.ps1 (C:\DtClockProxy\.secrets\shelly-relogios.json).
# Executar no Servidor Skill (o deploy.ps1 copia este script para C:\DtClockProxy\shelly),
# DEPOIS do Setup do Shelly e ANTES de testar o botao. Compativel com PowerShell 5.1.
#
# - So vai pro .env o que o clock-proxy precisa: host (IP do Shelly), realm (id) e ha1.
#   A senha em texto nao sai do arquivo de segredos -- mas o ha1 sozinho ja basta para
#   comandar o Shelly (digest), entao o .env e tao sensivel quanto a senha.
# - Nada de segredo aparece na tela: so a lista de lojas cadastradas.
# - Faz backup do .env antes (em .secrets), grava sem BOM (dotenv leria a 1a linha errada com BOM) e
#   reinicia o dt-clock-proxy pelo PM2 pra carregar a variavel nova.
param(
    [string]$SecretsPath = 'C:\DtClockProxy\.secrets\shelly-relogios.json',
    [string]$EnvPath     = 'C:\DtClockProxy\.env'
)
$ErrorActionPreference = 'Stop'

# Loja (nome usado no shelly-relogio.ps1) -> IP do RELOGIO (chave do SHELLY_DEVICES).
$RelogioPorLoja = @{
    Metro = '192.168.14.151'; Gavea = '192.168.15.151'; Bshop = '192.168.12.151'
    Citta = '192.168.13.151'; Ipanema = '192.168.18.151'; RioSul = '192.168.16.151'
    Tijuca = '192.168.20.151'; Assembleia = '192.168.0.151'; Niteroi = '192.168.10.150'
}

if (-not (Test-Path $SecretsPath)) { throw "Cadastro dos Shelly nao encontrado: $SecretsPath" }
if (-not (Test-Path $EnvPath))     { throw ".env do clock-proxy nao encontrado: $EnvPath" }

$cadastro = Get-Content $SecretsPath -Raw | ConvertFrom-Json
$devices = [ordered]@{}
foreach ($p in $cadastro.PSObject.Properties) {
    $loja = $p.Name
    if ($loja -like '*-antigo-*') { continue }              # cadastros arquivados (troca de aparelho)
    if (-not $RelogioPorLoja.ContainsKey($loja)) { continue } # EC nao tem relogio
    $d = $p.Value
    if (-not ($d.ip -and $d.id -and $d.ha1)) { throw "Cadastro incompleto da loja $loja (falta ip, id ou ha1)" }
    if ($d.ha1 -notmatch '^[0-9a-f]{64}$') { throw "ha1 da loja $loja em formato inesperado" }
    $devices[$RelogioPorLoja[$loja]] = [ordered]@{ host = $d.ip; realm = $d.id; ha1 = $d.ha1 }
}
if ($devices.Count -eq 0) { throw 'Nenhum Shelly cadastrado ainda (rode o Setup do shelly-relogio.ps1 primeiro)' }

$linha = 'SHELLY_DEVICES=' + ($devices | ConvertTo-Json -Compress -Depth 5)

# backup dentro da pasta restrita dos segredos (o .env tem o ha1, que vale como senha no digest)
Copy-Item $EnvPath (Join-Path (Split-Path $SecretsPath) "env.bak-$(Get-Date -Format yyyyMMdd-HHmmss)")
$linhas = @(Get-Content $EnvPath | Where-Object { $_ -notmatch '^\s*SHELLY_DEVICES\s*=' })
$linhas += $linha
[IO.File]::WriteAllText($EnvPath, (($linhas -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($false)))

Write-Host "SHELLY_DEVICES gravado com $($devices.Count) relogio(s):" -ForegroundColor Green
foreach ($ip in $devices.Keys) { Write-Host "   relogio $ip -> Shelly $($devices[$ip].host)" }

pm2 restart dt-clock-proxy --update-env | Out-Null
Start-Sleep -Seconds 3
$h = $null
try { $h = Invoke-RestMethod http://localhost:4321/health -TimeoutSec 10 } catch { }   # ErrorActionPreference=Stop: sem try o script morre aqui
if ($h.ok) { Write-Host 'OK -- dt-clock-proxy reiniciado e respondendo' -ForegroundColor Green }
else { Write-Host 'ATENCAO: dt-clock-proxy nao respondeu ao /health -- ver pm2 logs dt-clock-proxy --lines 30 --nostream' -ForegroundColor Red }
