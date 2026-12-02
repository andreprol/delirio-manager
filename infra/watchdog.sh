#!/bin/bash
# infra/watchdog.sh — roda via cron (*/5 * * * *), reinicia o dt-manager se o
# health check falhar.
#
# Achado em 01/12/2026, investigando as VMs reais durante a migração pro
# Azure Key Vault: este script chamava 'pm2 restart dt-manager' DIRETO,
# violando a regra já conhecida do projeto (CLAUDE.md: "PM2 restart via
# safe-restart.sh — NUNCA pm2 restart direto") e, mais grave, bypassando
# inteiramente o bootstrap do Key Vault e o guardrail de ADMIN_SECRET --
# um restart automático via watchdog reintroduziria em silêncio a mesma
# classe do incidente original, mesmo com todas as outras proteções no
# lugar.
STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 http://localhost:3847/health)
if [ "$STATUS" != "200" ]; then
  echo "[$(date)] Watchdog: servidor nao respondeu (HTTP $STATUS) -- reiniciando via safe-restart.sh" >> /var/log/dt-manager-watchdog.log
  bash /opt/dt-manager/infra/safe-restart.sh >> /var/log/dt-manager-watchdog.log 2>&1
else
  echo "[$(date)] Watchdog: OK (HTTP $STATUS)" >> /var/log/dt-manager-watchdog.log
fi
