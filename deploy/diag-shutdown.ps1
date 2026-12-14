<#
.SYNOPSIS
    Diagnostico (SO LEITURA) de desligamento/reinicio inesperado de uma maquina
    da frota, via Event Log da propria maquina (canal run_powershell do agent).

.DESCRIPTION
    Roda 3 consultas remotas (limite do canal: 30s e 8000 caracteres cada):
      1. Linha do tempo de boots/desligamentos dos dias -60 a -30
      2. Idem, dias -30 a hoje
      3. Contexto: BIOS, energia, dumps de BSOD, erros de hardware (WHEA),
         disco, throttling termico, tarefas agendadas que desligam
    Nada e alterado na maquina. Saida em F:\Temp\diag-shutdown-<host>-<data>.txt

    Legenda da linha do tempo (horario local da maquina):
      6005 boot | 6006 desligamento limpo | 6008 desligamento INESPERADO anterior
      41   Kernel-Power: reiniciou sem desligar direito
           bc=BugcheckCode (0 = sem tela azul = perda de energia/travamento
           duro/botao), pwrbtn<>0 = botao de energia, sleep=1 = caiu dormindo
      1074 desligamento/reinicio pedido por processo/usuario (quem e porque)
      109  kernel iniciou desligamento (reason)
      1001 BugCheck = tela azul (BSOD), com codigo
      42/107 entrou/saiu de suspensao | WHEA-* erro de hardware

.PARAMETER Hostname
    Hostname da maquina (ex: KIONE-ESC).
#>
param(
    [Parameter(Mandatory)] [string]$Hostname,
    [string]$ServidorURL     = "https://dt-manager.brazilsouth.cloudapp.azure.com",
    [string]$AdminSecretPath = "$PSScriptRoot\..\.secrets\admin-secret.txt"
)
$ErrorActionPreference = 'Stop'

# Mesmo parse do agent/release-auto.ps1: arquivo tem cabecalho "adminSecret" + linha de tracos antes do valor.
$adminSecret = (Get-Content $AdminSecretPath | Where-Object { $_ -and $_ -notmatch '^-+$' -and $_ -ne 'adminSecret' } | Select-Object -First 1).Trim()
$machine = (Invoke-RestMethod -Uri "$ServidorURL/api/machines" -TimeoutSec 30) |
    Where-Object { $_.hostname -eq $Hostname } | Select-Object -First 1
if (-not $machine) { throw "Maquina $Hostname nao encontrada" }
if ($machine.status -ne 'online') { throw "Maquina $Hostname esta $($machine.status) -- precisa estar online" }

$timeline = @'
$a=(Get-Date).AddDays(-__FROM__);$b=(Get-Date).AddDays(-__TO__)
$f=@(
 @{LogName='System';ProviderName='Microsoft-Windows-Kernel-Power';Id=41,42,107,109;StartTime=$a;EndTime=$b},
 @{LogName='System';ProviderName='EventLog';Id=6005,6006,6008;StartTime=$a;EndTime=$b},
 @{LogName='System';ProviderName='User32';Id=1074;StartTime=$a;EndTime=$b},
 @{LogName='System';ProviderName='Microsoft-Windows-WER-SystemErrorReporting';Id=1001;StartTime=$a;EndTime=$b},
 @{LogName='System';ProviderName='Microsoft-Windows-WHEA-Logger';StartTime=$a;EndTime=$b})
$ev=foreach($h in $f){try{Get-WinEvent -FilterHashtable $h -ErrorAction Stop}catch{}}
"JANELA {0:yyyy-MM-dd} a {1:yyyy-MM-dd}: {2} eventos" -f $a,$b,@($ev).Count
$ev|Sort-Object TimeCreated|ForEach-Object{
 $x=[xml]$_.ToXml();$d=@{};foreach($n in $x.Event.EventData.Data){if($n.Name){$d[$n.Name]=$n.'#text'}}
 $p=$_.Properties
 $t=switch($_.Id){
  41{"bc=$($d.BugcheckCode) pwrbtn=$($d.PowerButtonTimestamp) long=$($d.LongPowerButtonPressDetected) sleep=$($d.SleepInProgress)"}
  6008{"anterior=$($p[1].Value) $($p[0].Value)"}
  1074{"proc=$(($d.param1 -split '\\')[-1]) tipo=$($d.param5) motivo=$($d.param3) user=$($d.param7) coment=$($d.param6)"}
  109{"reason=$($d.ShutdownReason)"}
  1001{"bugcheck=$($p[0].Value)"}
  default{if($_.ProviderName -like '*WHEA*'){"WHEA $($_.ProviderName)"}else{''}}}
 '{0:MM-dd HH:mm} {1} {2}' -f $_.TimeCreated,$_.Id,$t}
'@

