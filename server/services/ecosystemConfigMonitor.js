// server/services/ecosystemConfigMonitor.js
// Monitor de drift de segredos -- incidente de 01/12/2026: uma edição manual
// apagou ADMIN_SECRET do ecosystem.config.js (arquivo fora do git, só na VM),
// e o processo já rodando continuou com a env var antiga em MEMÓRIA por 2
// dias, mascarando o problema -- só estourou quando um restart seguinte
// releu o arquivo quebrado do disco.
//
// Fix definitivo: segredos saíram do ecosystem.config.js e vêm do Azure Key
// Vault (infra/load-secrets-from-keyvault.sh), fonte única lida pelas duas
// VMs do HA. Este monitor lê o Key Vault PERIODICAMENTE e compara com o que
// o processo atual tem em memória (process.env) -- cobre três cenários:
//   1. O secret sumiu/ficou vazio no Key Vault (mesma classe do incidente).
//   2. O secret foi ROTACIONADO no Key Vault mas o processo atual ainda
//      roda com o valor antigo em memória (precisa de restart pra pegar).
//   3. O secret está CERTO no Key Vault mas ausente da memória do processo
//      atual -- a mesma classe do incidente de 01/12, só que por outra via
//      (ecosystem.config.js editado sem passar pelo bootstrap, pm2 resurrect
//      com estado antigo, etc). Achado pelo code-reviewer: a 1ª versão deste
//      monitor classificava esse caso como "ok" silenciosamente, anulando o
//      propósito inteiro do monitor pra exatamente esse cenário.
'use strict';

const logger = require('./logger');
const { sendAlert } = require('./resendAlert');
const leaderElection = require('./leaderElection');
// Fica em server/ (não infra/) de propósito: dentro da VM, o deploy achata
// server/ pra /opt/dt-manager/ direto (cp -r dt-deploy/server/. /opt/dt-manager/),
// então services/ e este arquivo ficam sempre 1 nível abaixo um do outro --
// tanto no repo quanto em produção. Um path relativo contando níveis a partir
// de infra/ (irmã de server/ no repo, mas NÃO existente dentro de /opt/dt-manager/
// como pai comum) quebrava em produção -- incidente real, 02/12/2026: server.js
// inteiro falhava no boot (MODULE_NOT_FOUND), derrubando as duas VMs.
const REQUIRED_SECRETS = require('../required-secrets.json');

const POLL_INTERVAL_MS  = 30 * 60 * 1000; // 30 min -- drift é lento, não precisa da cadência do rhHealthMonitor
const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1h entre alertas do mesmo tipo

const KEYVAULT_NAME = process.env.DT_MANAGER_KEYVAULT || 'kv-dt-manager';
const KEYVAULT_URL  = `https://${KEYVAULT_NAME}.vault.azure.net`;

let _client = null;
// Import tardio -- evita custo de inicializar credencial Azure (DefaultAzureCredential
// tenta várias fontes em cadeia) em processos que nunca chamam checkOnce(), como
// testes de outros módulos que só dão require('./server.js') de passagem.
function getClient() {
  if (_client) return _client;
  const { SecretClient } = require('@azure/keyvault-secrets');
  const { DefaultAzureCredential } = require('@azure/identity');
  _client = new SecretClient(KEYVAULT_URL, new DefaultAzureCredential());
  return _client;
}

const state = { timer: null, stopped: true };

// Classifica um secret contra o Key Vault: 'error' (indisponibilidade, não é
// o mesmo problema que "ausente" -- só loga), 'missing' (ausente/vazio no KV),
// 'not-propagated' (KV correto, mas o processo atual não tem o valor em
// memória -- ver nota no topo do arquivo), 'drifted' (KV tem valor diferente
// do que o processo tem em memória) ou 'ok'. Extraído do loop principal pra
// manter a complexidade de checkOnce dentro do limite do lint.
async function classifySecret(client, s) {
  let kvValue;
  try {
    const secret = await client.getSecret(s.keyVaultName);
    kvValue = secret.value;
  } catch (e) {
    logger.error(`[ECOSYSTEM-DRIFT] Falha ao ler ${s.keyVaultName} do Key Vault: ${e.message}`);
    return 'error';
  }
  if (!kvValue) return 'missing';
  const memValue = process.env[s.envVar];
  if (!memValue) return 'not-propagated';
  if (memValue !== kvValue) return 'drifted';
  return 'ok';
}

