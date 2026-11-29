# EADDRINUSE / processo fantasma do PM2

**Sintoma:** `pm2 list` mostra o processo com muitos restarts, uptime baixo, crash loop. Logs:
`EADDRINUSE: address already in use :::3847`.

**Causa raiz:** `pm2 restart` (em vez de delete+start) pode deixar um processo Node antigo
preso segurando a porta, que nunca morre — o novo processo nunca consegue bindar.

**Fix:** nunca `pm2 restart` direto. Usar `infra/safe-restart.sh` (mata processo residual por
nome, `pm2 delete` + `pm2 start ecosystem.config.js`, confirma `exec_mode: fork_mode` antes de
`pm2 save`).
