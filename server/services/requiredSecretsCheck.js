'use strict';

// Checagem de boot GENÉRICA, a partir de required-secrets.json (fonte única
// de verdade dos segredos obrigatórios do Key Vault). Existia copiada à mão
// pra cada secret (CLOCK_PROXY_TOKEN, depois ADMIN_SECRET) — exatamente esse
// padrão de "preciso lembrar de copiar o check" foi o que deixou
// BLOB_STORAGE_ACCOUNT_KEY sem nenhuma checagem de boot até o incidente de
// 01/12/2026: o botão "Transferir arquivo" do Acesso Remoto só falhava
// quando alguém tentava usar, nunca na subida do servidor. Com isso aqui,
// adicionar um secret novo a required-secrets.json já cobre o boot sozinho.

const fs   = require('fs');
const path = require('path');
const { loadAdminSecret } = require('../middleware/adminAuth');

const REQUIRED_SECRETS_PATH = path.join(__dirname, '..', 'required-secrets.json');

// ADMIN_SECRET aceita fallback de config.json além de process.env (ver
// middleware/adminAuth.js) — não dá pra checar só process.env pra ele.
const PRESENCE_CHECKS = {
  ADMIN_SECRET: () => !!loadAdminSecret(),
};

// Preserva as chaves de cooldown/fonte já usadas em produção pros secrets que
// já tinham checagem ad hoc, pra não duplicar alerta com quem já manda o
// mesmo aviso por outro caminho (ex: rhHealthMonitor usa a mesma
// 'rh:token-missing' pro monitor periódico de CLOCK_PROXY_TOKEN).
const ALERT_OVERRIDES = {
  CLOCK_PROXY_TOKEN: { source: 'Módulo RH',          cooldownKey: 'rh:token-missing' },
  ADMIN_SECRET:      { source: 'Delirio Manager',     cooldownKey: 'admin:secret-missing' },
};

function loadRequiredSecrets() {
  try {
    return JSON.parse(fs.readFileSync(REQUIRED_SECRETS_PATH, 'utf8'));
  } catch (e) {
    return [];
  }
}

function isPresent(envVar) {
  const check = PRESENCE_CHECKS[envVar];
  return check ? check() : !!process.env[envVar];
}

function getMissingRequiredSecrets() {
  return loadRequiredSecrets().filter((entry) => !isPresent(entry.envVar));
}

// Loga erro + manda alerta (com cooldown, pra não floodar) pra cada secret
// obrigatório ausente. Chamado uma vez no boot do server.js, ANTES da
// eleição de líder — não é leader-gated de propósito: num restart
// simultâneo das 2 VMs do HA com a var ausente, as duas alertam (falso
// positivo duplicado é bem menos grave que o silêncio que isto existe pra
// evitar).
function checkRequiredSecretsAtBoot({ logger, sendAlert }) {
  for (const missing of getMissingRequiredSecrets()) {
    const override = ALERT_OVERRIDES[missing.envVar] || {};
    const source      = override.source      || 'Delirio Manager';
    const cooldownKey = override.cooldownKey || `secret:${missing.envVar.toLowerCase()}-missing`;

    logger.error(`${missing.envVar} ausente no ambiente — ${missing.impact}`);
    sendAlert({
      source,
      stage:  `Boot sem ${missing.envVar}`,
      detail: `Servidor subiu sem ${missing.envVar} no ambiente. Impacto: ${missing.impact}. Verifique o ecosystem.config.js da VM.`,
      cooldownKey,
    }).catch(e => logger.error(`[Boot] Falha ao enviar alerta de ${missing.envVar} ausente`, { error: e.message }));
  }
}

module.exports = { getMissingRequiredSecrets, checkRequiredSecretsAtBoot };
