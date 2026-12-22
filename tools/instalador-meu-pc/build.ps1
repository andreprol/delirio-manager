param(
    [string]$LinkUrl,
    [switch]$SoAgente,   # so instala o agente: sem link pessoal e sem atalho
    [string]$Saida = "Instalar-PC-Kione.exe",
    [string]$ServerUrl = "https://dt-manager.brazilsouth.cloudapp.azure.com"
)
$ErrorActionPreference = "Stop"

if ($SoAgente -and $LinkUrl) { throw "Use -SoAgente ou -LinkUrl, nao os dois." }
if ($SoAgente -and -not $PSBoundParameters.ContainsKey('Saida')) { throw "Com -SoAgente, informe -Saida (nome do .exe)." }
if ($Saida -notmatch '^[A-Za-z0-9._-]+\.exe$') { throw "Saida precisa ser so um nome de arquivo .exe." }
# Sem -LinkUrl: pergunta aqui (o token nao fica no historico do PSReadLine).
if (-not $LinkUrl -and -not $SoAgente) {
    $LinkUrl = Read-Host "Link pessoal (https://<servidor>/meu-pc/#t=<token>)"
}

# Mesma regra do validateConfig (install.go): ambos https, link = server + /meu-pc/#t=<token>
$prefix = "$ServerUrl/meu-pc/#t="
if (-not $ServerUrl.StartsWith("https://") -or $ServerUrl.EndsWith("/")) {
    throw "ServerUrl precisa ser https:// e sem barra no final."
}
if (-not $SoAgente -and (-not $LinkUrl.StartsWith($prefix) -or $LinkUrl.Length -le $prefix.Length)) {
    throw "LinkUrl precisa comecar com $prefix e ter o token."
}

Push-Location $PSScriptRoot
try {
    $oldGoos = $env:GOOS; $oldGoarch = $env:GOARCH
    New-Item -ItemType Directory -Force dist | Out-Null
    $env:GOOS = "windows"; $env:GOARCH = "amd64"
    $ld = "-H windowsgui -s -w -X main.serverURL=$ServerUrl -X main.linkURL=$LinkUrl"
    if ($SoAgente) { $ld += " -X main.agentOnly=1" }
    go build -trimpath -ldflags $ld -o "dist\$Saida" .
    if ($LASTEXITCODE -ne 0) { throw "go build falhou" }
    Write-Host "OK: $PSScriptRoot\dist\$Saida"
}
finally {
    $env:GOOS = $oldGoos; $env:GOARCH = $oldGoarch
    Pop-Location
}
