#Requires -Version 7
<#
.SYNOPSIS
    Configura e testa o Shelly 1PM Mini Gen4 que liga/desliga a tomada do relogio de
    ponto Henry Hexa de cada loja (reinicio remoto do relogio).

.DESCRIPTION
    -Action Setup    (BANCADA) PC conectado no Wi-Fi proprio do Shelly
                     ("Shelly1PMMiniG4-XXXXXXXXXXXX"), endereco 192.168.33.1. Aplica tudo
                     de uma vez:
                       - nome "Relogio <Loja>", fuso America/Sao_Paulo
                       - saida LIGADA ao voltar a energia (initial_state=on)
                       - auto-religar em 60 s se alguem/algo desligar (rede de seguranca)
                       - entrada SW ignorada (in_mode=detached)
                       - Cloud, Matter, Zigbee e Bluetooth desligados
                       - senha de acesso (gerada aqui, salva em .secrets\shelly-relogios.json)
                       - Wi-Fi da loja com IP fixo <rede da loja>.152 (conferido antes de seguir)
                       - Wi-Fi proprio do Shelly continua ligado como plano B, mas COM SENHA
                         (salva no mesmo arquivo); a conexao do PC com ele cai no fim, e normal
                     Desligar o Wi-Fi proprio depois, na loja, com -Action Lockdown.
    -Action Check    (REDE DA LOJA) le modelo, firmware, Wi-Fi, estado da saida e potencia.
    -Action Reboot   (REDE DA LOJA) desliga a tomada e o proprio Shelly religa em
                     -OffSeconds (padrao 10). E o mesmo comando que o botao do dashboard
                     vai usar.
    -Action Update   (REDE DA LOJA) atualiza o firmware (precisa de internet na loja).
    -Action Lockdown (REDE DA LOJA) desliga o Wi-Fi proprio do Shelly, so depois de
                     confirmar que o Shelly certo responde pelo IP .152 no Wi-Fi da loja.

    Rede da loja = um PC dentro da LAN daquela loja (ex: BOH via Acesso Remoto) ou o
    Servidor Skill pela VPN.

.EXAMPLE
    pwsh -File deploy\shelly-relogio.ps1 -Action Setup -Loja Metro -WifiSsid "DELIRIO-METRO"
    pwsh -File deploy\shelly-relogio.ps1 -Action Check  -Loja Metro
    pwsh -File deploy\shelly-relogio.ps1 -Action Reboot -Loja Metro
#>
param(
    [Parameter(Mandatory)]
    [ValidateSet('Setup', 'Check', 'Reboot', 'Update', 'Lockdown')]
    [string]$Action,

    [Parameter(Mandatory)]
    [ValidateSet('Metro', 'Gavea', 'Bshop', 'Citta', 'Ipanema', 'RioSul', 'Tijuca', 'Assembleia', 'Niteroi', 'EC')]
    [string]$Loja,

    [string]$WifiSsid,
    [securestring]$WifiPassword,   # opcional; sem ele o script pergunta
    [ValidateRange(5, 120)] [int]$OffSeconds = 10,
    [string]$ShellyIp,
    [switch]$Force,                # Setup: aceita trocar o Shelly ja cadastrado da loja
    [string]$SecretsPath = "$PSScriptRoot\..\.secrets\shelly-relogios.json"
)

$ErrorActionPreference = 'Stop'

# Rede de cada loja: relogio em .151 (Niteroi .150), Shelly sempre em .152
# (definido e conferido nos pfSense em 04/12/2026).
$Redes = @{
    Metro = '192.168.14'; Gavea = '192.168.15'; Bshop = '192.168.12'; Citta = '192.168.13'
    Ipanema = '192.168.18'; RioSul = '192.168.16'; Tijuca = '192.168.20'
    Assembleia = '192.168.0'; Niteroi = '192.168.10'; EC = '192.168.17'
}
$ModeloEsperado = 'S4SW-001P8EU'
$Rede = $Redes[$Loja]
$IpLoja = "$Rede.152"
if (-not $ShellyIp) { $ShellyIp = if ($Action -eq 'Setup') { '192.168.33.1' } else { $IpLoja } }

