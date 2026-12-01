// server/services/ecosystemConfigMonitor.js
// Monitor de drift do ecosystem.config.js — incidente de 01/12/2026: uma edição
// manual apagou ADMIN_SECRET do arquivo em disco, mas o processo dt-manager já
// rodando continuou com a env var antiga em MEMÓRIA por 2 dias, mascarando o
// problema — só estourou (401 em Acesso Remoto pras ~130 máquinas) quando um
// restart seguinte releu o arquivo quebrado do disco.
//
// A checagem de boot (server.js) e o guardrail do safe-restart.sh só pegam o
// momento do restart. Este monitor lê o ARQUIVO periodicamente, em paralelo ao
// processo vivo, pra avisar ANTES do próximo restart expor o drift.
'use strict';

const fs     = require('fs');
const path   = require('path');
const logger = require('./logger');
const { sendAlert } = require('./resendAlert');
const leaderElection = require('./leaderElection');

const POLL_INTERVAL_MS  = 30 * 60 * 1000; // 30 min -- drift é lento, não precisa da cadência do rhHealthMonitor
const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1h entre alertas da mesma var ausente

const ECOSYSTEM_PATH = path.join(__dirname, '..', '..', 'ecosystem.config.js');

// Mesmas vars críticas que o safe-restart.sh já guarda -- lista única teria que
// viver em bash e Node ao mesmo tempo; duplicar a MENÇÃO aqui é aceitável, mas
// se a lista do safe-restart.sh mudar, atualizar aqui também.
// Cada pattern exige valor NÃO VAZIO entre aspas e exclui linha comentada (//) --
// "NOME:''" ou "// NOME: 'x'" batiam no pattern antigo (\s*['"] sem exigir
// conteúdo) e passavam como "presente", o mesmo buraco que este monitor existe
// pra pegar (achado pelo code-reviewer, 01/12/2026).
function presentPattern(varName) {
  return new RegExp(`^(?!\\s*//).*${varName}:\\s*['"][^'"]+['"]`, 'm');
}

const REQUIRED_VARS = [
  { name: 'ADMIN_SECRET',      pattern: presentPattern('ADMIN_SECRET'), impact: 'Acesso Remoto e endpoints admin (X-Admin-Secret) vão virar 401 em todas as máquinas' },
  { name: 'CLOCK_PROXY_TOKEN', pattern: presentPattern('CLOCK_PROXY_TOKEN'), impact: 'Módulo RH (relógios Henry Hexa) vai falhar em todas as rotas' },
  { name: 'CLOCK_PROXY_URL',   pattern: presentPattern('CLOCK_PROXY_URL'), impact: 'Módulo RH (relógios Henry Hexa) vai falhar em todas as rotas' },
];

const state = { timer: null, stopped: true };

function checkOnce() {
  if (!leaderElection.isLeader()) return;

  let content;
  try {
    content = fs.readFileSync(ECOSYSTEM_PATH, 'utf8');
  } catch (e) {
    // arquivo pode não existir em dev local -- não é o escopo deste monitor
    logger.error(`[ECOSYSTEM-DRIFT] Não consegui ler ${ECOSYSTEM_PATH}: ${e.message}`);
    return;
  }

  const missing = REQUIRED_VARS.filter(v => !v.pattern.test(content));
  if (missing.length === 0) return;

  for (const v of missing) {
    logger.error(`[ECOSYSTEM-DRIFT] ${v.name} ausente em ecosystem.config.js (arquivo em disco) -- processo atual pode ainda estar rodando com a env antiga em memória; próximo restart vai quebrar.`);
  }

  sendAlert({
    source:      'Delirio Manager',
    stage:       'ecosystem.config.js com variável crítica ausente',
    detail:      `${missing.map(v => v.name).join(', ')} ausente(s) no arquivo em disco (${ECOSYSTEM_PATH}). O processo atual pode continuar funcionando com a env antiga em memória -- isso só vai quebrar no próximo restart/deploy, em silêncio. Impacto: ${missing.map(v => v.impact).join(' | ')}.`,
    cooldownKey: 'ecosystem-drift:' + missing.map(v => v.name).sort().join(','),
    cooldownMs:  ALERT_COOLDOWN_MS,
  }).catch(e => logger.error('[ECOSYSTEM-DRIFT] Falha ao enviar alerta', { error: e.message }));
}

function scheduleNext() {
  if (state.stopped) return;
  state.timer = setTimeout(() => {
    try { checkOnce(); } catch (e) { logger.error(`[ECOSYSTEM-DRIFT] check erro: ${e.message}`); }
    scheduleNext();
  }, POLL_INTERVAL_MS);
  state.timer.unref();
}

function start() {
  state.stopped = false;
  try { checkOnce(); } catch (e) { logger.error(`[ECOSYSTEM-DRIFT] check inicial erro: ${e.message}`); }
  scheduleNext();
}

function stop() {
  state.stopped = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

module.exports = { start, stop, checkOnce, REQUIRED_VARS, ECOSYSTEM_PATH };
