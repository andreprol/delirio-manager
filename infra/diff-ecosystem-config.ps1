# infra/diff-ecosystem-config.ps1
# Compara as CHAVES de env presentes no ecosystem.config.js das duas VMs do
# Delirio Manager (HA: vm-dt-manager + vm-dt-manager-2, atras do Load Balancer).
# Incidente 01/12/2026: as duas ficaram sem ADMIN_SECRET porque sao editadas
# manualmente, em separado, sem sync -- nada avisava se uma divergia da outra.
#
# So compara NOMES de chave, nunca valores -- nao imprime segredo nenhum.
#
# USO (do PC do Andre, com az cli logado):
#   .\infra\diff-ecosystem-config.ps1

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$KeysScript = Join-Path $ScriptDir 'get-ecosystem-env-keys.sh'

function Get-EnvKeys($vmName) {
  # Le o script de um arquivo (@caminho) em vez de passar inline -- o wrapper
  # az.cmd do Windows quebra com aspas duplas aninhadas num argumento de linha
  # de comando (erro visto: cmd.exe tentando rodar 'sed' localmente, bug achado
  # rodando isso), ler de arquivo evita o escaping todo.
  #
  # Nota (achado pelo code-reviewer): usa "invoke" (V1 sincrono), nao o padrao
  # V2 async (create+show+delete) que o projeto usa por padrao pra run-command.
  # Aceitavel aqui -- comando e leve (grep+sed, finito, sem streaming) e ja
  # validado ao vivo 2x sem travar; migrar pra V2 seria overhead pra esse uso.
  $result = az vm run-command invoke `
    --resource-group rg-dt-manager --name $vmName `
    --command-id RunShellScript `
    --scripts "@$KeysScript" `
    --query "value[0].message" -o tsv
  if ($LASTEXITCODE -ne 0) {
    throw "Falha ao consultar $vmName (az exit code $LASTEXITCODE)"
  }
  # -o tsv com saida multi-linha volta como ARRAY de linhas, nao uma string --
  # junta antes de qualquer split (bug achado rodando isso).
  $result = $result -join "`n"
  # a mensagem vem como "Enable succeeded: \n[stdout]\n<linhas>\n[stderr]\n..."
  # -split usa regex por padrao -- colchetes literais precisam vir escapados,
  # senao "[stdout]" vira uma classe de caracteres (bug achado rodando isso).
  $afterStdout = ($result -split [regex]::Escape('[stdout]'), 2)[1]
  if (-not $afterStdout) {
    throw "Nao consegui extrair stdout da resposta de $vmName"
  }
  $stdoutBlock = ($afterStdout -split [regex]::Escape('[stderr]'), 2)[0]
  $keys = $stdoutBlock -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } | Sort-Object
  return $keys
}

Write-Host "Lendo chaves de env em vm-dt-manager..."
$keys1 = Get-EnvKeys 'vm-dt-manager'
Write-Host "Lendo chaves de env em vm-dt-manager-2..."
$keys2 = Get-EnvKeys 'vm-dt-manager-2'

$onlyIn1 = $keys1 | Where-Object { $keys2 -notcontains $_ }
$onlyIn2 = $keys2 | Where-Object { $keys1 -notcontains $_ }

Write-Host ""
Write-Host "vm-dt-manager:   $($keys1.Count) chaves"
Write-Host "vm-dt-manager-2: $($keys2.Count) chaves"
Write-Host ""

if ($onlyIn1.Count -eq 0 -and $onlyIn2.Count -eq 0) {
  Write-Host "OK -- as duas VMs tem exatamente o mesmo conjunto de chaves de env." -ForegroundColor Green
  exit 0
}

Write-Host "DIVERGENCIA ENCONTRADA:" -ForegroundColor Red
if ($onlyIn1.Count -gt 0) {
  Write-Host "  So em vm-dt-manager (falta em vm-dt-manager-2): $($onlyIn1 -join ', ')" -ForegroundColor Yellow
}
if ($onlyIn2.Count -gt 0) {
  Write-Host "  So em vm-dt-manager-2 (falta em vm-dt-manager): $($onlyIn2 -join ', ')" -ForegroundColor Yellow
}
exit 1
