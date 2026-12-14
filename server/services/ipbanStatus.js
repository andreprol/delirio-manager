'use strict';

// Selo "IPBan OK/OFF" no card (agent >= 1.10.10 manda `ipban` no heartbeat).
// O IPBan SaaS é um produto separado: aqui só se valida e resume o estado
// dos 2 serviços Windows que o agent leu. Campo cosmético -- nunca pode
// derrubar o heartbeat (ver updateIpbanStatus).

const logger = require('./logger');

const IPBAN_SERVICE_STATES = ['running', 'stopped', 'absent'];

function validateIpbanObject(ipban) {
  if (typeof ipban !== 'object' || ipban === null || Array.isArray(ipban)) {
    return ['ipban deve ser um objeto'];
  }
  const errors = [];
  for (const field of ['ipban', 'companion']) {
    if (!IPBAN_SERVICE_STATES.includes(ipban[field])) {
      errors.push(`ipban.${field} deve ser um de: ${IPBAN_SERVICE_STATES.join(', ')}`);
    }
  }
  return errors;
}

// 'ok' só com os dois rodando; 'absent' só com os dois ausentes; qualquer
// outra combinação é 'off' (instalado, mas sem proteção completa).
function computeIpbanStatus(ipban) {
  if (ipban.ipban === 'running' && ipban.companion === 'running') return 'ok';
  if (ipban.ipban === 'absent' && ipban.companion === 'absent') return 'absent';
  return 'off';
}

function ipbanDetail(ipban) {
  return `IPBan: ${ipban.ipban}, Companion: ${ipban.companion}`;
}

// Colunas a gravar (só o que mudou). {} quando o campo é ausente/inválido.
function collectIpbanUpdates(machine, ipban) {
  if (ipban === undefined || validateIpbanObject(ipban).length) return {};
  const upd = {};
  const status = computeIpbanStatus(ipban);
  const detail = ipbanDetail(ipban);
  if (status !== machine.ipban_status) upd.ipban_status = status;
  if (detail !== machine.ipban_detail) upd.ipban_detail = detail;
  return upd;
}

// Grava fora do UPDATE principal do heartbeat e engole qualquer erro (ex.:
// servidor novo no ar antes da migration 1796500000000 -- coluna inexistente):
// selo errado é tolerável, heartbeat com 500 tira a máquina do ar e trava o
// auto-update da frota. Devolve o que foi gravado ({} se nada/erro).
async function updateIpbanStatus(db, machine, ipban) {
  if (ipban !== undefined && validateIpbanObject(ipban).length) {
    logger.warn('[heartbeat] campo ipban inválido ignorado', { machine: machine.hostname || machine.id });
    return {};
  }
  const upd = collectIpbanUpdates(machine, ipban);
  if (!Object.keys(upd).length) return {};
  try {
    await db.updateMachine(machine.id, upd);
    return upd;
  } catch (err) {
    logger.error('[heartbeat] falha ao gravar ipban_status', { machine: machine.hostname || machine.id, error: err.message });
    return {};
  }
}

module.exports = {
  validateIpbanObject, computeIpbanStatus, collectIpbanUpdates, updateIpbanStatus,
};
