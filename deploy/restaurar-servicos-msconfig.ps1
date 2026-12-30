<#
.SYNOPSIS
    Religa os servicos do Windows que o msconfig desativou numa maquina da frota,
    pelo canal run_powershell do agent (SYSTEM, sem janela na tela).

.DESCRIPTION
    O msconfig guarda o tipo de inicializacao original de cada servico em
    HKLM\SOFTWARE\Microsoft\Shared Tools\MSConfig\services. Este script devolve
    esse valor, e so ele:
      - mexe apenas em servico que esta DESATIVADO agora (Start=4) e que o
        msconfig salvou como automatico (2) ou manual (3);
      - nao cria servico, nao inicia servico e nao apaga nada do msconfig;
      - anota o que mudou em HKLM\SOFTWARE\DelirioManager\RestauraServicos, na
        propria maquina, para o -Acao Desfazer. Servico de rede nao volta a
        ser desativado: cortaria o unico acesso que temos a maquina.
    So vale depois de REINICIAR (nao Desligar: a Inicializacao Rapida mantem os
    servicos como estavam). O script nao reinicia a maquina.
    Saida em F:\Temp\restaura-servicos-<host>-<data>.txt

.PARAMETER Hostname
    Hostname exato (ex: PC-EXEMPLO).

.PARAMETER Acao
    Ver (padrao, so leitura), Aplicar ou Desfazer.

.PARAMETER RaizTeste
    Chave HKCU: com uma copia falsa do Registro. Roda neste PC, sem usar a API.

.PARAMETER PrazoMin
    Minutos em que a ordem de Aplicar/Desfazer vale. O servidor nao cancela uma
    ordem que ficou sem resposta: sem prazo, ela rodaria dias depois.

.EXAMPLE
    .\restaurar-servicos-msconfig.ps1 -Hostname PC-EXEMPLO

.EXAMPLE
    .\restaurar-servicos-msconfig.ps1 -Hostname PC-EXEMPLO -Acao Aplicar
#>
param(
    [string]$Hostname,
    [ValidateSet('Ver', 'Aplicar', 'Desfazer')]
    [string]$Acao = 'Ver',
    [string]$RaizTeste,
    [int]$PrazoMin = 10,
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath
)
$ErrorActionPreference = 'Stop'

# Resumo antes das listas: a saida do canal e cortada em 8000 caracteres.
$comum = @'
$ms='__MS__';$sv='__SV__';$bk='__BK__'
function Ler($p,$n){$k=Get-Item -LiteralPath $p -ErrorAction SilentlyContinue;if($k){$k.GetValue($n)}}
function Gravar($n,$v){Set-ItemProperty -LiteralPath "$sv\$n" -Name Start -Value ([int]$v) -Type DWord;if((Ler "$sv\$n" 'Start') -ne $v){throw 'o valor nao ficou gravado'}}
function Plano{if(Test-Path -LiteralPath "$ms\services"){foreach($c in Get-ChildItem -LiteralPath "$ms\services"){
 $n=$c.PSChildName;$o=$c.GetValue($n);$a=Ler "$sv\$n" 'Start'
 $s=if($null -eq $a){'sumiu'}elseif($a -ne 4){'ligado'}elseif($o -in 2,3){'religar'}else{'ignorado'}
 [pscustomobject]@{N=$n;O=$o;S=$s}}}}
function Quais($l,$s){$l|Where-Object{$_.S -eq $s}}
"AGORA $((Get-Date).ToString('yyyy-MM-dd HH:mm')) | BOOT $((Get-Date).AddSeconds(-[Diagnostics.Stopwatch]::GetTimestamp()/[Diagnostics.Stopwatch]::Frequency).ToString('yyyy-MM-dd HH:mm'))"
'@

$ver = @'
$l=@(Plano)
"MSCONFIG state\services = $(Ler "$ms\state" 'services') | SALVOS: $($l.Count)"
"FALTA RELIGAR: $(@(Quais $l 'religar').Count) | JA LIGADOS: $(@(Quais $l 'ligado').Count) | NAO EXISTEM MAIS: $(@(Quais $l 'sumiu').Count) | IGNORADOS: $(@(Quais $l 'ignorado').Count)"
"--- SERVICOS PRINCIPAIS (Start: 2 automatico, 3 manual, 4 DESATIVADO) ---"
foreach($n in 'DeviceInstall','DsmSvc','DeviceAssociationService','hidserv','Power','EventLog','Winmgmt','Audiosrv','Spooler','LanmanWorkstation','WlanSvc','ManagedAntivirus','Advanced Monitoring Agent','WinDefend','AnyDesk','TeamViewer'){
 $g=Get-Service -Name $n -ErrorAction SilentlyContinue;"$n = $(if($g){$g.Status}else{'NAO EXISTE'}) Start=$(Ler "$sv\$n" 'Start')"}