# ---------------------------------------------------------------- segredos
function Read-Secrets {
    if (Test-Path $SecretsPath) {
        $h = Get-Content $SecretsPath -Raw | ConvertFrom-Json -AsHashtable
        if ($null -ne $h) { return $h }
    }
    return @{}
}
function Save-Secrets([hashtable]$s) {
    $dir = Split-Path $SecretsPath
    if (-not (Test-Path $dir)) { throw "Pasta de segredos nao existe: $dir" }
    $tmp = "$SecretsPath.tmp"
    $s | ConvertTo-Json -Depth 5 | Set-Content -Path $tmp -Encoding utf8NoBOM
    Move-Item -Force $tmp $SecretsPath
}
function Get-Sha256Hex([string]$text) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    return -join ([Security.Cryptography.SHA256]::HashData($bytes) | ForEach-Object { $_.ToString('x2') })
}
function New-Password {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    return -join (1..24 | ForEach-Object { $chars[[Security.Cryptography.RandomNumberGenerator]::GetInt32($chars.Length)] })
}

# ---------------------------------------------------------------- RPC
# Digest SHA-256 (RFC 7616) no cabecalho Authorization, o mesmo que "curl --anyauth"
# usa; a doc Gen2 aceita em qualquer versao de firmware.
$script:Ha1 = $null
$script:Realm = $null
$script:RpcId = 0

class ShellyTransportError : Exception { ShellyTransportError([string]$m) : base($m) {} }

