<#
.SYNOPSIS
    Configura e testa o Shelly 1PM Mini Gen4 que liga/desliga a tomada do relogio de
    ponto Henry Hexa de cada loja (reinicio remoto do relogio).

.DESCRIPTION
    Roda em PowerShell 5.1 (powershell.exe) ou 7 (pwsh) -- o Servidor Skill nao precisa
    de nada instalado.

    -Action Setup    Aplica tudo de uma vez:
                       - nome "Relogio <Loja>", fuso America/Sao_Paulo
                       - saida LIGADA ao voltar a energia (initial_state=on)
                       - auto-religar em 60 s se alguem/algo desligar (rede de seguranca)
                       - entrada SW ignorada (in_mode=detached)
                       - Cloud, Matter, Zigbee e Bluetooth desligados
                       - senha de acesso (gerada aqui, salva no arquivo de segredos)
                       - Wi-Fi proprio do Shelly continua ligado como plano B, mas COM SENHA
                     Dois jeitos:
                     a) PELA REDE DA LOJA (sem -WifiSsid) -- o jeito usado nas lojas: o
                        Wi-Fi da loja com IP fixo .152 ja foi preenchido pelo celular na
                        pagina do proprio Shelly (http://192.168.33.1). Roda de um PC que
                        alcanca a loja (Servidor Skill pela VPN). So CONFERE o Wi-Fi.
                     b) BANCADA (com -WifiSsid) -- PC conectado no Wi-Fi proprio do Shelly
                        ("Shelly1PMMiniG4-XXXXXXXXXXXX", 192.168.33.1). Grava o Wi-Fi da loja
                        com IP fixo .152; a conexao do PC com o Shelly cai no fim, e normal.
                     Desligar o Wi-Fi proprio depois, com -Action Lockdown.
    -Action Check    (REDE DA LOJA) le modelo, firmware, Wi-Fi, estado da saida e potencia.
    -Action Reboot   (REDE DA LOJA) desliga a tomada e o proprio Shelly religa em
                     -OffSeconds (padrao 10). E o mesmo comando que o botao do dashboard usa.
    -Action Restart  (REDE DA LOJA) reinicia o PROPRIO Shelly (aplica Cloud/Bluetooth
                     desligados no modo rede). A tomada volta ligada; o relogio pode piscar.
    -Action Update   (REDE DA LOJA) atualiza o firmware (precisa de internet na loja).
    -Action Lockdown (REDE DA LOJA) desliga o Wi-Fi proprio do Shelly, so depois de
                     confirmar que o Shelly certo responde pelo IP .152 no Wi-Fi da loja.

    Rede da loja = o Servidor Skill pela VPN, ou um PC dentro da LAN daquela loja.

.EXAMPLE
    # Servidor Skill (script copiado pelo clock-proxy\deploy.ps1 para C:\DtClockProxy\shelly)
    powershell -ExecutionPolicy Bypass -File C:\DtClockProxy\shelly\shelly-relogio.ps1 -Action Setup -Loja Metro
    powershell -ExecutionPolicy Bypass -File C:\DtClockProxy\shelly\shelly-relogio.ps1 -Action Check -Loja Metro
    # Bancada
    pwsh -File deploy\shelly-relogio.ps1 -Action Setup -Loja Metro -WifiSsid "DELIRIO-METRO"
#>
param(
    [Parameter(Mandatory)]
    [ValidateSet('Setup', 'Check', 'Reboot', 'Restart', 'Update', 'Lockdown')]
    [string]$Action,

    [Parameter(Mandatory)]
    [ValidateSet('Metro', 'Gavea', 'Bshop', 'Citta', 'Ipanema', 'RioSul', 'Tijuca', 'Assembleia', 'Niteroi', 'EC')]
    [string]$Loja,

    [string]$WifiSsid,             # so na bancada; sem ele o Setup confere o Wi-Fi ja gravado
    [securestring]$WifiPassword,   # bancada, opcional; sem ele o script pergunta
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
$Bancada = ($Action -eq 'Setup') -and [bool]$WifiSsid
if (-not $ShellyIp) { $ShellyIp = if ($Bancada) { '192.168.33.1' } else { $IpLoja } }

# ---------------------------------------------------------------- utilitarios (5.1 e 7)
# ConvertFrom-Json -AsHashtable so existe no 7: converte PSCustomObject -> hashtable.
function ConvertTo-HashtableDeep($o) {
    if ($null -eq $o) { return $null }
    if ($o -is [System.Management.Automation.PSCustomObject]) {
        $h = @{}
        foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = ConvertTo-HashtableDeep $p.Value }
        return $h
    }
    if ($o -is [System.Collections.IList]) { return , @($o | ForEach-Object { ConvertTo-HashtableDeep $_ }) }
    return $o
}
function ConvertFrom-JsonHashtable([string]$text) {
    return ConvertTo-HashtableDeep ($text | ConvertFrom-Json)
}
function Get-Sha256Hex([string]$text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)) } finally { $sha.Dispose() }
    return -join ($hash | ForEach-Object { $_.ToString('x2') })
}
function Get-RandomBytes([int]$n) {
    $b = New-Object byte[] $n
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($b) } finally { $rng.Dispose() }
    return , $b
}
function New-Password {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $limite = 256 - (256 % $chars.Length)   # descarta o resto: sem vies de modulo
    $out = ''
    while ($out.Length -lt 24) {
        foreach ($x in (Get-RandomBytes 32)) {
            if ($x -lt $limite -and $out.Length -lt 24) { $out += $chars[$x % $chars.Length] }
        }
    }
    return $out
}

