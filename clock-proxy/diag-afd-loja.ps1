<#
.SYNOPSIS
  Diagnostico SO LEITURA das leituras diarias de AFD de uma loja (padrao: Assembleia).

.DESCRIPTION
  Rodar no Servidor Skill. Nao muda nada. Nao imprime CPF/PIS: das marcacoes so mostra
  quantas existem por DATA.

  1) Historico do log diario (C:\DtClockProxy\afd-daily-logs): status da loja por dia,
     com dia da semana, comparado com quantas outras lojas deram certo no mesmo dia.
  2) Arquivos "invalidos" que ainda existem: tamanho e primeiros bytes (pra ver se e lixo
     ou um arquivo valido em outro formato/codificacao).
  3) Arquivos validos mais recentes da loja: cabecalho (empresa, periodo, data/hora de
     geracao pelo RELOGIO) e marcacoes por data -- mostra se o relogio entrega o dia pedido
     ou outro dia (relogio com data errada), e ajustes de relogio (registro tipo 4).

.EXAMPLE
  .\diag-afd-loja.ps1
  .\diag-afd-loja.ps1 -Loja Tijuca      # mesma coisa pra uma loja que funciona, pra comparar
#>
param(
  [string]$Loja     = 'Assembleia',
  [string]$Root     = 'C:\Linx\AFDs',
  [string]$LogDir   = 'C:\DtClockProxy\afd-daily-logs',
  [int]$MaxArquivos = 12
)
$ErrorActionPreference = 'Stop'
$dias = @{ Monday='seg'; Tuesday='ter'; Wednesday='qua'; Thursday='qui'; Friday='sex'; Saturday='sab'; Sunday='dom' }

# ---- 1) historico do log diario ---------------------------------------------------
Write-Host "`n== 1) Log diario: $Loja ==" -ForegroundColor Cyan
if (Test-Path -LiteralPath $LogDir) {
  foreach ($f in Get-ChildItem -LiteralPath $LogDir -Filter '*.json' | Sort-Object Name) {
    try { $log = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json } catch { Write-Host "  $($f.Name): ilegivel"; continue }
    $it = @($log.items | Where-Object { $_.store -eq $Loja }) | Select-Object -First 1
    $outrasOk = @($log.items | Where-Object { $_.store -ne $Loja -and $_.status -eq 'done' }).Count
    $outras   = @($log.items | Where-Object { $_.store -ne $Loja }).Count
    $d = [datetime]::ParseExact($log.date, 'yyyy-MM-dd', $null)
    $st = if ($it) { $it.status } else { '(sem item)' }
    $tam = if ($it -and $it.sizeBytes) { "$($it.sizeBytes) B" } else { '' }
    $color = switch ($st) { 'done' { 'Green' } 'empty' { 'Yellow' } 'failed' { 'Red' } default { 'Gray' } }
    Write-Host ("  {0} {1}  {2,-8} {3,-9} outras lojas ok: {4}/{5}" -f $log.date, $dias[$d.DayOfWeek.ToString()], $st, $tam, $outrasOk, $outras) -ForegroundColor $color
  }
} else { Write-Host "  $LogDir nao existe" -ForegroundColor Yellow }

# ---- helpers ------------------------------------------------------------------
function Show-Bytes([string]$path) {
  $b = [IO.File]::ReadAllBytes($path)
  $hex = ($b | Select-Object -First 24 | ForEach-Object { $_.ToString('X2') }) -join ' '
  $txt = -join ($b | Select-Object -First 60 | ForEach-Object { if ($_ -ge 32 -and $_ -lt 127) { [char]$_ } else { '.' } })
  Write-Host "    tamanho: $($b.Length) B"
  Write-Host "    hex:     $hex"
  Write-Host "    texto:   $txt"
}

