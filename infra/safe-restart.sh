#!/bin/bash
# safe-restart.sh — restart seguro do dt-manager
# Evita ghost processes de 'pm2 restart' que causam EADDRINUSE loop
# USO: bash /opt/dt-manager/infra/safe-restart.sh

set -e

ECOSYSTEM_FILE="/opt/dt-manager/ecosystem.config.js"
ENV_FILE="/opt/dt-manager/.env.production"

# Guardrail de segredos (ADMIN_SECRET, CLOCK_PROXY_TOKEN, CLOCK_PROXY_URL,
# DATABASE_URL) -- incidente 01/12/2026: edição manual do ecosystem.config.js
# apagou ADMIN_SECRET, derrubando Acesso Remoto em silêncio por 2 dias. Fix
# definitivo: os segredos saíram do ecosystem.config.js (agora versionado no
# git, sem segredo nenhum dentro) e vêm do Azure Key Vault -- fonte única,
# lida pelas duas VMs do HA, elimina a possibilidade de divergência entre
# elas. Aborta ANTES de mexer em qualquer processo se o bootstrap falhar.
echo "[safe-restart] Carregando segredos do Key Vault..."
bash /opt/dt-manager/infra/load-secrets-from-keyvault.sh

if [ ! -s "$ENV_FILE" ]; then
  echo "[safe-restart] ABORTADO: $ENV_FILE ausente/vazio após o bootstrap -- não prossigo sem os segredos." >&2
  exit 1
fi
source "$ENV_FILE"

# Guardrail de config estrutural -- incidente 2026-09-10/23-10: exec_mode
# errado faz PM2 assumir cluster (SQLite single-writer + WebSocket com
# clients em memória quebram com múltiplos workers, EADDRINUSE crash loop).
# Isso continua no ecosystem.config.js (versionado, sem segredo) -- não
# precisa de Key Vault pra isso, é config fixa.
if [ -f "$ECOSYSTEM_FILE" ]; then
  if ! grep -qE "exec_mode:\s*['\"]fork['\"]" "$ECOSYSTEM_FILE"; then
    echo "[safe-restart] ABORTADO: exec_mode:'fork' ausente em $ECOSYSTEM_FILE." >&2
    exit 1
  fi
fi

echo "[safe-restart] Matando ghost 'pm2 restart dt-manager'..."
pkill -f 'pm2 restart dt-manager' 2>/dev/null || true

echo "[safe-restart] Matando server.js residual..."
pkill -f 'node /opt/dt-manager/server.js' 2>/dev/null || true

sleep 2

echo "[safe-restart] Removendo dt-manager do PM2..."
pm2 delete dt-manager 2>/dev/null || true

sleep 1

echo "[safe-restart] Iniciando via ecosystem.config.js..."
cd /opt/dt-manager
pm2 start ecosystem.config.js

sleep 2

echo "[safe-restart] Verificando exec_mode real..."
REAL_MODE=$(pm2 jlist | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const p=d.find(x=>x.name==='dt-manager'); console.log(p&&p.pm2_env&&p.pm2_env.exec_mode||'none')")
if [ "$REAL_MODE" != "fork_mode" ]; then
  echo "[safe-restart] ABORTADO: dt-manager subiu em '$REAL_MODE', esperado 'fork_mode'. Nao salvando este estado no pm2 save — investigar antes de tentar de novo." >&2
  exit 1
fi
echo "[safe-restart] exec_mode confirmado: fork_mode"

echo "[safe-restart] Verificando ADMIN_SECRET chegou no processo..."
REAL_HAS_SECRET=$(pm2 jlist | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const p=d.find(x=>x.name==='dt-manager'); console.log(!!(p&&p.pm2_env&&p.pm2_env.env&&p.pm2_env.env.ADMIN_SECRET))")
if [ "$REAL_HAS_SECRET" != "true" ]; then
  echo "[safe-restart] ABORTADO: dt-manager subiu sem ADMIN_SECRET no processo real, apesar do bootstrap ter funcionado -- investigar (ecosystem.config.js não está propagando process.env?)." >&2
  exit 1
fi
echo "[safe-restart] ADMIN_SECRET confirmado no processo."

pm2 save

sleep 4

echo "[safe-restart] Status final:"
pm2 list

echo "[safe-restart] Health check:"
curl -s http://localhost:3847/health || echo "health check falhou"