$context = @'
$s=(Get-Date).AddDays(-60)
$bios=Get-CimInstance Win32_BIOS;$os=Get-CimInstance Win32_OperatingSystem;$cs=Get-CimInstance Win32_ComputerSystem
"BIOS $($bios.SMBIOSBIOSVersion) $($bios.ReleaseDate) | $($cs.Manufacturer) $($cs.Model) | RAM $([math]::Round($cs.TotalPhysicalMemory/1GB))GB"
"Ultimo boot: $($os.LastBootUpTime) | Instalado: $($os.InstallDate)"
$pw=Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -ErrorAction SilentlyContinue
$cc=Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl' -ErrorAction SilentlyContinue
"FastStartup=$($pw.HiberbootEnabled) | CrashDump=$($cc.CrashDumpEnabled) AutoReboot=$($cc.AutoReboot)"
"Plano: "+((powercfg /getactivescheme) -join ' ')
foreach($k in 'STANDBYIDLE','HIBERNATEIDLE'){$h=@((powercfg /q SCHEME_CURRENT SUB_SLEEP $k) -match '0x[0-9a-fA-F]{8}\s*$'|Select-Object -Last 2|ForEach-Object{[Convert]::ToInt32(($_ -replace '.*0x',''),16)});"$k (s) AC=$($h[0]) DC=$($h[1]) (0=nunca)"}
"Minidumps: "+((Get-ChildItem C:\Windows\Minidump -ErrorAction SilentlyContinue|ForEach-Object{$_.LastWriteTime.ToString('yyyy-MM-dd HH:mm')}) -join ', ')
"MEMORY.DMP: "+(Get-Item C:\Windows\MEMORY.DMP -ErrorAction SilentlyContinue).LastWriteTime
"--- System erros/criticos 60d (top 15 provider/id) ---"
Get-WinEvent -FilterHashtable @{LogName='System';Level=1,2;StartTime=$s} -ErrorAction SilentlyContinue|Group-Object {"$($_.ProviderName)/$($_.Id)"}|Sort-Object Count -Descending|Select-Object -First 15|ForEach-Object{"$($_.Count)x $($_.Name)"}
"--- Hardware 60d ---"
foreach($q in @(@('Microsoft-Windows-Kernel-Processor-Power',37,'throttling termico/firmware'),@('disk',(7,51,153),'erro disco'),@('Microsoft-Windows-Ntfs',(55,98,137),'NTFS'),@('Microsoft-Windows-WHEA-Logger',(1,17,18,19,47),'WHEA'),@('Microsoft-Windows-Kernel-Power',(41),'Kernel-Power 41'))){
 $n=@(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName=$q[0];Id=$q[1];StartTime=$s} -ErrorAction SilentlyContinue).Count;"$($q[2]): $n"}
"--- Apps que travaram 60d (Application 1000/1002, top 8) ---"
Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='Application Error','Application Hang';Id=1000,1002;StartTime=$s} -ErrorAction SilentlyContinue|Group-Object {"$($_.Id) $($_.Properties[0].Value)"}|Sort-Object Count -Descending|Select-Object -First 8|ForEach-Object{"$($_.Count)x $($_.Name)"}
"--- Tarefas agendadas que desligam/reiniciam ---"
Get-ScheduledTask -ErrorAction SilentlyContinue|Where-Object{($_.Actions.Execute+' '+$_.Actions.Arguments) -match 'shutdown|Restart-Computer|Stop-Computer'}|ForEach-Object{"$($_.TaskPath)$($_.TaskName) [$($_.State)] $($_.Actions.Execute) $($_.Actions.Arguments)"}
"--- Nobreak/bateria ---"
Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue|ForEach-Object{"$($_.Name) status=$($_.BatteryStatus) carga=$($_.EstimatedChargeRemaining)"}
'@

$parts = @(
    @{ name = "LINHA DO TEMPO -60 a -30 dias"; script = $timeline.Replace('__FROM__','60').Replace('__TO__','30') },
    @{ name = "LINHA DO TEMPO -30 dias a hoje"; script = $timeline.Replace('__FROM__','30').Replace('__TO__','0') },
    @{ name = "CONTEXTO HARDWARE/ENERGIA";      script = $context }
)

$outFile = "F:\Temp\diag-shutdown-$Hostname-$(Get-Date -Format yyyyMMdd-HHmm).txt"
"Diagnostico de desligamento -- $Hostname ($($machine.id)) -- $(Get-Date)" | Set-Content $outFile -Encoding utf8
foreach ($p in $parts) {
    Write-Host "==> $($p.name)..." -ForegroundColor Cyan
    $body = @{ script = $p.script } | ConvertTo-Json
    try {
        $resp = Invoke-RestMethod -Uri "$ServidorURL/api/machines/$($machine.id)/run" -Method Post `
            -Headers @{ "X-Admin-Secret" = $adminSecret } -ContentType "application/json" `
            -Body $body -TimeoutSec 60
        $text = $resp.output
    } catch {
        $text = "FALHOU: $($_.Exception.Message) $($_.ErrorDetails.Message)"
    }
    "`n===== $($p.name) =====`n$text" | Add-Content $outFile -Encoding utf8
}
Write-Host "Salvo em $outFile" -ForegroundColor Green
