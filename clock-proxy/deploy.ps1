# deploy.ps1 -- copia arquivos do PC local e reinicia via PM2
# Executar no Servidor Skill: .\deploy.ps1
# -Src: pasta clock-proxy de origem (precisa ter a pasta irma deploy\ ao lado). Padrao e o F:
# redirecionado pelo RDP; sem ele (RDP de outra maquina), baixar o repo do GitHub numa pasta
# local e passar -Src C:\Temp\...\clock-proxy (21/12/2026).
param([string]$Src = "\\tsclient\F\RichClub\clock-proxy")

$src = $Src
if (-not (Test-Path -LiteralPath "$src\server.js")) {
    Write-Host "ERRO -- $src\server.js nao encontrado (drive F: nao redirecionado no RDP?). Passe -Src. Nada foi copiado." -ForegroundColor Red
    exit 1
}
$dst = "C:\DtClockProxy"

# Ferramentas do Shelly (reinicio do relogio) ficam no proprio servidor: na loja o Andre
# entra por RDP do laptop, sem o drive F: redirecionado. O cadastro (senhas dos Shelly) e os
# backups do .env ficam em $dst\.secrets, so para Administradores/SYSTEM/quem rodou o deploy.
# Vem ANTES da copia dos modulos: se a permissao falhar, o deploy para sem mexer em nada.
New-Item -ItemType Directory -Force "$dst\.secrets" | Out-Null
icacls "$dst\.secrets" /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "${env:USERDOMAIN}\${env:USERNAME}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERRO -- nao consegui restringir as permissoes de $dst\.secrets (rode o PowerShell como Administrador). Nada foi copiado." -ForegroundColor Red
    exit 1
}
New-Item -ItemType Directory -Force "$dst\shelly" | Out-Null
Copy-Item "$(Split-Path $src)\deploy\shelly-relogio.ps1" "$dst\shelly\shelly-relogio.ps1" -Force
Copy-Item "$src\set-shelly-devices.ps1" "$dst\shelly\set-shelly-devices.ps1" -Force
Write-Host "Ferramentas do Shelly em $dst\shelly (PowerShell $($PSVersionTable.PSVersion))" -ForegroundColor Cyan

Write-Host "Copiando arquivos..." -ForegroundColor Cyan
# Todos os modulos que o server.js carrega (require('./...')). A lista antiga copiava so
# henry-hexa/server/ecosystem e deixava de fora utils, newClockFlags e os modulos novos do
# reinicio via Shelly (clockReboot, clockQueue, shelly) -- server.js novo cairia com
# "Cannot find module" no Servidor Skill. Testes (*.test.js) nao vao.
$modulos = 'server.js', 'henry-hexa.js', 'utils.js', 'newClockFlags.js',
           'clockReboot.js', 'clockQueue.js', 'shelly.js', 'ecosystem.config.js'
foreach ($m in $modulos) {
    Copy-Item "$src\$m" "$dst\$m" -Force
}
# Ferramenta de migracao da antiga C:\Linx\AFDs\Diario_2026 pra raiz de AFDs (21/12/2026).
Copy-Item "$src\migrate-afd-diario.ps1" "$dst\migrate-afd-diario.ps1" -Force
Write-Host "Reiniciando via PM2..." -ForegroundColor Cyan
Set-Location $dst

# Usa PM2 se disponivel, caso contrario cai no node direto
# Nome real do processo e' "dt-clock-proxy" (minusculo/hifen, igual ecosystem.config.js).
# "pm2 describe" em vez de "pm2 jlist | ConvertFrom-Json" -- jlist pode trazer JSON com
# chave duplicada (ex: username/USERNAME do ambiente) e quebrar o parse, fazendo o script
# achar que nao tem instancia rodando e criar um processo fantasma duplicado (bug real,
# visto ao vivo em 03/12/2026 -- "DtClockProxy" cluster entrou em crash-loop por EADDRINUSE
# enquanto "dt-clock-proxy" ja segurava a porta 4321).
if (Get-Command pm2 -ErrorAction SilentlyContinue) {
    pm2 describe dt-clock-proxy *> $null
    if ($LASTEXITCODE -eq 0) {
        pm2 restart dt-clock-proxy
    } else {
        pm2 start ecosystem.config.js
    }
    Start-Sleep -Seconds 3
} else {
    # Fallback: bare node (usar apenas se PM2 nao instalado)
    Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 1
    Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $dst -WindowStyle Normal
    Start-Sleep -Seconds 2
}

$health = Invoke-RestMethod http://localhost:4321/health -ErrorAction SilentlyContinue
if ($health.ok) {
    Write-Host "OK -- servidor rodando na porta 4321" -ForegroundColor Green
} else {
    Write-Host "ERRO -- servidor nao respondeu. Ver logs: pm2 logs dt-clock-proxy" -ForegroundColor Red
}
