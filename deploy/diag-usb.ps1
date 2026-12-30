<#
.SYNOPSIS
    Diagnostico (SO LEITURA) de portas USB que pararam de funcionar numa maquina
    da frota, pelo canal run_powershell do agent (SYSTEM, sem janela na tela).

.DESCRIPTION
    Roda 9 consultas remotas (limite do canal: 30s e 8000 caracteres cada):
      Base: servicos essenciais, USB por registro/pnputil (sem WMI), testes,
            origem de servicos desativados (msconfig) e datas de cada dispositivo USB
      1. Placa-mae, controladoras, hubs e o que esta conectado agora
      2. Historico: quando cada dispositivo USB foi visto e removido pela ultima vez
      3. Eventos de USB/PnP/energia e atualizacoes instaladas
      4. Politicas, antivirus, filtros de driver e energia que podem bloquear USB
    Nada e alterado na maquina. Saida em F:\Temp\diag-usb-<host>-<data>.txt

.PARAMETER Hostname
    Hostname exato (ex: PC-EXEMPLO). Comparacao exata de proposito: a frota tem
    PCs com nomes parecidos.

.PARAMETER Local
    Roda as mesmas consultas neste PC, sem usar a API (teste do script).

.PARAMETER Partes
    Regex com o nome das partes a rodar (padrao: todas).

.EXAMPLE
    .\diag-usb.ps1 -Hostname PC-EXEMPLO

.EXAMPLE
    .\diag-usb.ps1 -Hostname PC-EXEMPLO -Partes "BASE|SEM WMI"
#>
param(
    [string]$Hostname,
    [switch]$Local,
    [string]$Partes,
    [int]$Dias = 45,
    [string]$ServidorURL = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath
)
$ErrorActionPreference = 'Stop'

$estado = @'
$bb=Get-CimInstance Win32_BaseBoard;$bi=Get-CimInstance Win32_BIOS;$os=Get-CimInstance Win32_OperatingSystem;$cs=Get-CimInstance Win32_ComputerSystem
"PLACA $($bb.Manufacturer) $($bb.Product) | BIOS $($bi.SMBIOSBIOSVersion) $($bi.ReleaseDate.ToString('yyyy-MM-dd')) | $($cs.Manufacturer) $($cs.Model)"
"AGORA $((Get-Date).ToString('yyyy-MM-dd HH:mm')) | BOOT $($os.LastBootUpTime.ToString('yyyy-MM-dd HH:mm')) | WINDOWS INSTALADO $($os.InstallDate.ToString('yyyy-MM-dd')) | $($os.Caption) $($os.BuildNumber)"
"USUARIO NA TELA $($cs.UserName)"
$all=Get-PnpDevice
function Linha($d){$p=if("$($d.Problem)" -notin '','CM_PROB_NONE','0'){" PROBLEMA=$($d.Problem)"}else{''};"[$($d.Status)]$p $($d.Class) | $($d.FriendlyName) | $($d.InstanceId)"}
"--- CONTROLADORAS USB (inclui ausentes) ---"
$all|Where-Object{$_.InstanceId -like 'PCI\*' -and ($_.Class -eq 'USB' -or $_.FriendlyName -match 'USB|xHCI')}|ForEach-Object{"presente=$($_.Present) "+(Linha $_)}
"--- HUBS ---"
$all|Where-Object{$_.InstanceId -like 'USB\*' -and ($_.InstanceId -like 'USB\ROOT*' -or $_.FriendlyName -match 'hub')}|ForEach-Object{"presente=$($_.Present) "+(Linha $_)}
"--- USB CONECTADO AGORA (sem hubs) ---"
$all|Where-Object{$_.Present -and $_.InstanceId -match '^(USB|USBSTOR)\\' -and $_.InstanceId -notlike 'USB\ROOT*' -and $_.FriendlyName -notmatch 'hub'}|ForEach-Object{Linha $_}
"--- TECLADO E MOUSE PRESENTES ---"
$all|Where-Object{$_.Present -and $_.Class -in 'Keyboard','Mouse'}|ForEach-Object{Linha $_}
"--- QUALQUER DISPOSITIVO PRESENTE COM PROBLEMA ---"
$all|Where-Object{$_.Present -and $_.Status -ne 'OK'}|ForEach-Object{Linha $_}
'@

