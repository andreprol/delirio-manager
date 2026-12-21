<#
.SYNOPSIS
  Migra as leituras diarias antigas de C:\Linx\AFDs\Diario_2026\<dia>\ pra raiz de
  C:\Linx\AFDs (onde o Linx importa), so as que ainda nao existem la.

.DESCRIPTION
  Rodar NO Servidor Skill (PowerShell como Administrador). Pedido do Andre, 21/12/2026:
  a leitura diaria (dt-clock-proxy, 02:00) passou a cair direto na raiz de AFDs.

  Sem parametro = SO SIMULA (nao mexe em nada) e mostra:
    - o que o .env do dt-clock-proxy diz sobre AFD_DAILY_DIR (se apontar pra
      Diario_2026, a leitura nova continua caindo la -- precisa corrigir);
    - cada arquivo da Diario_2026 e o que aconteceria com ele:
        MOVER       -> nome ainda nao existe em AFDs, Processados, Inconsistentes nem Bkp
        JA EXISTE   -> mesmo nome ja esta em uma dessas pastas (ja foi copiado/processado): fica
        INVALIDO    -> blob que o relogio devolve em dia sem evento (nao comeca com "0"): fica

  -Apply        move de verdade os "MOVER" e grava um CSV com cada movimento.
  -Rollback     devolve pra Diario_2026 tudo que um CSV de -Apply moveu.
  -DeleteSource apaga a pasta Diario_2026 inteira, SO se nao sobrou nenhum "MOVER" nela.
                Nao tem volta -- rodar so depois de conferir o -Apply.

.EXAMPLE
  .\migrate-afd-diario.ps1                       # simula
  .\migrate-afd-diario.ps1 -Apply                # move
  .\migrate-afd-diario.ps1 -Rollback -LogFile .\migracao-afd-diario-20261221-153000.csv
  .\migrate-afd-diario.ps1 -DeleteSource         # apaga Diario_2026 (depois de conferir)
#>
param(
  [string]$Root     = 'C:\Linx\AFDs',
  [string]$Source   = '',
  [string]$EnvFile  = 'C:\DtClockProxy\.env',
  [string]$LogDir   = 'C:\DtClockProxy',
  [string]$LogFile  = '',
  [switch]$Apply,
  [switch]$Rollback,
  [switch]$DeleteSource
)

$ErrorActionPreference = 'Stop'
if (-not $Source) { $Source = Join-Path $Root 'Diario_2026' }

$modes = @($Apply, $Rollback, $DeleteSource) | Where-Object { $_ }
if ($modes.Count -gt 1) { Write-Host 'Use so um de -Apply, -Rollback, -DeleteSource por vez.' -ForegroundColor Red; exit 1 }

# ---- Rollback -----------------------------------------------------------------
if ($Rollback) {
  if (-not $LogFile -or -not (Test-Path -LiteralPath $LogFile)) {
    Write-Host 'Informe -LogFile com o CSV gerado pelo -Apply.' -ForegroundColor Red; exit 1
  }
  $ok = 0; $skip = 0
  foreach ($row in Import-Csv -LiteralPath $LogFile) {
    if (-not (Test-Path -LiteralPath $row.Destino)) { Write-Host "SEM ARQUIVO  $($row.Destino) (ja foi importado/movido pelo Linx?)" -ForegroundColor Yellow; $skip++; continue }
    if (Test-Path -LiteralPath $row.Origem)       { Write-Host "JA EXISTE    $($row.Origem)" -ForegroundColor Yellow; $skip++; continue }
    New-Item -ItemType Directory -Force (Split-Path $row.Origem) | Out-Null
    Move-Item -LiteralPath $row.Destino -Destination $row.Origem
    $ok++
  }
  Write-Host "Rollback: $ok devolvido(s), $skip pulado(s)." -ForegroundColor Cyan
  exit 0
}

if (-not (Test-Path -LiteralPath $Root))   { Write-Host "Pasta $Root nao existe." -ForegroundColor Red; exit 1 }
if (-not (Test-Path -LiteralPath $Source)) { Write-Host "Pasta $Source nao existe (ja foi apagada?). Nada a fazer." -ForegroundColor Yellow; exit 0 }