function Invoke-ShellyRpc {
    param([string]$Method, [hashtable]$Params = @{}, [switch]$Optional, [int]$TimeoutSec = 15)
    $script:RpcId++
    $body = [ordered]@{ id = $script:RpcId; method = $Method }
    if ($Params.Count) { $body.params = $Params }
    $json = $body | ConvertTo-Json -Depth 10 -Compress

    $send = {
        param([hashtable]$headers)
        try {
            Invoke-WebRequest -Uri "http://$ShellyIp/rpc" -Method Post -Body $json -Headers $headers `
                -ContentType 'application/json' -TimeoutSec $TimeoutSec -SkipHttpErrorCheck
        } catch {
            throw [ShellyTransportError]::new("$Method : sem resposta de $ShellyIp ($($_.Exception.Message))")
        }
    }

    $resp = & $send @{}
    if ($resp.StatusCode -eq 401) {
        if (-not $script:Ha1) { throw "$Method pediu senha e nao ha senha salva para $Loja em $SecretsPath" }
        $hdr = [string]$resp.Headers['WWW-Authenticate']
        if ($hdr -notmatch 'nonce="([^"]+)"') { throw "$Method : 401 sem nonce ($hdr)" }
        $nonce = $Matches[1]
        $realm = if ($hdr -match 'realm="([^"]+)"') { $Matches[1] } else { $script:Realm }
        $cnonce = '{0:x16}' -f [Security.Cryptography.RandomNumberGenerator]::GetInt32([int]::MaxValue)
        $nc = '00000001'
        $ha2 = Get-Sha256Hex 'POST:/rpc'
        $response = Get-Sha256Hex "$($script:Ha1):${nonce}:${nc}:${cnonce}:auth:$ha2"
        $auth = "Digest username=`"admin`", realm=`"$realm`", nonce=`"$nonce`", uri=`"/rpc`", " +
                "algorithm=SHA-256, response=`"$response`", qop=auth, nc=$nc, cnonce=`"$cnonce`""
        $resp = & $send @{ Authorization = $auth }
        if ($resp.StatusCode -eq 401) { throw "$Method : senha recusada pelo Shelly (confira .secrets)" }
    }
    if ($resp.StatusCode -eq 429) { throw "$Method : Shelly bloqueou por excesso de tentativas, espere alguns minutos" }

    $data = $null
    if ($resp.Content) { try { $data = $resp.Content | ConvertFrom-Json -AsHashtable } catch { } }
    $err = if ($data -is [hashtable] -and $data.ContainsKey('error')) { $data.error }
           elseif ($resp.StatusCode -ge 400) { @{ code = $resp.StatusCode; message = $resp.Content } }
           elseif ($data -isnot [hashtable] -or -not $data.ContainsKey('result')) { @{ code = 'resposta'; message = "invalida de $ShellyIp (e mesmo um Shelly?)" } }
           else { $null }
    if ($err) {
        if ($Optional) { Write-Host "   (ignorado) $Method -> $($err.code) $($err.message)" -ForegroundColor DarkGray; return $null }
        throw "$Method falhou: $($err.code) $($err.message)"
    }
    return $data.result
}

function Use-SavedAuth([hashtable]$secrets) {
    $s = $secrets[$Loja]
    if ($s) { $script:Ha1 = $s.ha1; $script:Realm = $s.id }
}

function Get-Info {
    try { $i = Invoke-ShellyRpc 'Shelly.GetDeviceInfo' -TimeoutSec 8 }
    catch { throw "Shelly nao respondeu em $ShellyIp ($($_.Exception.Message)). $(if ($Action -eq 'Setup') { 'O PC esta conectado no Wi-Fi Shelly1PMMiniG4-...? A luz pisca 1 s acesa / 1 s apagada? Se nao, segure o botao 5 s.' } else { 'Este PC esta na rede da loja?' })" }
    if ($i.model -ne $ModeloEsperado) { throw "Em $ShellyIp responde '$($i.model)', nao o Shelly esperado ($ModeloEsperado)." }
    return $i
}

# Confere que quem responde e o Shelly cadastrado para esta loja.
function Assert-RegisteredDevice([hashtable]$secrets) {
    $s = $secrets[$Loja]
    if (-not $s) { throw "Nenhum Shelly cadastrado para $Loja em $SecretsPath (rode o Setup primeiro)." }
    $i = Get-Info
    if ($i.id -ne $s.id) { throw "Em $ShellyIp responde $($i.id), mas o cadastrado para $Loja e $($s.id)." }
    Use-SavedAuth $secrets
    return $i
}

function Show-Status {
    $info = Get-Info
    $sw = Invoke-ShellyRpc 'Switch.GetStatus' @{ id = 0 }
    $wifi = Invoke-ShellyRpc 'Wifi.GetStatus'
    $cfg = Invoke-ShellyRpc 'Switch.GetConfig' @{ id = 0 }
    [pscustomobject]@{
        Loja = $Loja; IP = $ShellyIp; Modelo = $info.model; Firmware = $info.ver; MAC = $info.mac
        Saida = if ($sw.output) { 'LIGADA' } else { 'DESLIGADA' }
        PotenciaW = $sw.apower; TensaoV = $sw.voltage
        AoVoltarEnergia = $cfg.initial_state; AutoReligar = "$($cfg.auto_on) ($($cfg.auto_on_delay)s)"
        WiFi = "$($wifi.status) $($wifi.ssid) rssi=$($wifi.rssi)"
    } | Format-List
}

# ---------------------------------------------------------------- acoes
$secrets = Read-Secrets

switch ($Action) {
    'Setup' {
        if (-not $WifiSsid) { throw 'Setup precisa de -WifiSsid (nome do Wi-Fi da LAN da loja, nao o de convidados).' }
        if ($Loja -eq 'Assembleia') {
            Write-Host "ATENCAO Assembleia: o .152 esta dentro do pool DHCP. Crie a reserva por MAC no pfSense ANTES de instalar (o MAC aparece no passo 1)." -ForegroundColor Yellow
        }
        $wifiPass = if ($WifiPassword) { [Net.NetworkCredential]::new('', $WifiPassword).Password }
                    else { Read-Host "Senha do Wi-Fi '$WifiSsid' (nao fica salva)" -MaskInput }
        if (-not $wifiPass) { throw 'Senha do Wi-Fi vazia.' }

        Write-Host "1/9 Lendo o Shelly em $ShellyIp ..." -ForegroundColor Cyan
        $info = Get-Info
        Write-Host "    $($info.id)  MAC $($info.mac)  firmware $($info.ver)"

        $old = $secrets[$Loja]
        if ($old -and $old.id -ne $info.id) {
            if (-not $Force) {
                throw "$Loja ja tem outro Shelly cadastrado ($($old.id)). Se e troca de aparelho, rode com -Force (o cadastro antigo fica guardado)."
            }
            $secrets["$Loja-antigo-$(Get-Date -Format yyyyMMddHHmmss)"] = $old
            $secrets.Remove($Loja)
            Save-Secrets $secrets
        }

        if ($info.auth_en) {
            Use-SavedAuth $secrets
            if (-not $script:Ha1 -or $script:Realm -ne $info.id) {
                throw "Este Shelly ja tem senha e ela nao bate com a salva para $Loja. Reset de fabrica: segure o botao 10 s e rode de novo."
            }
            Write-Host '    Ja tinha senha (salva), reaplicando o resto.'
        }

        Write-Host '2/9 Nome e fuso horario' -ForegroundColor Cyan
        Invoke-ShellyRpc 'Sys.SetConfig' @{ config = @{ device = @{ name = "Relogio $Loja" }; location = @{ tz = 'America/Sao_Paulo' } } } | Out-Null

        Write-Host '3/9 Saida: ligada ao voltar energia, auto-religar 60 s, entrada SW ignorada' -ForegroundColor Cyan
        Invoke-ShellyRpc 'Switch.SetConfig' @{ id = 0; config = @{
                name = "Relogio $Loja"; initial_state = 'on'; in_mode = 'detached'
                auto_on = $true; auto_on_delay = 60; auto_off = $false
            } } | Out-Null
        Invoke-ShellyRpc 'Switch.Set' @{ id = 0; on = $true } | Out-Null

        Write-Host '4/9 Desligando Cloud, Matter, Zigbee e Bluetooth' -ForegroundColor Cyan
        foreach ($svc in 'Cloud', 'Matter', 'Zigbee', 'BLE') {
            Invoke-ShellyRpc "$svc.SetConfig" @{ config = @{ enable = $false } } -Optional | Out-Null
        }

        if (-not $info.auth_en) {
            Write-Host '5/9 Criando senhas (acesso e Wi-Fi proprio), salvas em .secrets' -ForegroundColor Cyan
            $senha = New-Password
            $ha1 = Get-Sha256Hex "admin:$($info.id):$senha"
            # salva ANTES de aplicar: se a chamada cair no meio, a senha nao se perde
            $secrets[$Loja] = @{ id = $info.id; mac = $info.mac; ip = $IpLoja; user = 'admin'; password = $senha
                ha1 = $ha1; apPassword = New-Password; configuredAt = (Get-Date).ToString('s') }
            Save-Secrets $secrets
            Invoke-ShellyRpc 'Shelly.SetAuth' @{ user = 'admin'; realm = $info.id; ha1 = $ha1 } | Out-Null
            $script:Ha1 = $ha1; $script:Realm = $info.id
            Invoke-ShellyRpc 'Shelly.GetStatus' | Out-Null   # prova que a senha funciona
        } else {
            Write-Host '5/9 Senha ja existente mantida' -ForegroundColor Cyan
            if (-not $secrets[$Loja].apPassword) { $secrets[$Loja].apPassword = New-Password; Save-Secrets $secrets }
        }

        Write-Host '6/9 Conferindo a saida' -ForegroundColor Cyan
        $cfg = Invoke-ShellyRpc 'Switch.GetConfig' @{ id = 0 }
        if ($cfg.initial_state -ne 'on' -or -not $cfg.auto_on) { throw "Config da saida nao ficou certa: initial_state=$($cfg.initial_state) auto_on=$($cfg.auto_on)" }

        Write-Host "7/9 Wi-Fi da loja: $WifiSsid, IP fixo $IpLoja" -ForegroundColor Cyan
        $sta = @{ ssid = $WifiSsid; pass = $wifiPass; enable = $true; ipv4mode = 'static'
            ip = $IpLoja; netmask = '255.255.255.0'; gw = "$Rede.1"; nameserver = "$Rede.1" }
        try {
            Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ sta = $sta } } | Out-Null
        } catch [ShellyTransportError] {
            # o Shelly reconecta ~1 s depois de gravar; a resposta pode se perder
            Write-Host '    (conexao oscilou ao gravar, conferindo...)' -ForegroundColor DarkGray
        }
        $wcfg = $null
        foreach ($t in 1..10) {
            try { $wcfg = Invoke-ShellyRpc 'Wifi.GetConfig' -TimeoutSec 5; break }
            catch [ShellyTransportError] { Start-Sleep -Seconds 3 }
        }
        if (-not $wcfg) { throw 'Perdi a conexao com o Shelly e nao consegui conferir o Wi-Fi. Reconecte o PC no Wi-Fi Shelly1PMMiniG4-... e rode o Setup de novo.' }
        if ($wcfg.sta.ssid -ne $WifiSsid -or $wcfg.sta.ip -ne $IpLoja -or $wcfg.sta.ipv4mode -ne 'static' -or -not $wcfg.sta.enable) {
            throw "Wi-Fi da loja nao ficou gravado certo: ssid=$($wcfg.sta.ssid) ip=$($wcfg.sta.ip) modo=$($wcfg.sta.ipv4mode)"
        }

        Write-Host '8/9 Agendando reinicio do Shelly em 5 s' -ForegroundColor Cyan
        Invoke-ShellyRpc 'Shelly.Reboot' @{ delay_ms = 5000 } | Out-Null

        Write-Host '9/9 Colocando senha no Wi-Fi proprio do Shelly (a conexao deste PC com ele vai cair)' -ForegroundColor Cyan
        try {
            Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ ap = @{ enable = $true; is_open = $false; pass = $secrets[$Loja].apPassword } } } -TimeoutSec 5 | Out-Null
        } catch [ShellyTransportError] { }

        Write-Host ''
        Write-Host "PRONTO. Etiqueta: Relogio $Loja | IP $IpLoja | MAC $($info.mac)" -ForegroundColor Green
        if ($Loja -eq 'Assembleia') {
            Write-Host "Assembleia: reserva DHCP no pfSense para MAC $($info.mac) -> $IpLoja ANTES de instalar." -ForegroundColor Yellow
        }
        Write-Host 'Na loja: depois de instalado, rodar -Action Check a partir da rede da loja.'
    }

    'Check' {
        Assert-RegisteredDevice $secrets | Out-Null
        Show-Status
    }

    'Reboot' {
        Assert-RegisteredDevice $secrets | Out-Null
        $before = Invoke-ShellyRpc 'Switch.GetStatus' @{ id = 0 }
        Write-Host "Antes: saida $(if ($before.output) {'LIGADA'} else {'DESLIGADA'}), $($before.apower) W"
        Invoke-ShellyRpc 'Switch.Set' @{ id = 0; on = $false; toggle_after = $OffSeconds; tag = 'reinicio-relogio' } | Out-Null
        Write-Host "Tomada desligada. O Shelly religa sozinho em $OffSeconds s." -ForegroundColor Yellow
        Start-Sleep -Seconds ($OffSeconds + 3)
        $after = Invoke-ShellyRpc 'Switch.GetStatus' @{ id = 0 }
        if (-not $after.output) { throw "Saida continua DESLIGADA depois de $OffSeconds s (o auto-religar de 60 s ainda deve ligar)." }
        Write-Host "Religada. Consumo agora: $($after.apower) W. O relogio leva ~1-2 min para voltar a responder." -ForegroundColor Green
    }

    'Update' {
        Assert-RegisteredDevice $secrets | Out-Null
        $chk = Invoke-ShellyRpc 'Shelly.CheckForUpdate' -TimeoutSec 30
        if (-not $chk.stable) { Write-Host 'Firmware ja esta na ultima versao estavel.'; break }
        Write-Host "Atualizando para $($chk.stable.version) (o Shelly reinicia; a tomada volta ligada)..." -ForegroundColor Yellow
        Invoke-ShellyRpc 'Shelly.Update' @{ stage = 'stable' } | Out-Null
    }

    'Lockdown' {
        if ($ShellyIp -ne $IpLoja) { throw "Lockdown so pelo IP da loja ($IpLoja), para provar que o Wi-Fi da loja funciona antes de desligar o plano B." }
        Assert-RegisteredDevice $secrets | Out-Null
        $ws = Invoke-ShellyRpc 'Wifi.GetStatus'
        if ($ws.status -ne 'got ip') { throw "Wi-Fi da loja nao esta conectado (status=$($ws.status)); mantendo o Wi-Fi proprio ligado." }
        Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ ap = @{ enable = $false } } } | Out-Null
        Write-Host "Wi-Fi proprio do Shelly desligado. Para voltar: segurar o botao 5 s no aparelho." -ForegroundColor Green
    }
}
