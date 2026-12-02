#!/bin/bash
# infra/load-secrets-from-keyvault.sh
#
# Busca os segredos listados em infra/required-secrets.json no Azure Key Vault
# (via Managed Identity da própria VM -- nenhuma credencial armazenada em
# lugar nenhum) e escreve /opt/dt-manager/.env.production (permissão 600,
# nunca versionado), que o safe-restart.sh carrega (source) antes de subir
# o PM2.
#
# Elimina a classe de incidente de 01/12/2026 (ADMIN_SECRET sumiu do
# ecosystem.config.js numa edição manual, sem sync entre as duas VMs do HA):
# agora as duas VMs leem a MESMA fonte -- não existem mais duas cópias pra
# divergir.
#
# Cache local (.env.production.cache, com metadata de idade em
# .env.production.cache.meta) permite continuar operando por até
# MAX_CACHE_AGE_SECONDS se o Key Vault estiver temporariamente inacessível
# (incidente Azure) -- expira depois disso (não serve segredo revogado
# indefinidamente) e marca /opt/dt-manager/.keyvault-degraded, que
# ecosystemConfigMonitor.js lê e alerta por e-mail -- sem isso, uma
# indisponibilidade do Key Vault rodando via CI (sem humano olhando ao vivo)
# ficaria mascarada em silêncio (achado pelo code-reviewer).
#
# USO: bash /opt/dt-manager/infra/load-secrets-from-keyvault.sh
set -e
umask 077

KEYVAULT_NAME="${DT_MANAGER_KEYVAULT:-kv-dt-manager}"
SECRETS_JSON="/opt/dt-manager/infra/required-secrets.json"
ENV_FILE="/opt/dt-manager/.env.production"
CACHE_FILE="/opt/dt-manager/.env.production.cache"
CACHE_META="/opt/dt-manager/.env.production.cache.meta"
DEGRADED_MARKER="/opt/dt-manager/.keyvault-degraded"
MAX_CACHE_AGE_SECONDS=$((48 * 3600)) # 48h -- depois disso, prefere abortar a servir segredo potencialmente revogado

if [ ! -f "$SECRETS_JSON" ]; then
  echo "[load-secrets] ABORTADO: $SECRETS_JSON não encontrado." >&2
  exit 1
fi

TMP_ENV=$(mktemp)
TMP_LIST=$(mktemp)
trap 'rm -f "$TMP_ENV" "$TMP_LIST"' EXIT

node -e "require('$SECRETS_JSON').forEach(s => console.log(s.envVar + '|' + s.keyVaultName))" > "$TMP_LIST"

FETCH_OK=1
: > "$TMP_ENV"
while IFS='|' read -r ENV_VAR KV_NAME; do
  VALUE=$(az keyvault secret show --vault-name "$KEYVAULT_NAME" --name "$KV_NAME" --query value -o tsv 2>/dev/null) || { FETCH_OK=0; break; }
  if [ -z "$VALUE" ]; then
    echo "[load-secrets] $KV_NAME vazio no Key Vault $KEYVAULT_NAME." >&2
    FETCH_OK=0
    break
  fi
  # printf '%q' gera uma representação shell-quoted segura do valor (lida com
  # aspas simples/duplas, cifrão, backtick, etc.) -- sem isso, um segredo
  # contendo aspas simples (plausível em DATABASE_URL com senha gerada)
  # quebrava a citação e injetava shell arbitrário no 'source' do
  # safe-restart.sh (CRÍTICO achado pelo code-reviewer).
  printf 'export %s=%q\n' "$ENV_VAR" "$VALUE" >> "$TMP_ENV"
done < "$TMP_LIST"

if [ "$FETCH_OK" != "1" ] || [ ! -s "$TMP_ENV" ]; then
  echo "[load-secrets] Key Vault $KEYVAULT_NAME inacessível ou incompleto." >&2
  if [ -f "$CACHE_FILE" ] && [ -f "$CACHE_META" ]; then
    CACHE_TS=$(cat "$CACHE_META")
    NOW_TS=$(date +%s)
    AGE=$((NOW_TS - CACHE_TS))
    if [ "$AGE" -le "$MAX_CACHE_AGE_SECONDS" ]; then
      echo "[load-secrets] AVISO FORTE: usando cache local (idade: ${AGE}s, limite ${MAX_CACHE_AGE_SECONDS}s) -- investigar o Key Vault assim que possível." >&2
      cp "$CACHE_FILE" "$ENV_FILE"
      date +%s > "$DEGRADED_MARKER"
      exit 0
    fi
    echo "[load-secrets] Cache local expirado (idade: ${AGE}s > limite ${MAX_CACHE_AGE_SECONDS}s) -- não vou servir segredo potencialmente revogado." >&2
  fi
  echo "[load-secrets] ABORTADO: sem cache válido, sem Key Vault acessível -- nenhuma var carregada, restart não deve prosseguir." >&2
  exit 1
fi

mv "$TMP_ENV" "$ENV_FILE"
cp "$ENV_FILE" "$CACHE_FILE"
date +%s > "$CACHE_META"
rm -f "$DEGRADED_MARKER"
echo "[load-secrets] OK -- $(grep -c '^export' "$ENV_FILE") segredos carregados do Key Vault $KEYVAULT_NAME."