async function alertMissing(missing) {
  for (const s of missing) {
    logger.error(`[ECOSYSTEM-DRIFT] ${s.envVar} ausente/vazio no Key Vault -- ${s.impact}`);
  }
  await sendAlert({
    source:      'Delirio Manager',
    stage:       'Key Vault com segredo crítico ausente',
    detail:      `${missing.map(s => s.envVar).join(', ')} ausente(s) no Key Vault ${KEYVAULT_NAME}. Impacto: ${missing.map(s => s.impact).join(' | ')}.`,
    cooldownKey: 'ecosystem-drift:missing:' + missing.map(s => s.envVar).sort().join(','),
    cooldownMs:  ALERT_COOLDOWN_MS,
  }).catch(e => logger.error('[ECOSYSTEM-DRIFT] Falha ao enviar alerta (missing)', { error: e.message }));
}

async function alertDrifted(drifted) {
  for (const s of drifted) {
    logger.error(`[ECOSYSTEM-DRIFT] ${s.envVar} foi rotacionado no Key Vault mas o processo atual ainda roda com o valor antigo -- rode safe-restart.sh.`);
  }
  await sendAlert({
    source:      'Delirio Manager',
    stage:       'Segredo rotacionado no Key Vault, processo não reiniciado',
    detail:      `${drifted.map(s => s.envVar).join(', ')} tem valor diferente entre o Key Vault ${KEYVAULT_NAME} e a memória do processo atual -- rode safe-restart.sh pra pegar o valor novo.`,
    cooldownKey: 'ecosystem-drift:rotated:' + drifted.map(s => s.envVar).sort().join(','),
    cooldownMs:  ALERT_COOLDOWN_MS,
  }).catch(e => logger.error('[ECOSYSTEM-DRIFT] Falha ao enviar alerta (rotated)', { error: e.message }));
}

async function alertNotPropagated(notPropagated) {
  for (const s of notPropagated) {
    logger.error(`[ECOSYSTEM-DRIFT] ${s.envVar} está correto no Key Vault mas AUSENTE da memória do processo atual -- ${s.impact}. Rode safe-restart.sh.`);
  }
  await sendAlert({
    source:      'Delirio Manager',
    stage:       'Segredo correto no Key Vault, ausente no processo em execução',
    detail:      `${notPropagated.map(s => s.envVar).join(', ')} está presente no Key Vault ${KEYVAULT_NAME} mas o processo dt-manager atual não tem esse valor em memória -- mesma classe do incidente de 01/12/2026, por outra via (ecosystem.config.js editado sem passar pelo bootstrap, pm2 resurrect com estado antigo no boot, etc). Impacto: ${notPropagated.map(s => s.impact).join(' | ')}. Rode safe-restart.sh.`,
    cooldownKey: 'ecosystem-drift:not-propagated:' + notPropagated.map(s => s.envVar).sort().join(','),
    cooldownMs:  ALERT_COOLDOWN_MS,
  }).catch(e => logger.error('[ECOSYSTEM-DRIFT] Falha ao enviar alerta (not-propagated)', { error: e.message }));
}

async function checkOnce() {
  if (!leaderElection.isLeader()) return;

  const client = getClient();
  const byStatus = { missing: [], drifted: [], 'not-propagated': [] };

  for (const s of REQUIRED_SECRETS) {
    const status = await classifySecret(client, s);
    if (byStatus[status]) byStatus[status].push(s);
  }

  if (byStatus.missing.length > 0) await alertMissing(byStatus.missing);
  if (byStatus.drifted.length > 0) await alertDrifted(byStatus.drifted);
  if (byStatus['not-propagated'].length > 0) await alertNotPropagated(byStatus['not-propagated']);
}

function scheduleNext() {
  if (state.stopped) return;
  state.timer = setTimeout(() => {
    checkOnce()
      .catch(e => logger.error(`[ECOSYSTEM-DRIFT] check erro: ${e.message}`))
      .finally(scheduleNext);
  }, POLL_INTERVAL_MS);
  state.timer.unref();
}

function start() {
  state.stopped = false;
  checkOnce().catch(e => logger.error(`[ECOSYSTEM-DRIFT] check inicial erro: ${e.message}`));
  scheduleNext();
}

function stop() {
  state.stopped = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

module.exports = { start, stop, checkOnce, REQUIRED_SECRETS, KEYVAULT_URL };
