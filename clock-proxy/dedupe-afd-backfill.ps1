# Lista (e, com -Apply, apaga) arquivos AFD duplicados em Retroativo_2026.
# Duplicata = mesma loja + mesmo mes-pasta com mais de 1 arquivo Ponto_<Loja>_*.txt
# (acontece quando o backfill reprocessa um mes que ja tinha arquivo valido).
# Mantem sempre o mais recente (LastWriteTime), lista/apaga os mais antigos.
#
# Uso:
#   .\dedupe-afd-backfill.ps1            -> so lista o que seria apagado (dry-run)
#   .\dedupe-afd-backfill.ps1 -Apply      -> apaga de verdade

param(
  [string]$Root = "Z:\AFDs\Retroativo_2026",
  [switch]$Apply
)

if (-not (Test-Path $Root)) {
  Write-Host "Pasta nao encontrada: $Root" -ForegroundColor Red
  exit 1
}

$groups = Get-ChildItem $Root -Recurse -Filter "Ponto_*.txt" |
  ForEach-Object {
    if ($_.Name -match '^(Ponto_.+)_\d{2}-\d{2}-\d{4}_\d{2}-\d{2}-\d{2}\.txt$') {
      [PSCustomObject]@{ File = $_; Key = "$($_.Directory.Name)|$($Matches[1])" }
    }
  } |
  Group-Object Key |
  Where-Object { $_.Count -gt 1 }

if ($groups.Count -eq 0) {
  Write-Host "Nenhuma duplicata encontrada em $Root" -ForegroundColor Green
  exit 0
}

foreach ($g in $groups) {
  $sorted  = $g.Group.File | Sort-Object LastWriteTime -Descending
  $keep    = $sorted[0]
  $remove  = $sorted[1..($sorted.Count - 1)]
  Write-Host "`n$($g.Name) -- mantendo $($keep.Name) ($($keep.LastWriteTime))"
  foreach ($r in $remove) {
    if ($Apply) {
      Remove-Item $r.FullName -Confirm:$false
      Write-Host "  apagado: $($r.FullName)" -ForegroundColor Yellow
    } else {
      Write-Host "  apagaria: $($r.FullName) ($($r.LastWriteTime))"
    }
  }
}

if (-not $Apply) {
  Write-Host "`nDry-run. Rode com -Apply pra apagar de verdade." -ForegroundColor Cyan
}