$historico = @'
$dev=@(Get-PnpDevice|Where-Object{$_.InstanceId -match '^(USB|USBSTOR)\\' -and $_.InstanceId -notlike 'USB\ROOT*' -and $_.InstanceId -notmatch '&MI_\d\d'})
"TOTAL $($dev.Count) dispositivos USB ja vistos | ordenado pela ultima chegada"
$k='DEVPKEY_Device_LastArrivalDate','DEVPKEY_Device_LastRemovalDate','DEVPKEY_Device_FirstInstallDate'
$t0=Get-Date;$r=foreach($d in $dev){if(((Get-Date)-$t0).TotalSeconds -gt 22){"PARCIAL: tempo esgotado";break}
 $h=@{};Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName $k|ForEach-Object{$h[$_.KeyName]=$_.Data}
 [pscustomobject]@{A=$h[$k[0]];R=$h[$k[1]];F=$h[$k[2]];P=$d.Present;N=$d.FriendlyName;C=$d.Class;I=$d.InstanceId}}
function Dt($x){if($x -is [datetime]){$x.ToString('yyyy-MM-dd HH:mm')}else{'-'}}
$r|Where-Object{$_ -is [string]}
$r|Where-Object{$_ -isnot [string]}|Sort-Object A -Descending|Select-Object -First 45|ForEach-Object{"chegou=$(Dt $_.A) saiu=$(Dt $_.R) 1a=$(Dt $_.F) agora=$($_.P) | $($_.C) | $($_.N) | $($_.I.Substring(0,[Math]::Min(40,$_.I.Length)))"}
'@

$eventos = @'
$s=(Get-Date).AddDays(-__DIAS__)
"--- ATUALIZACOES E DRIVERS INSTALADOS ---"
Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-WindowsUpdateClient';Id=19;StartTime=$s}|Select-Object -First 15|ForEach-Object{'{0:MM-dd HH:mm} {1}' -f $_.TimeCreated,"$($_.Properties[0].Value)"}
"--- BOOT, DESLIGAMENTO E ENERGIA ---"
$f=@(@{LogName='System';ProviderName='Microsoft-Windows-Kernel-Power';Id=41;StartTime=$s},@{LogName='System';ProviderName='EventLog';Id=6005,6008;StartTime=$s},@{LogName='System';ProviderName='User32';Id=1074;StartTime=$s})
$e=foreach($h in $f){Get-WinEvent -FilterHashtable $h};$e|Sort-Object TimeCreated -Descending|Select-Object -First 25|ForEach-Object{'{0:MM-dd HH:mm} {1} {2}' -f $_.TimeCreated,$_.Id,$_.ProviderName}
"--- ERROS DE USB E DRIVER NO LOG SYSTEM (agrupado) ---"
$u=Get-WinEvent -FilterHashtable @{LogName='System';Level=1,2,3;StartTime=$s}|Where-Object{$_.ProviderName -match 'USB|PnP|DriverFrameworks|WHEA|Kernel-Processor' -or $_.Message -match 'USB'}
$u|Group-Object {"$($_.ProviderName)/$($_.Id)"}|Sort-Object Count -Descending|Select-Object -First 12|ForEach-Object{$x=$_.Group|Sort-Object TimeCreated;$m=("$($x[-1].Message)" -replace '\s+',' ');"$($_.Count)x $($_.Name) de $($x[0].TimeCreated.ToString('MM-dd HH:mm')) a $($x[-1].TimeCreated.ToString('MM-dd HH:mm')): $($m.Substring(0,[Math]::Min(170,$m.Length)))"}
"--- PNP: DISPOSITIVO USB COM ERRO, REMOVIDO OU CONFIGURADO (ultimos 30) ---"
Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Kernel-PnP/Configuration';StartTime=$s}|Where-Object{$_.Message -match 'USB|VEN_.*CC_0C03'}|Select-Object -First 30|ForEach-Object{$m=("$($_.Message)" -replace '\s+',' ');'{0:MM-dd HH:mm} {1} {2}' -f $_.TimeCreated,$_.Id,$m.Substring(0,[Math]::Min(120,$m.Length))}
'@