"--- AUTOMATICOS SALVOS PELO MSCONFIG QUE ESTAO PARADOS (normal antes de reiniciar) ---"
(Quais $l 'ligado'|Where-Object{$_.O -eq 2}|ForEach-Object{$g=Get-Service -Name $_.N -ErrorAction SilentlyContinue;if($g -and $g.Status -ne 'Running'){$_.N}}) -join ', '
"--- FALTA RELIGAR (nome=valor original) ---"
(Quais $l 'religar'|ForEach-Object{"$($_.N)=$($_.O)"}) -join ', '
"--- NAO EXISTEM MAIS ---"
(Quais $l 'sumiu'|ForEach-Object{$_.N}) -join ', '
"--- IGNORADOS (original nao era automatico nem manual) ---"
(Quais $l 'ignorado'|ForEach-Object{"$($_.N)=$($_.O)"}) -join ', '
'@

# A anotacao vem antes da mudanca: se o agent matar o processo em 30s, o que ja
# mudou continua podendo ser desfeito, e rodar de novo so completa o que faltou.
$aplicar = @'
$l=@(Plano);$r=@(Quais $l 'religar');$feitos=@();$erros=@()
if(-not(Test-Path -LiteralPath $bk)){New-Item -Path $bk -Force|Out-Null}
foreach($x in $r){try{
 New-ItemProperty -LiteralPath $bk -Name $x.N -Value ([int]$x.O) -PropertyType DWord -Force|Out-Null
 Gravar $x.N $x.O;$feitos+="$($x.N)=$($x.O)"}catch{$erros+="$($x.N): $($_.Exception.Message)"
 if((Ler "$sv\$($x.N)" 'Start') -eq 4){Remove-ItemProperty -LiteralPath $bk -Name $x.N -ErrorAction SilentlyContinue}}}
"SALVOS PELO MSCONFIG: $($l.Count)"
"RELIGADOS: $($feitos.Count) de $($r.Count) | FALHARAM: $($erros.Count)"
"FALTA RELIGAR: $(@(Quais @(Plano) 'religar').Count)"
if($erros){"--- FALHAS ---";$erros|Select-Object -First 15}
"--- RELIGADOS (nome=valor gravado) ---"
$feitos -join ', '
'@

$desfazer = @'
$rede='WlanSvc','AicWifiService','Dhcp','NlaSvc','DelirioAgent'
$feitos=@();$erros=@();$outros=@();$k=Get-Item -LiteralPath $bk -ErrorAction SilentlyContinue
$itens=@(if($k){foreach($n in $k.GetValueNames()){[pscustomobject]@{N=$n;V=$k.GetValue($n)}}})
foreach($x in $itens){try{$a=Ler "$sv\$($x.N)" 'Start'
 if($x.N -in $rede -or ($a -ne 4 -and $a -ne $x.V)){$outros+=$x.N;continue}
 if($a -ne 4){Gravar $x.N 4;$feitos+=$x.N}
 Remove-ItemProperty -LiteralPath $bk -Name $x.N}catch{$erros+="$($x.N): $($_.Exception.Message)"}}
"DESATIVADOS DE NOVO: $($feitos.Count) de $($itens.Count) | FALHARAM: $($erros.Count)"
"NAO MEXI (rede, ou mudou depois): $($outros.Count) $($outros -join ', ')"
if($erros){"--- FALHAS ---";$erros|Select-Object -First 15}
'@

