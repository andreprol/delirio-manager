#!/bin/bash
# release.sh — build e deploy de nova versao do Delirio Manager Dashboard
# Uso: bash scripts/release.sh
# Prerequisito: criar release-secret.txt com o valor de config.json.uploadSecret na VM

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DASHBOARD_DIR="$(dirname "$SCRIPT_DIR")"
SECRET_FILE="$DASHBOARD_DIR/release-secret.txt"

# Verifica segredo
if [ ! -f "$SECRET_FILE" ]; then
  echo "Arquivo release-secret.txt nao encontrado."
  echo "   Crie o arquivo com o valor de uploadSecret do config.json da VM."
  echo "   Exemplo: echo 'meu-segredo-aqui' > release-secret.txt"
  exit 1
fi

UPLOAD_SECRET=$(cat "$SECRET_FILE" | tr -d '[:space:]')
if [ -z "$UPLOAD_SECRET" ]; then
  echo "release-secret.txt esta vazio."
  exit 1
fi

# Le versao atual (cd antes do node para usar path relativo — node no Windows nao aceita path Unix)
cd "$DASHBOARD_DIR"
VERSION=$(node -e "console.log(require('./package.json').version)")
echo "Releasing Delirio Manager v$VERSION..."
echo ""

# 1. Build
echo "Gerando installer..."
npm run dist
echo "Build concluido"
echo ""

# 2. Verifica arquivos gerados
INSTALLER="$DASHBOARD_DIR/dist-electron/Delirio Manager Setup $VERSION.exe"
LATEST_YML="$DASHBOARD_DIR/dist-electron/latest.yml"

if [ ! -f "$LATEST_YML" ]; then
  echo "latest.yml nao encontrado em dist-electron/"
  exit 1
fi

if [ ! -f "$INSTALLER" ]; then
  echo "Installer nao encontrado: $INSTALLER"
  exit 1
fi

SERVER="https://dt-manager.brazilsouth.cloudapp.azure.com"

# 3. Upload do installer via endpoint protegido (ANTES do latest.yml de proposito:
#    se isso falhar, o feed ainda aponta pro installer anterior, que existe)
#
# PAR HA: a VM que recebe esta requisicao HTTP e decidida pelo load balancer
# (vm-dt-manager OU vm-dt-manager-2, uma so por request) -- /opt/dt-manager
# e disco LOCAL de cada VM, sem storage compartilhado entre elas. Achado real
# 03/12/2026: o CI do server (.github/workflows/ci-server.yml) ja fazia
# matrix deploy nas 2 VMs, mas este script so sincronizava 1 -- a outra
# ficava com latest.yml antigo ou ausente (404), travando o auto-update de
# quem conectasse nela. Passo 4 abaixo agora sincroniza as 2 EXPLICITAMENTE
# via Blob+SAS (mesmo padrao ja usado por deploy/push-agent-to-machines.ps1),
# nao depende de qual VM esta chamada HTTP calhou de acertar.
echo "Enviando installer..."
RESPONSE=$(curl -s -X POST \
  "$SERVER/api/update/upload-dashboard" \
  -F "file=@$INSTALLER" \
  -H "X-Upload-Secret: $UPLOAD_SECRET")

if echo "$RESPONSE" | grep -q '"ok":true'; then
  echo "Installer enviado com sucesso"
else
  echo "Falha no upload do installer: $RESPONSE"
  exit 1
fi
echo ""

# 4. Sincroniza installer + latest.yml nas 2 VMs do par HA via Blob+SAS --
#    garante as 2 iguais independente de qual VM o passo 3 (HTTP via LB)
#    acertou. Blob/SAS sao so transporte temporario, apagados no fim.
echo "Sincronizando installer + latest.yml nas 2 VMs (HA)..."
STORAGE_ACCOUNT="dtmanagerdr"
BLOB_CONTAINER="deploy"
INSTALLER_BLOB="dashboard-setup-$VERSION.exe"
YML_BLOB="dashboard-latest-$VERSION.yml"
INSTALLER_NAME="$(basename "$INSTALLER")"

export AZURE_STORAGE_ACCOUNT="$STORAGE_ACCOUNT"
export AZURE_STORAGE_KEY=$(az storage account keys list --account-name "$STORAGE_ACCOUNT" --resource-group rg-dt-manager --query "[0].value" -o tsv)

az storage blob upload --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" \
  --name "$INSTALLER_BLOB" --file "$INSTALLER" --overwrite true -o none
az storage blob upload --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" \
  --name "$YML_BLOB" --file "$LATEST_YML" --overwrite true -o none

SAS_EXPIRY=$(date -u -d "+1 hour" '+%Y-%m-%dT%H:%MZ' 2>/dev/null || date -u -v+1H '+%Y-%m-%dT%H:%MZ')
INSTALLER_SAS=$(az storage blob generate-sas --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" \
  --name "$INSTALLER_BLOB" --permissions r --expiry "$SAS_EXPIRY" --https-only -o tsv)
YML_SAS=$(az storage blob generate-sas --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" \
  --name "$YML_BLOB" --permissions r --expiry "$SAS_EXPIRY" --https-only -o tsv)
INSTALLER_URL="https://${STORAGE_ACCOUNT}.blob.core.windows.net/${BLOB_CONTAINER}/${INSTALLER_BLOB}?${INSTALLER_SAS}"
YML_URL="https://${STORAGE_ACCOUNT}.blob.core.windows.net/${BLOB_CONTAINER}/${YML_BLOB}?${YML_SAS}"

SYNC_SCRIPT="mkdir -p /opt/dt-manager/public/dashboard-updates && curl -sf '${INSTALLER_URL}' -o '/opt/dt-manager/public/dashboard-updates/${INSTALLER_NAME}' && curl -sf '${YML_URL}' -o /opt/dt-manager/public/dashboard-updates/latest.yml && echo OK_SYNC"

for VM in vm-dt-manager vm-dt-manager-2; do
  echo "  -> $VM"
  az vm run-command invoke \
    --resource-group rg-dt-manager \
    --name "$VM" \
    --command-id RunShellScript \
    --scripts "$SYNC_SCRIPT" \
    --query "value[0].message" -o tsv | grep -q OK_SYNC || { echo "Falha ao sincronizar $VM"; exit 1; }
done

az storage blob delete --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" --name "$INSTALLER_BLOB" -o none
az storage blob delete --account-name "$STORAGE_ACCOUNT" --container-name "$BLOB_CONTAINER" --name "$YML_BLOB" -o none
echo "As 2 VMs sincronizadas"

echo ""
echo "Release v$VERSION concluido!"
echo "   Os dashboards instalados atualizarao silenciosamente na proxima abertura."