$politicas = @'
"--- SERVICOS DE DRIVER USB (Start: 0 a 3 = ativo, 4 = DESATIVADO) ---"
foreach($n in 'USBXHCI','USBHUB3','usbhub','usbehci','usbccgp','USBSTOR','UASPStor','HidUsb','kbdhid','mouhid'){$v=(Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\$n").Start;"$n=$v"+$(if($v -eq 4){'  <== DESATIVADO'})}
"--- POLITICAS QUE BLOQUEIAM ---"
foreach($k in 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\RemovableStorageDevices','HKLM:\SOFTWARE\Policies\Microsoft\Windows\DeviceInstall\Restrictions','HKLM:\SYSTEM\CurrentControlSet\Control\StorageDevicePolicies'){if(Test-Path $k){"EXISTE $k";foreach($i in @(Get-Item $k)+@(Get-ChildItem $k -Recurse)){foreach($p in $i.Property){"  $($i.PSChildName)\$p = $($i.GetValue($p))"}}}else{"nao existe: $k"}}
"--- FILTROS DE DRIVER POR CLASSE ---"
$c=@{USB='{36fc9e60-c465-11cf-8056-444553540000}';HID='{745a17a0-74d3-11d0-b6fe-00a0c90f57da}';Teclado='{4d36e96b-e325-11ce-bfc1-08002be10318}';Mouse='{4d36e96f-e325-11ce-bfc1-08002be10318}';Disco='{4d36e967-e325-11ce-bfc1-08002be10318}'}
foreach($n in $c.Keys){$p=Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Class\$($c[$n])";"$n Upper=$($p.UpperFilters -join ',') Lower=$($p.LowerFilters -join ',')"}
"--- ANTIVIRUS E CONTROLE DE DISPOSITIVO ---"
Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct|ForEach-Object{"AV: $($_.displayName)"}
Get-Service|Where-Object{$_.DisplayName -match 'Kaspersky|Bitdefender|ESET|Sophos|Symantec|Endpoint|Device Control|DLP|USB'}|ForEach-Object{"$($_.Status) $($_.Name) ($($_.DisplayName))"}
"--- ENERGIA ---"
"InicializacaoRapida=$((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power').HiberbootEnabled)"
"SuspensaoSeletivaUSB (AC, DC): "+((@(powercfg /q SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226) -match '0x[0-9a-fA-F]{8}\s*$'|Select-Object -Last 2|ForEach-Object{$_ -replace '.*0x','0x'}) -join ', ')
"--- DRIVER DAS CONTROLADORAS ---"
Get-CimInstance Win32_PnPSignedDriver|Where-Object{$_.DeviceID -like 'PCI\*' -and $_.DeviceClass -eq 'USB'}|ForEach-Object{"$($_.DeviceName) | $($_.DriverProviderName) $($_.DriverVersion) $(if($_.DriverDate){$_.DriverDate.ToString('yyyy-MM-dd')}) $($_.InfName)"}
"--- PROGRAMAS INSTALADOS NOS ULTIMOS __DIAS__ DIAS ---"
$l=(Get-Date).AddDays(-__DIAS__).ToString('yyyyMMdd')
Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'|Where-Object{$_.InstallDate -ge $l -and $_.DisplayName}|Sort-Object InstallDate -Descending|Select-Object -First 20|ForEach-Object{"$($_.InstallDate) $($_.DisplayName) $($_.DisplayVersion)"}
'@

# Sem WMI de proposito: num caso real (29/12/2026) o WMI e o log de eventos nao
# respondiam e as outras partes vieram vazias, sem erro nenhum na saida.
$base = @'
$h=Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS'
"PLACA $($h.BaseBoardManufacturer) $($h.BaseBoardProduct) | BIOS $($h.BIOSVersion) $($h.BIOSReleaseDate)"
"AGORA $((Get-Date).ToString('yyyy-MM-dd HH:mm')) | BOOT $((Get-Date).AddSeconds(-[Diagnostics.Stopwatch]::GetTimestamp()/[Diagnostics.Stopwatch]::Frequency).ToString('yyyy-MM-dd HH:mm'))"
$sb=(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\SafeBoot\Option').OptionValue
"MODO DE SEGURANCA: $(if($sb){"SIM ($sb)"}else{'nao'})"
"--- SERVICOS ESSENCIAIS (Start: 2 automatico, 3 manual, 4 DESATIVADO) ---"
foreach($n in 'RpcSs','DcomLaunch','RpcEptMapper','PlugPlay','Power','EventLog','Winmgmt','DeviceInstall','DsmSvc','DeviceAssociationService','hidserv','Schedule','BrokerInfrastructure','SystemEventsBroker','ProfSvc','CryptSvc','BFE','wuauserv'){$v=Get-Service $n;$i=(Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\$n").Start;"$n = $(if($v){$v.Status}else{'NAO EXISTE'}) Start=$i"}
"--- ULTIMA GRAVACAO (mostra desde quando parou) ---"
foreach($a in 'C:\Windows\System32\winevt\Logs\System.evtx','C:\Windows\System32\winevt\Logs\Application.evtx','C:\Windows\System32\wbem\Repository\OBJECTS.DATA','C:\Windows\INF\setupapi.dev.log'){"$((Get-Item $a -Force).LastWriteTime.ToString('yyyy-MM-dd HH:mm')) $a"}
"--- AUTOMATICOS QUE ESTAO PARADOS ---"
(Get-Service|Where-Object{$_.StartType -eq 'Automatic' -and $_.Status -ne 'Running'}|ForEach-Object{$_.Name}) -join ', '
"--- DESATIVADOS ---"
(Get-Service|Where-Object{$_.StartType -eq 'Disabled'}|ForEach-Object{$_.Name}) -join ', '
'@

# Parte separada: se o WMI travar, o agent mata o processo em 30s e perde so ela.
$testes = @'
function Testa($n,$b){try{"$n OK: $(& $b)"}catch{"$n FALHOU: $($_.Exception.Message)"}}
Testa 'WMI' {(Get-CimInstance Win32_BIOS -OperationTimeoutSec 5 -ErrorAction Stop).SMBIOSBIOSVersion}
Testa 'LOG DE EVENTOS' {(Get-WinEvent -LogName System -MaxEvents 1 -ErrorAction Stop).TimeCreated}
Testa 'PNP' {@(Get-PnpDevice -PresentOnly -ErrorAction Stop).Count}
'@

$semWmi = @'
"--- DISPOSITIVOS ATIVOS POR DRIVER NESTE BOOT (0 = driver sem nenhum dispositivo) ---"
foreach($n in 'USBXHCI','usbehci','usbuhci','USBHUB3','usbhub','usbccgp','HidUsb','kbdhid','mouhid','USBSTOR','i8042prt'){$k=Get-Item "HKLM:\SYSTEM\CurrentControlSet\Services\$n\Enum";$q=if($k){[int]$k.GetValue('Count')}else{0};"$n = $q";for($i=0;$i -lt [Math]::Min($q,8);$i++){"   $($k.GetValue("$i"))"}}
"--- PNPUTIL: PRESENTES COM PROBLEMA ---"
$x=pnputil /enum-devices /problem 2>&1|Out-String;$x.Substring(0,[Math]::Min(2200,$x.Length))
"--- PNPUTIL: CLASSE USB CONECTADA ---"
$x=(pnputil /enum-devices /connected /class USB 2>&1|Where-Object{"$_".Trim()}|Select-Object -First 45) -join "`n";$x.Substring(0,[Math]::Min(2400,$x.Length))
"--- SETUPAPI: ULTIMAS INSTALACOES E FALHAS ---"
Get-Content C:\Windows\INF\setupapi.dev.log -Tail 4000|Where-Object{$_ -match '^>>>  (\[|Section start)|^!!!|^<<<  \[Exit status'}|Select-Object -Last 24|ForEach-Object{$_.Substring(0,[Math]::Min(130,$_.Length))}
'@

$origem = @'
"TOTAL desativado agora: $(@(Get-Service|Where-Object{$_.StartType -eq 'Disabled'}).Count)"
"--- ULTIMA EXECUCAO DE FERRAMENTAS (Prefetch) ---"
Get-ChildItem C:\Windows\Prefetch\*.pf|Where-Object{$_.Name -match '^(MSCONFIG|SC|SERVICES|MMC|DEVMGMT|REGEDIT|POWERSHELL|AUTORUNS|CCLEANER|WISE|IOBIT|TASKMGR)'}|Sort-Object LastWriteTime -Descending|Select-Object -First 12|ForEach-Object{"$($_.LastWriteTime.ToString('yyyy-MM-dd HH:mm')) $($_.Name)"}
"--- ANTIVIRUS DO WINDOWS ---"
foreach($n in 'WinDefend','wscsvc','mpssvc','AVP*','EPSecurityService','EPProtectedService'){Get-Service $n|ForEach-Object{"$($_.Name) = $($_.Status) $($_.StartType)"}}
"--- MSCONFIG: O QUE FOI DESATIVADO POR ELE (nome=Start original) ---"
$r='HKLM:\SOFTWARE\Microsoft\Shared Tools\MSConfig'
if(Test-Path $r){
 $st=Get-Item "$r\state";foreach($v in $st.Property){"state\$v = $($st.GetValue($v))"}
 $k=Get-Item "$r\services";$l=@(foreach($v in $k.Property){"$v=$($k.GetValue($v))"})
 foreach($c in Get-ChildItem "$r\services"){$n=$c.PSChildName;$q='';if($c.Property -contains 'YEAR'){$q=' {0}-{1:00}-{2:00} {3:00}:{4:00}' -f $c.GetValue('YEAR'),$c.GetValue('MONTH'),$c.GetValue('DAY'),$c.GetValue('HOUR'),$c.GetValue('MINUTE')};$l+="$n=$($c.GetValue($n))$q"}
 "TOTAL salvo pelo msconfig: $($l.Count)";$l -join ', '
}else{"chave do msconfig nao existe"}
'@

$histSemWmi = @'
$c='using System;using System.Runtime.InteropServices;public static class Cm{[StructLayout(LayoutKind.Sequential)]public struct K{public Guid g;public uint p;}[DllImport("cfgmgr32.dll",CharSet=CharSet.Unicode)]static extern int CM_Locate_DevNodeW(out uint d,string i,uint f);[DllImport("cfgmgr32.dll",CharSet=CharSet.Unicode)]static extern int CM_Get_DevNode_PropertyW(uint d,ref K k,out uint t,out long b,ref uint s,uint f);public static bool Here(string i){uint d;return CM_Locate_DevNodeW(out d,i,0)==0;}public static DateTime? Get(string i,uint p){uint d;if(CM_Locate_DevNodeW(out d,i,1)!=0)return null;K k;k.g=new Guid("83da6326-97a6-4088-9453-a1923f573b29");k.p=p;uint t;long b;uint s=8;if(CM_Get_DevNode_PropertyW(d,ref k,out t,out b,ref s,0)!=0)return null;return DateTime.FromFileTime(b);}}'
Add-Type -TypeDefinition $c -ErrorAction Stop
function Dt($x){if($x){$x.ToString('yyyy-MM-dd HH:mm')}else{'-'}}
$l=foreach($a in Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Enum\USB'){foreach($d in Get-ChildItem $a.PSPath){if($a.PSChildName -match 'ROOT_HUB|&MI_'){continue}
 $id="USB\$($a.PSChildName)\$($d.PSChildName)";$nome=$d.GetValue('FriendlyName');if(-not $nome){$nome=$d.GetValue('DeviceDesc')}
 [pscustomobject]@{A=[Cm]::Get($id,102);R=[Cm]::Get($id,103);P=[Cm]::Here($id);N=("$nome" -split ';')[-1];S=$d.GetValue('Service');I=$a.PSChildName}}}
"--- DISPOSITIVOS USB JA VISTOS: $(@($l).Count) (mais recentes primeiro) ---"
$l|Sort-Object A -Descending|Select-Object -First 40|ForEach-Object{"chegou=$(Dt $_.A) saiu=$(Dt $_.R) agora=$($_.P) | $($_.S) | $($_.N) | $($_.I)"}
"--- SETUPAPI: INSTALACOES DE DISPOSITIVO (sem copias de INF) ---"
$t='';Get-Content C:\Windows\INF\setupapi.dev.log -Tail 30000|ForEach-Object{if($_ -match '^>>>  \[(.+)\]$'){$t=$Matches[1]}elseif($_ -match '^>>>  Section start (\S+ \d\d:\d\d)'){$q=$Matches[1];if($t -match 'USB|HID|CC_0C03|VEN_8086' -and $t -notmatch 'SetupCopyOEMInf'){"$q $($t.Substring(0,[Math]::Min(105,$t.Length)))"}}}|Select-Object -Last 25
"--- LOG DE EVENTOS LIDO DIRETO DO ARQUIVO ---"
$ErrorActionPreference='Continue';$x=(wevtutil qe C:\Windows\System32\winevt\Logs\System.evtx /lf:true /rd:true /c:12 /f:text "/q:*[System[Provider[@Name='User32' or @Name='Microsoft-Windows-Kernel-Power' or @Name='Service Control Manager'] and (EventID=1074 or EventID=41 or EventID=7040)]]" 2>&1|Out-String) -replace '\r?\n\s*',' ';$x.Substring(0,[Math]::Min(2000,$x.Length))
'@

$parts = @(
    @{ name = 'BASE DO WINDOWS';            script = $base },
    @{ name = 'USB SEM WMI';                script = $semWmi },
    @{ name = 'TESTES';                     script = $testes },
    @{ name = 'ORIGEM DA DESATIVACAO';      script = $origem },
    @{ name = 'DATAS DO USB';               script = $histSemWmi },
    @{ name = 'ESTADO ATUAL';               script = $estado },
    @{ name = 'HISTORICO DOS DISPOSITIVOS'; script = $historico },
    @{ name = 'EVENTOS';                    script = $eventos.Replace('__DIAS__', "$Dias") },
    @{ name = 'POLITICAS E DRIVERS';        script = $politicas.Replace('__DIAS__', "$Dias") }
)

if ($Partes) { $parts = @($parts | Where-Object { $_.name -match $Partes }) }
if (-not $parts) { throw "Nenhuma parte casou com '$Partes'" }

# Texto puro de proposito: base64 + Invoke-Expression e barrado pelo Defender
# (Trojan:PowerShell/Powdow.RRA!MTB, "Acesso negado", visto em 29/12/2026).
# "exit 0" no fim: sem ele, um erro silenciado na ultima linha vira HTTP 500.
function ConvertTo-RemoteCommand([string]$Script) {
    "`$ErrorActionPreference='SilentlyContinue';`$ProgressPreference='SilentlyContinue';try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{}`n$Script`nexit 0"
}

if ($Local) {
    $Hostname = $env:COMPUTERNAME
} else {
    if (-not $Hostname) { throw "Informe -Hostname (ou use -Local para testar neste PC)" }
    if (-not $AdminSecretPath) { $AdminSecretPath = Join-Path $PSScriptRoot "..\.secrets\admin-secret.txt" }
    $adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
    # foreach em vez de pipeline: no PowerShell 5.1 o array JSON chega como 1 objeto so.
    $lista = Invoke-RestMethod -Uri "$ServidorURL/api/machines" -TimeoutSec 30
    $machine = $null
    foreach ($m in $lista) { if ($m.hostname -eq $Hostname) { $machine = $m; break } }
    if (-not $machine) { throw "Maquina $Hostname nao encontrada" }
    if ($machine.status -ne 'online') { throw "Maquina $Hostname esta $($machine.status) -- precisa estar online" }
}

$outFile = "F:\Temp\diag-usb-$Hostname-$(Get-Date -Format yyyyMMdd-HHmm).txt"
"Diagnostico USB -- $Hostname -- $(Get-Date)" | Set-Content $outFile -Encoding utf8
$falhas = 0
foreach ($p in $parts) {
    Write-Host "==> $($p.name)..." -ForegroundColor Cyan
    $cmd = ConvertTo-RemoteCommand $p.script
    $relogio = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($Local) {
            # O PowerShell 5.1 nao escapa aspas ao chamar um .exe; o agent (Go) escapa.
            $arg = if ($PSVersionTable.PSVersion.Major -lt 7) { $cmd -replace '(\\*)"', '$1$1\"' } else { $cmd }
            $text = (& powershell.exe -NonInteractive -NoProfile -Command $arg) -join "`n"
        } else {
            $text = (Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($machine.id)/run" -Method Post `
                -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" `
                -Body (@{ script = $cmd } | ConvertTo-Json) -TimeoutSec 60).output
        }
    } catch {
        $falhas++
        $text = "FALHOU: $($_.Exception.Message) $($_.ErrorDetails.Message)"
        Write-Host "    $text" -ForegroundColor Red
    }
    "`n===== $($p.name) ($([int]$relogio.Elapsed.TotalSeconds)s, $("$text".Length) caracteres) =====`n$text" | Add-Content $outFile -Encoding utf8
}
$cor = if ($falhas) { 'Yellow' } else { 'Green' }
Write-Host "Salvo em $outFile ($falhas de $($parts.Count) partes falharam)" -ForegroundColor $cor
