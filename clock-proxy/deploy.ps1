# deploy.ps1 -- copia arquivos do PC local e reinicia via PM2
# Executar no Servidor Skill: .\deploy.ps1

$src = "\\tsclient\F\RichClub\clock-proxy"
$dst = "C:\DtClockProxy"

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