# Trava de seguranca: -Source tem que ser uma pasta Diario_AAAA DENTRO de -Root.
# Sem isso, um -Source errado (ex: o proprio C:\Linx\AFDs) faria tudo parecer
# "JA EXISTE" e o -DeleteSource apagaria a arvore inteira.
$rootFull   = (Resolve-Path -LiteralPath $Root).ProviderPath.TrimEnd('\')
$sourceFull = (Resolve-Path -LiteralPath $Source).ProviderPath.TrimEnd('\')
if ((Split-Path $sourceFull -Leaf) -notmatch '^Diario_\d{4}$' -or (Split-Path $sourceFull -Parent) -ne $rootFull) {
  Write-Host "Recusado: -Source ($sourceFull) precisa ser uma pasta Diario_AAAA logo abaixo de -Root ($rootFull)." -ForegroundColor Red
  exit 1
}

# ---- .env do dt-clock-proxy ---------------------------------------------------
Write-Host "`n== Configuracao ($EnvFile) ==" -ForegroundColor Cyan
$envStillOld = $false
if (Test-Path -LiteralPath $EnvFile) {
  $envLines = @(Get-Content -LiteralPath $EnvFile | Where-Object { $_ -match '^\s*AFD_(DAILY_DIR|DAILY_STAGING_DIR|BACKFILL_DIR)\s*=' })
  $envLines | ForEach-Object { Write-Host "  $_" }
  if (@($envLines | Where-Object { $_ -match '^\s*AFD_DAILY_DIR\s*=' }).Count -gt 0) {
    if (@($envLines | Where-Object { $_ -match '^\s*AFD_DAILY_DIR\s*=.*Diario_' }).Count -gt 0) {
      $envStillOld = $true
      Write-Host '  ATENCAO: AFD_DAILY_DIR ainda aponta pra Diario_2026 -- a leitura nova continua caindo la.' -ForegroundColor Red
      Write-Host "  Corrija pra AFD_DAILY_DIR=$Root (ou apague a linha) e reinicie o dt-clock-proxy." -ForegroundColor Red
      Write-Host '  -Apply e -DeleteSource ficam bloqueados ate corrigir.' -ForegroundColor Red
    }
  } else {
    Write-Host "  Sem AFD_DAILY_DIR no .env -> usa o padrao do codigo novo ($Root). OK." -ForegroundColor Green
  }
} else {
  Write-Host '  .env nao encontrado (confira o caminho com -EnvFile).' -ForegroundColor Yellow
}

# ---- O que ja existe (raiz + Processados/Inconsistentes/Bkp) -----------------
# Por NOME e por CONTEUDO (SHA256): pega tambem copia que o RH fez com outro nome
# ou que o Linx renomeou ao processar (achado do code-reviewer, 21/12/2026).
$existing = @{}   # nome -> caminho (hashtable do PowerShell: chave case-insensitive)
$hashes   = @{}   # sha256 -> caminho
$known = @(Get-ChildItem -LiteralPath $Root -File)
foreach ($sub in 'Processados', 'Inconsistentes', 'Bkp') {
  $p = Join-Path $Root $sub
  if (Test-Path -LiteralPath $p) { $known += @(Get-ChildItem -LiteralPath $p -File -Recurse) }
}
foreach ($k in $known) {
  if (-not $existing.ContainsKey($k.Name)) { $existing[$k.Name] = $k.FullName }
  $h = (Get-FileHash -LiteralPath $k.FullName -Algorithm SHA256).Hash
  if (-not $hashes.ContainsKey($h)) { $hashes[$h] = $k.FullName }
}

function Test-ValidAfd([string]$path) {
  # Mesma regra do looksLikeValidAfd (utils.js): AFD valido comeca com "0".
  $fs = [System.IO.File]::OpenRead($path)
  try { $b = $fs.ReadByte() } finally { $fs.Dispose() }
  return ($b -eq [byte][char]'0')
}

# ---- Plano --------------------------------------------------------------------
$plan = foreach ($f in Get-ChildItem -LiteralPath $Source -File -Recurse | Sort-Object FullName) {
  $dia = Split-Path (Split-Path $f.FullName) -Leaf
  $h   = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
  if ($existing.ContainsKey($f.Name)) {
    [pscustomobject]@{ Acao = 'JA EXISTE'; Dia = $dia; Arquivo = $f; Onde = $existing[$f.Name] }
  } elseif ($hashes.ContainsKey($h)) {
    [pscustomobject]@{ Acao = 'JA EXISTE'; Dia = $dia; Arquivo = $f; Onde = "$($hashes[$h]) (mesmo conteudo)" }
  } elseif (-not (Test-ValidAfd $f.FullName)) {
    [pscustomobject]@{ Acao = 'INVALIDO';  Dia = $dia; Arquivo = $f; Onde = '' }
  } else {
    $existing[$f.Name] = Join-Path $Root $f.Name   # evita 2 arquivos iguais na mesma rodada
    $hashes[$h]        = Join-Path $Root $f.Name
    [pscustomobject]@{ Acao = 'MOVER';     Dia = $dia; Arquivo = $f; Onde = Join-Path $Root $f.Name }
  }
}
$plan = @($plan)

Write-Host "`n== Arquivos em $Source ==" -ForegroundColor Cyan
foreach ($p in $plan) {
  $color = @{ 'MOVER' = 'Green'; 'JA EXISTE' = 'DarkGray'; 'INVALIDO' = 'Yellow' }[$p.Acao]
  $extra = if ($p.Acao -eq 'JA EXISTE') { "  (ja em $($p.Onde))" } else { '' }
  Write-Host ("  {0,-10} {1,-11} {2}{3}" -f $p.Acao, $p.Dia, $p.Arquivo.Name, $extra) -ForegroundColor $color
}
$toMove = @($plan | Where-Object Acao -eq 'MOVER')
Write-Host ("`nResumo: {0} pra mover, {1} ja existem, {2} invalidos, {3} no total." -f `
  $toMove.Count, @($plan | Where-Object Acao -eq 'JA EXISTE').Count, @($plan | Where-Object Acao -eq 'INVALIDO').Count, $plan.Count) -ForegroundColor Cyan

if (($Apply -or $DeleteSource) -and $envStillOld) {
  Write-Host 'Recusado: o .env ainda aponta AFD_DAILY_DIR pra Diario_. Corrija e reinicie o dt-clock-proxy antes.' -ForegroundColor Red
  exit 1
}

# ---- DeleteSource -------------------------------------------------------------
if ($DeleteSource) {
  if ($toMove.Count -gt 0) {
    Write-Host "NAO apaguei: ainda tem $($toMove.Count) arquivo(s) pra mover. Rode -Apply antes." -ForegroundColor Red; exit 1
  }
  Remove-Item -LiteralPath $Source -Recurse -Force
  Write-Host "Pasta $Source apagada." -ForegroundColor Green
  exit 0
}

if (-not $Apply) {
  Write-Host 'SIMULACAO -- nada foi movido. Confira a lista e rode de novo com -Apply.' -ForegroundColor Yellow
  exit 0
}

# ---- Apply --------------------------------------------------------------------
if ($toMove.Count -eq 0) { Write-Host 'Nada pra mover.' -ForegroundColor Green; exit 0 }
New-Item -ItemType Directory -Force $LogDir | Out-Null
$log = Join-Path $LogDir ("migracao-afd-diario-{0}.csv" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$moved = 0
foreach ($p in $toMove) {
  if (Test-Path -LiteralPath $p.Onde) { Write-Host "  PULADO (apareceu no destino): $($p.Arquivo.Name)" -ForegroundColor Yellow; continue }
  Move-Item -LiteralPath $p.Arquivo.FullName -Destination $p.Onde
  [pscustomobject]@{ Origem = $p.Arquivo.FullName; Destino = $p.Onde; DataHora = (Get-Date -Format s) } |
    Export-Csv -LiteralPath $log -Append -NoTypeInformation -Encoding UTF8
  $moved++
}
Write-Host "Movido(s): $moved. Registro (pra -Rollback): $log" -ForegroundColor Green
Write-Host 'Depois de conferir, apagar a Diario_2026 com: .\migrate-afd-diario.ps1 -DeleteSource' -ForegroundColor Cyan