# ---------------------------------------------------------------- segredos
function Read-Secrets {
    if (Test-Path $SecretsPath) {
        $h = ConvertFrom-JsonHashtable (Get-Content $SecretsPath -Raw)
        if ($null -ne $h) { return $h }
    }
    return @{}
}
function Save-Secrets([hashtable]$s) {
    $dir = Split-Path $SecretsPath
    if (-not (Test-Path $dir)) { throw "Pasta de segredos nao existe: $dir" }
    $full = Join-Path (Resolve-Path $dir).Path (Split-Path $SecretsPath -Leaf)
    $tmp = "$full.tmp"
    [IO.File]::WriteAllText($tmp, ($s | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
    Move-Item -Force $tmp $full
}

# ---------------------------------------------------------------- RPC
# Digest SHA-256 (RFC 7616) no cabecalho Authorization, o mesmo que "curl --anyauth"
# usa; a doc Gen2 aceita em qualquer versao de firmware.
$script:Ha1 = $null
$script:Realm = $null
$script:RpcId = 0

class ShellyTransportError : Exception { ShellyTransportError([string]$m) : base($m) {} }

# POST cru com HttpWebRequest: no 5.1 o Invoke-WebRequest lanca excecao no 401 e nao
# entrega o WWW-Authenticate de um jeito igual ao do 7. Devolve status/cabecalho/corpo;
# falha de rede (sem resposta nenhuma) sobe como excecao.
function Invoke-HttpPost([string]$Uri, [string]$Body, [hashtable]$Headers, [int]$TimeoutSec) {
    $req = [Net.HttpWebRequest][Net.WebRequest]::Create($Uri)
    $req.Method = 'POST'
    $req.ContentType = 'application/json'
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.KeepAlive = $false
    $req.Proxy = $null   # IP da loja vai direto pela VPN, nunca por proxy do sistema
    $req.ServicePoint.Expect100Continue = $false
    foreach ($k in $Headers.Keys) { $req.Headers[$k] = $Headers[$k] }
    $bytes = [Text.Encoding]::UTF8.GetBytes($Body)
    $req.ContentLength = $bytes.Length
    $stream = $req.GetRequestStream()
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }

    $resp = $null
    try { $resp = $req.GetResponse() }
    catch {
        $ex = $_.Exception
        while ($ex -and $ex -isnot [Net.WebException]) { $ex = $ex.InnerException }
        if ($ex -and $ex.Response) { $resp = $ex.Response } else { throw }
    }
    try {
        $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
        $content = $reader.ReadToEnd()
        return [pscustomobject]@{
            StatusCode = [int]$resp.StatusCode
            WwwAuth    = [string]$resp.Headers['WWW-Authenticate']
            Content    = $content
        }
    } finally { $resp.Close() }
}

function Invoke-ShellyRpc {
    param([string]$Method, [hashtable]$Params = @{}, [switch]$Optional, [int]$TimeoutSec = 15)
    $script:RpcId++
    $body = [ordered]@{ id = $script:RpcId; method = $Method }
    if ($Params.Count) { $body.params = $Params }
    $json = $body | ConvertTo-Json -Depth 10 -Compress

    $send = {
        param([hashtable]$headers)
        try { Invoke-HttpPost "http://$ShellyIp/rpc" $json $headers $TimeoutSec }
        catch { throw [ShellyTransportError]::new("$Method : sem resposta de $ShellyIp ($($_.Exception.Message))") }
    }

    $resp = & $send @{}
    if ($resp.StatusCode -eq 401) {
        if (-not $script:Ha1) { throw "$Method pediu senha e nao ha senha salva para $Loja em $SecretsPath" }
        $hdr = $resp.WwwAuth
        if ($hdr -notmatch 'nonce="([^"]+)"') { throw "$Method : 401 sem nonce ($hdr)" }
        $nonce = $Matches[1]
        $realm = if ($hdr -match 'realm="([^"]+)"') { $Matches[1] } else { $script:Realm }
        $cnonce = -join ((Get-RandomBytes 8) | ForEach-Object { $_.ToString('x2') })
        $nc = '00000001'
        $ha2 = Get-Sha256Hex 'POST:/rpc'
        $response = Get-Sha256Hex "$($script:Ha1):${nonce}:${nc}:${cnonce}:auth:$ha2"
        $auth = "Digest username=`"admin`", realm=`"$realm`", nonce=`"$nonce`", uri=`"/rpc`", " +
                "algorithm=SHA-256, response=`"$response`", qop=auth, nc=$nc, cnonce=`"$cnonce`""
        $resp = & $send @{ Authorization = $auth }
        if ($resp.StatusCode -eq 401) { throw "$Method : senha recusada pelo Shelly (confira $SecretsPath)" }
    }
    if ($resp.StatusCode -eq 429) { throw "$Method : Shelly bloqueou por excesso de tentativas, espere alguns minutos" }

    $data = $null
    if ($resp.Content) { try { $data = ConvertFrom-JsonHashtable $resp.Content } catch { } }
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
    catch {
        if ($_.Exception -isnot [ShellyTransportError]) {
            if ($_.Exception.Message -match 'resposta invalida') {
                throw "Em $ShellyIp responde alguma coisa, mas nao parece o Shelly ($($_.Exception.Message)). Outro aparelho pode estar usando esse IP."
            }
            throw   # 401/429 etc. de um Shelly de verdade: mensagem original
        }
        $dica = if ($Bancada) { 'O PC esta conectado no Wi-Fi Shelly1PMMiniG4-...? A luz pisca 1 s acesa / 1 s apagada? Se nao, segure o botao 5 s.' }
                elseif ($Action -eq 'Setup') { "1) Ligue o Wi-Fi do celular no Shelly1PMMiniG4-..., abra http://192.168.33.1 e confira o Wi-Fi da loja com IP fixo $IpLoja (sem IP fixo ele pega outro IP do DHCP). 2) Teste deste PC: Test-NetConnection $IpLoja -Port 80" }
                else { 'Este PC alcanca a rede da loja?' }
        throw "Shelly nao respondeu em $ShellyIp ($($_.Exception.Message)). $dica"
    }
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
        $T = if ($Bancada) { 9 } else { 7 }
        if ($Loja -eq 'Assembleia') {
            Write-Host "ATENCAO Assembleia: o .152 esta dentro do pool DHCP. Crie a reserva por MAC no pfSense ANTES de instalar (o MAC aparece no passo 1)." -ForegroundColor Yellow
        }
        if ($Bancada) {
            $wifiPass = if ($WifiPassword) { [Net.NetworkCredential]::new('', $WifiPassword).Password }
                        else { [Net.NetworkCredential]::new('', (Read-Host "Senha do Wi-Fi '$WifiSsid' (nao fica salva)" -AsSecureString)).Password }
            if (-not $wifiPass) { throw 'Senha do Wi-Fi vazia.' }
        }

        Write-Host "1/$T Lendo o Shelly em $ShellyIp ..." -ForegroundColor Cyan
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
                throw "Este Shelly ja tem senha e ela nao bate com a salva para $Loja em $SecretsPath. Reset de fabrica: segure o botao 10 s, refaca o Wi-Fi pelo celular e rode de novo."
            }
            Write-Host '    Ja tinha senha (salva), reaplicando o resto.'
        }

        if (-not $Bancada) {
            # Wi-Fi preenchido pelo celular: confere ANTES de por senha em qualquer coisa. Se
            # estiver errado, o Andre ainda corrige pelo celular sem precisar de senha nenhuma.
            # Aceita Wi-Fi 1 (sta) ou Wi-Fi 2 (sta1).
            Write-Host "    Conferindo o Wi-Fi da loja (IP fixo $IpLoja) antes de mudar qualquer coisa" -ForegroundColor Cyan
            $wcfg = Invoke-ShellyRpc 'Wifi.GetConfig'
            $wst = Invoke-ShellyRpc 'Wifi.GetStatus'
            $sta = @($wcfg.sta, $wcfg.sta1) | Where-Object { $_ -and $_.enable -and $_.ip -eq $IpLoja } | Select-Object -First 1
            $comoCorrigir = "No celular: rede Shelly1PMMiniG4-..., http://192.168.33.1, Wi-Fi, IP fixo $IpLoja / mascara 255.255.255.0 / gateway $Rede.1 / DNS $Rede.1, salvar e rodar este comando de novo."
            if (-not $sta -or $sta.ipv4mode -ne 'static') {
                throw "O IP fixo $IpLoja nao esta gravado no Wi-Fi do Shelly (sem ele, depois de faltar luz ele pode pegar outro IP). Nada foi alterado. $comoCorrigir"
            }
            if ($wst.sta_ip -and $wst.sta_ip -ne $IpLoja) { throw "O Shelly esta conectado com o IP $($wst.sta_ip), nao $IpLoja. Nada foi alterado. $comoCorrigir" }
            if ($sta.netmask -ne '255.255.255.0' -or $sta.gw -ne "$Rede.1") {
                throw "Mascara/gateway errados no Wi-Fi do Shelly (mascara=$($sta.netmask) gateway=$($sta.gw)). Nada foi alterado. $comoCorrigir"
            }
            Write-Host "    Wi-Fi '$($sta.ssid)' ok, IP fixo $IpLoja, sinal $($wst.rssi) dBm"
            if ($wst.rssi -and [int]$wst.rssi -lt -75) {
                Write-Host '    ATENCAO: sinal fraco (abaixo de -75 dBm). Pode cair de vez em quando; avalie aproximar o roteador.' -ForegroundColor Yellow
            }
        }

        Write-Host "2/$T Nome e fuso horario" -ForegroundColor Cyan
        Invoke-ShellyRpc 'Sys.SetConfig' @{ config = @{ device = @{ name = "Relogio $Loja" }; location = @{ tz = 'America/Sao_Paulo' } } } | Out-Null

        Write-Host "3/$T Saida: ligada ao voltar energia, auto-religar 60 s, entrada SW ignorada" -ForegroundColor Cyan
        Invoke-ShellyRpc 'Switch.SetConfig' @{ id = 0; config = @{
                name = "Relogio $Loja"; initial_state = 'on'; in_mode = 'detached'
                auto_on = $true; auto_on_delay = 60; auto_off = $false
            } } | Out-Null
        Invoke-ShellyRpc 'Switch.Set' @{ id = 0; on = $true } | Out-Null

        Write-Host "4/$T Desligando Cloud, Matter, Zigbee e Bluetooth" -ForegroundColor Cyan
        $pedeReinicio = @()
        foreach ($svc in 'Cloud', 'Matter', 'Zigbee', 'BLE') {
            $r = Invoke-ShellyRpc "$svc.SetConfig" @{ config = @{ enable = $false } } -Optional
            if ($r -and $r.restart_required) { $pedeReinicio += $svc }
        }

        if (-not $info.auth_en) {
            Write-Host "5/$T Criando senhas (acesso e Wi-Fi proprio), salvas em $SecretsPath" -ForegroundColor Cyan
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
            Write-Host "5/$T Senha ja existente mantida" -ForegroundColor Cyan
            if (-not $secrets[$Loja].apPassword) { $secrets[$Loja].apPassword = New-Password; Save-Secrets $secrets }
        }

        Write-Host "6/$T Conferindo a saida" -ForegroundColor Cyan
        $cfg = Invoke-ShellyRpc 'Switch.GetConfig' @{ id = 0 }
        if ($cfg.initial_state -ne 'on' -or -not $cfg.auto_on) { throw "Config da saida nao ficou certa: initial_state=$($cfg.initial_state) auto_on=$($cfg.auto_on)" }

        if (-not $Bancada) {
            # Wi-Fi ja conferido no passo 1.
            Write-Host "7/$T Colocando senha no Wi-Fi proprio do Shelly (o celular, se ainda estiver nele, desconecta)" -ForegroundColor Cyan
            try {
                Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ ap = @{ enable = $true; is_open = $false; pass = $secrets[$Loja].apPassword } } } | Out-Null
            } catch [ShellyTransportError] {
                Write-Host '    (conexao oscilou ao gravar, conferindo...)' -ForegroundColor DarkGray
                Start-Sleep -Seconds 3
            }
            $ap = (Invoke-ShellyRpc 'Wifi.GetConfig').ap
            if ($ap.is_open) { throw 'O Wi-Fi proprio do Shelly continua aberto (sem senha). Rode o Setup de novo.' }
        } else {
            Write-Host "7/$T Wi-Fi da loja: $WifiSsid, IP fixo $IpLoja" -ForegroundColor Cyan
            $sta = @{ ssid = $WifiSsid; pass = $wifiPass; enable = $true; ipv4mode = 'static'
                ip = $IpLoja; netmask = '255.255.255.0'; gw = "$Rede.1"; nameserver = "$Rede.1" }
            try {
                Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ sta = $sta } } | Out-Null
            } catch [ShellyTransportError] {
                # o Shelly reconecta ~1 s depois de gravar; a resposta pode se perder
                Write-Host '    (conexao oscilou ao gravar, conferindo...)' -ForegroundColor DarkGray
            }
            $wcfg = $null
            foreach ($tentativa in 1..10) {   # nao usar $t: PowerShell ignora maiuscula e sobrescreveria $T
                try { $wcfg = Invoke-ShellyRpc 'Wifi.GetConfig' -TimeoutSec 5; break }
                catch [ShellyTransportError] { Start-Sleep -Seconds 3 }
            }
            if (-not $wcfg) { throw 'Perdi a conexao com o Shelly e nao consegui conferir o Wi-Fi. Reconecte o PC no Wi-Fi Shelly1PMMiniG4-... e rode o Setup de novo.' }
            if ($wcfg.sta.ssid -ne $WifiSsid -or $wcfg.sta.ip -ne $IpLoja -or $wcfg.sta.ipv4mode -ne 'static' -or -not $wcfg.sta.enable) {
                throw "Wi-Fi da loja nao ficou gravado certo: ssid=$($wcfg.sta.ssid) ip=$($wcfg.sta.ip) modo=$($wcfg.sta.ipv4mode)"
            }

            Write-Host "8/$T Agendando reinicio do Shelly em 5 s" -ForegroundColor Cyan
            Invoke-ShellyRpc 'Shelly.Reboot' @{ delay_ms = 5000 } | Out-Null

            Write-Host "9/$T Colocando senha no Wi-Fi proprio do Shelly (a conexao deste PC com ele vai cair)" -ForegroundColor Cyan
            try {
                Invoke-ShellyRpc 'Wifi.SetConfig' @{ config = @{ ap = @{ enable = $true; is_open = $false; pass = $secrets[$Loja].apPassword } } } -TimeoutSec 5 | Out-Null
            } catch [ShellyTransportError] { }
        }

        Write-Host ''
        Write-Host "PRONTO. Etiqueta: Relogio $Loja | IP $IpLoja | MAC $($info.mac)" -ForegroundColor Green
        if ($Loja -eq 'Assembleia') {
            Write-Host "Assembleia: reserva DHCP no pfSense para MAC $($info.mac) -> $IpLoja ANTES de instalar." -ForegroundColor Yellow
        }
        if ($pedeReinicio.Count -and -not $Bancada) {
            Write-Host "ATENCAO: $($pedeReinicio -join ', ') so desligam de fato quando o Shelly reiniciar. Quando puder (o relogio pode piscar): -Action Restart." -ForegroundColor Yellow
        }
        if ($Bancada) {
            Write-Host 'Na loja: depois de instalado, rodar -Action Check a partir da rede da loja.'
            Write-Host "O cadastro (senhas) ficou em $SecretsPath. O clock-proxy le C:\DtClockProxy\.secrets\shelly-relogios.json no Servidor Skill: copie a entrada '$Loja' para la antes do set-shelly-devices.ps1." -ForegroundColor Yellow
        }
        else { Write-Host 'Proximo: set-shelly-devices.ps1 (avisa o clock-proxy que este Shelly existe).' }
    }

    'Restart' {
        # Reinicia o PROPRIO Shelly (nao a tomada): aplica Cloud/Bluetooth desligados. A saida
        # volta ligada (initial_state=on), mas o relogio pode piscar durante o reinicio.
        Assert-RegisteredDevice $secrets | Out-Null
        Invoke-ShellyRpc 'Shelly.Reboot' @{ delay_ms = 1000 } | Out-Null
        Write-Host 'Shelly reiniciando (~15 s). Confira depois com -Action Check.' -ForegroundColor Yellow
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
