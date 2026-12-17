param(
    [string]$LinkUrl,
    [string]$ServerUrl = "https://dt-manager.brazilsouth.cloudapp.azure.com"
)
$ErrorActionPreference = "Stop"

# Sem -LinkUrl: pergunta aqui (o token nao fica no historico do PSReadLine).
if (-not $LinkUrl) {
    $LinkUrl = Read-Host "Link pessoal (https://<servidor>/meu-pc/#t=<token>)"
}

# Mesma regra do validateConfig (install.go): ambos https, link = server + /meu-pc/#t=<token>
$prefix = "$ServerUrl/meu-pc/#t="
if (-not $ServerUrl.StartsWith("https://") -or $ServerUrl.EndsWith("/")) {
    throw "ServerUrl precisa ser https:// e sem barra no final."
}
if (-not $LinkUrl.StartsWith($prefix) -or $LinkUrl.Length -le $prefix.Length) {
    throw "LinkUrl precisa comecar com $prefix e ter o token."
}

Push-Location $PSScriptRoot
try {
    $oldGoos = $env:GOOS; $oldGoarch = $env:GOARCH
    New-Item -ItemType Directory -Force dist | Out-Null
    $env:GOOS = "windows"; $env:GOARCH = "amd64"
    $ld = "-H windowsgui -s -w -X main.serverURL=$ServerUrl -X main.linkURL=$LinkUrl"
    go build -ldflags $ld -o dist\Instalar-PC-Kione.exe .
    if ($LASTEXITCODE -ne 0) { throw "go build falhou" }
    Write-Host "OK: $PSScriptRoot\dist\Instalar-PC-Kione.exe"
}
finally {
    $env:GOOS = $oldGoos; $env:GOARCH = $oldGoarch
    Pop-Location
}