function Show-Afd([string]$path) {
  $linhas = Get-Content -LiteralPath $path -Encoding Default
  $head = ($linhas | Select-Object -First 1)
  if ($head) {
    # cabecalho (tipo 1) so tem dados da empresa/REP -- sem dado de funcionario
    $limpo = ($head -replace '\s{2,}', ' | ')
    Write-Host "    cabecalho: $limpo"
  }
  $porData = @{}; $ajustes = @(); $tipos = @{}
  foreach ($l in $linhas) {
    if ($l.Length -lt 10) { continue }
    $tipo = $l.Substring(9, 1)
    $tipos[$tipo] = 1 + [int]$tipos[$tipo]
    if ($tipo -eq '3') {
      if ($l -match '^\d{9}3(\d{4}-\d{2}-\d{2})T') { $dt = $Matches[1] }                         # Portaria 671
      elseif ($l -match '^\d{9}3(\d{2})(\d{2})(\d{4})\d{4}') { $dt = "$($Matches[3])-$($Matches[2])-$($Matches[1])" } # Portaria 1510
      else { $dt = '?' }
      $porData[$dt] = 1 + [int]$porData[$dt]
    } elseif ($tipo -eq '4') {
      # ajuste de data/hora do relogio: antes -> depois (sem CPF)
      $ajustes += ([regex]::Matches($l.Substring(10), '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?|\d{12}') | Select-Object -First 2 | ForEach-Object { $_.Value }) -join '  ->  '
    }
  }
  Write-Host ("    registros por tipo: " + (($tipos.GetEnumerator() | Sort-Object Name | ForEach-Object { "tipo $($_.Name)=$($_.Value)" }) -join ', '))
  if ($porData.Count) {
    Write-Host ("    marcacoes por data: " + (($porData.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ', '))
  } else { Write-Host '    marcacoes por data: NENHUMA' -ForegroundColor Yellow }
  foreach ($a in $ajustes) { Write-Host "    AJUSTE DE RELOGIO: $a" -ForegroundColor Magenta }
}

# ---- 2) invalidos ainda guardados ----------------------------------------------
Write-Host "`n== 2) Arquivos invalidos guardados ==" -ForegroundColor Cyan
$todos = @()
foreach ($p in $Root, (Join-Path $Root 'Diario_2026'), (Join-Path $Root 'Processados'), (Join-Path $Root 'Inconsistentes'), (Join-Path $Root 'Bkp'), 'C:\DtClockProxy\afd-daily-staging') {
  if (Test-Path -LiteralPath $p) {
    $rec = $p -ne $Root
    $todos += @(Get-ChildItem -LiteralPath $p -File -Recurse:$rec -Filter "*$Loja*")
  }
}
$todos = $todos | Sort-Object FullName -Unique
$invalidos = @(); $validos = @()
foreach ($f in $todos) {
  $fs = [IO.File]::OpenRead($f.FullName); try { $b0 = $fs.ReadByte() } finally { $fs.Dispose() }
  if ($b0 -eq [byte][char]'0') { $validos += $f } else { $invalidos += $f }
}
if (-not $invalidos) { Write-Host '  nenhum' }
foreach ($f in $invalidos | Sort-Object LastWriteTime -Descending | Select-Object -First 5) {
  Write-Host "  $($f.FullName)" -ForegroundColor Yellow
  Show-Bytes $f.FullName
}

# ---- 3) validos mais recentes ---------------------------------------------------
Write-Host "`n== 3) Arquivos validos mais recentes ($MaxArquivos) ==" -ForegroundColor Cyan
foreach ($f in $validos | Sort-Object LastWriteTime -Descending | Select-Object -First $MaxArquivos) {
  Write-Host ("  {0}  (gravado {1:dd/MM/yyyy HH:mm}, {2} B)" -f $f.FullName, $f.LastWriteTime, $f.Length) -ForegroundColor Green
  Show-Afd $f.FullName
}
Write-Host "`nFim. Nada foi alterado." -ForegroundColor Cyan