$raizes = if ($RaizTeste) {
    if ($RaizTeste -notlike 'HKCU:\*') { throw "-RaizTeste tem que comecar com HKCU:\" }
    @{ MS = "$RaizTeste\MSConfig"; SV = "$RaizTeste\Services"; BK = "$RaizTeste\Backup" }
} else {
    @{ MS = 'HKLM:\SOFTWARE\Microsoft\Shared Tools\MSConfig'
       SV = 'HKLM:\SYSTEM\CurrentControlSet\Services'
       BK = 'HKLM:\SOFTWARE\DelirioManager\RestauraServicos' }
}
$corpo = $comum + "`n" + @{ Ver = $ver; Aplicar = $aplicar; Desfazer = $desfazer }[$Acao]
foreach ($r in $raizes.Keys) { $corpo = $corpo.Replace("__${r}__", $raizes[$r]) }

if ($Acao -ne 'Ver') {
    $limite = [DateTime]::UtcNow.AddMinutes($PrazoMin).Ticks
    $corpo = "if([DateTime]::UtcNow.Ticks -gt $limite){`"EXPIRADO: a ordem chegou fora do prazo, nada foi alterado (relogio da maquina em UTC: `$([DateTime]::UtcNow.ToString('yyyy-MM-dd HH:mm')))`";exit 0}`n$corpo"
}

# Texto puro de proposito: base64 + Invoke-Expression e barrado pelo Defender.
# Sempre "exit 0": com outro codigo o agent joga fora a saida e so devolve
# "exit status 1". Quem decide se deu certo e a leitura do texto, mais abaixo.
$cmd = "`$ErrorActionPreference='Stop';`$ProgressPreference='SilentlyContinue';try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{}`n" +
    "try{`n$corpo`n}catch{`"ERRO: `$(`$_.Exception.Message)`"}`nexit 0"

if ($RaizTeste) {
    $Hostname = "TESTE-$env:COMPUTERNAME"
    # O PowerShell 5.1 nao escapa aspas ao chamar um .exe; o agent (Go) escapa.
    $arg = if ($PSVersionTable.PSVersion.Major -lt 7) { $cmd -replace '(\\*)"', '$1$1\"' } else { $cmd }
    $text = (& powershell.exe -NonInteractive -NoProfile -Command $arg) -join "`n"
} else {
    if (-not $Hostname) { throw "Informe -Hostname" }
    if (-not $AdminSecretPath) { $AdminSecretPath = Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt" }
    $adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
    # foreach em vez de pipeline: no PowerShell 5.1 o array JSON chega como 1 objeto so.
    $lista = Invoke-RestMethod -Uri "$ServidorURL/api/machines" -TimeoutSec 30
    $machine = $null
    foreach ($m in $lista) { if ($m.hostname -eq $Hostname) { $machine = $m; break } }
    if (-not $machine) { throw "Maquina $Hostname nao encontrada" }
    if ($machine.status -ne 'online') { throw "Maquina $Hostname esta $($machine.status) -- precisa estar online" }

    Write-Host "==> $Acao em $Hostname..." -ForegroundColor Cyan
    try {
        $text = (Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($machine.id)/run" -Method Post `
            -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" `
            -Body (@{ script = $cmd } | ConvertTo-Json) -TimeoutSec 60).output
    } catch {
        $text = "FALHOU: $($_.Exception.Message) $($_.ErrorDetails.Message)"
    }
}

# So e sucesso com a prova escrita na saida: resposta vazia, cortada ou expirada
# nao pode virar "deu certo, reinicie".
$situacao = 'falha'
if ("$text" -notmatch '(?m)^(ERRO|EXPIRADO|FALHOU):') {
    if ($Acao -ne 'Ver' -and "$text" -match '(?m)^(RELIGADOS|DESATIVADOS DE NOVO): \d+ de \d+ \| FALHARAM: [1-9]') {
        $situacao = 'parcial'
    } elseif ($Acao -eq 'Ver') {
        if ("$text" -match '(?m)^FALTA RELIGAR: \d') { $situacao = 'ok' }
    } elseif ($Acao -eq 'Aplicar') {
        if ("$text" -match '(?m)^RELIGADOS: (\d+) de \1 \| FALHARAM: 0\s*$') {
            $n = [int]$Matches[1]
            if ("$text" -match '(?m)^FALTA RELIGAR: 0\s*$') { $situacao = if ($n) { 'ok' } else { 'nada' } }
        }
    } elseif ("$text" -match '(?m)^DESATIVADOS DE NOVO: (\d+) de \d+ \| FALHARAM: 0\s*$') {
        $situacao = if ([int]$Matches[1]) { 'ok' } else { 'nada' }
    }
}

$outFile = "F:\Temp\restaura-servicos-$Hostname-$(Get-Date -Format yyyyMMdd-HHmmss)-$Acao.txt"
"Restaurar servicos ($Acao) -- $Hostname -- $(Get-Date)`n$text" | Set-Content $outFile -Encoding utf8
"$text" -split "`n" | Select-Object -First 24 | ForEach-Object { $_.Substring(0, [Math]::Min(220, $_.Length)) } | Write-Host

if ($Acao -ne 'Ver' -and -not $RaizTeste) {
    $resumo = ("$text" -split "`n" | Where-Object { $_ -match 'FALHARAM|^FALHOU|^ERRO|^EXPIRADO' } | Select-Object -First 1)
    Add-Content -Path (Join-Path $PSScriptRoot "..\.claude\decision.log") -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm')] MEDIUM | restaurar-servicos-msconfig.ps1 -Acao $Acao -> $Hostname : $situacao, $resumo | razao: servicos desativados pelo msconfig"
}

$cor = if ($situacao -eq 'ok') { 'Green' } else { 'Yellow' }
Write-Host "`nRESULTADO: $situacao | salvo em $outFile" -ForegroundColor $cor
if ($situacao -eq 'falha') {
    Write-Host "NAO reinicie ainda. Rode com -Acao Ver para saber como a maquina ficou." -ForegroundColor Yellow
    if ($Acao -ne 'Ver' -and "$text" -match '^FALHOU:') { Write-Host "Se foi falta de resposta, a ordem ainda pode rodar nos proximos $PrazoMin minutos: espere antes de repetir." -ForegroundColor Yellow }
} elseif ($situacao -eq 'parcial') {
    Write-Host "Os servicos em FALHAS ficaram como estavam antes; repetir nao deve resolver. Os outros mudaram e valem depois de REINICIAR $Hostname (Reiniciar, nao Desligar)." -ForegroundColor Yellow
} elseif ($situacao -eq 'nada') {
    Write-Host "Nada mudou nesta execucao. So reinicie se ainda faltava reiniciar de uma execucao anterior." -ForegroundColor Yellow
} elseif ($Acao -ne 'Ver') {
    Write-Host "Agora REINICIE $Hostname (Reiniciar, nao Desligar). So depois disso a mudanca vale." -ForegroundColor Yellow
}
