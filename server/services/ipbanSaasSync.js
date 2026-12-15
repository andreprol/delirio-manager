// server/services/ipbanSaasSync.js
// Envia a lista de IPs bloqueados de cada loja (tabela blocked_ips, modulo
// "Bloqueio de IPs") para o central do IPBan SaaS, que entrega a lista as
// maquinas daquela loja; o Companion grava na Blacklist permanente do IPBan.
//
// O Delirio aqui e so CLIENTE do IPBan SaaS (projeto separado, repo ipban-saas):
// PUT /api/sites/:storeKey/blocklist com a lista inteira (idempotente).
//
// Nunca interfere no bloqueio do pfSense: tudo roda depois da resposta, erros
// so vao pro log. Feature flag FEATURE_IPBAN_SAAS_SYNC=true liga.
//   1. Apos cada bloquear/desbloquear/sync que deu certo numa loja (qualquer VM).
//   2. Reenvio de todas as lojas a cada 15 min, so no lider -- corrige sozinho
//      um envio que falhou (central fora do ar, rede).
'use strict';

const logger = require('./logger');
const leaderElection = require('./leaderElection');
const db = require('../db-pg');
const { PFSENSE_STORES } = require('../config/pfsenseStores');

const RESYNC_INTERVAL_MS = 15 * 60 * 1000;
const FIRST_RESYNC_DELAY_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;

const state = { timer: null, firstTimer: null, chains: new Map() };

function isEnabled() {
  return process.env.FEATURE_IPBAN_SAAS_SYNC === 'true';
}

function getConfig() {
  const url = (process.env.IPBAN_SAAS_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.IPBAN_SAAS_API_KEY || '';
  return url && apiKey ? { url, apiKey } : null;
}

async function describeFailure(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body.error || '';
    if (Array.isArray(body.invalid) && body.invalid.length) {
      detail += ` (${body.invalidCount} invalidos, ex.: ${body.invalid.slice(0, 5).join(', ')})`;
    }
  } catch {
    // corpo nao-JSON (proxy/Cloudflare): fica so o status
  }
  return `HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
}

// Envia ao central quais maquinas estao na loja (location == nome da loja), para
// o central atribuir cada maquina ao site certo. Nunca lanca.
// machines.location vem digitado a mao ("Assembléia", "Cittá"): compara sem
// acento, sem diferenca de caixa e sem espacos nas pontas.
function normalizeStoreName(value) {
  return String(value ?? '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

async function pushRoster(storeKey, config) {
  try {
    const store = PFSENSE_STORES.find((s) => s.key === storeKey);
    if (!store) return { ok: false, error: 'loja desconhecida' };
    const all = await db.getAllMachines();
    const machines = all
      .filter((m) => m && m.id && m.hostname && normalizeStoreName(m.location) === normalizeStoreName(store.name))
      .map((m) => ({ externalId: m.id, hostname: m.hostname }));
    const res = await fetch(`${config.url}/api/sites/${encodeURIComponent(storeKey)}/machines`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ machines }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, error: await describeFailure(res) };
    const body = await res.json();
    // Central devolve `rejected` como contagem (itens sem externalId/hostname
    // valido); aceita lista tambem, por garantia.
    const rejected = Array.isArray(body.rejected) ? body.rejected.length : (Number(body.rejected) || 0);
    return { ok: true, matched: body.matched, moved: body.moved, unknown: body.unknown, rejected };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Envia a lista negra de UMA loja. Nunca lanca: devolve { store, ok, ... }.
async function pushBlocklist(storeKey, config) {
  try {
    const rows = await db.getBlockedIps(storeKey);
    const ips = [...new Set(rows.map((r) => r.ip))];
    const res = await fetch(`${config.url}/api/sites/${encodeURIComponent(storeKey)}/blocklist`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ ips }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { store: storeKey, ok: false, error: await describeFailure(res) };
    const body = await res.json();
    return {
      store: storeKey, ok: true, count: body.count, changed: body.changed,
      rejectedCount: body.rejectedCount || 0, rejected: body.rejected || [],
    };
  } catch (err) {
    return { store: storeKey, ok: false, error: err.message };
  }
}

// Lista negra e roster sao envios independentes: o roster sai mesmo se a lista
// negra falhou (e vice-versa). `ok` continua refletindo so a lista negra.
async function pushStore(storeKey, config = getConfig()) {
  if (!config) return { store: storeKey, ok: false, error: 'IPBAN_SAAS_URL/IPBAN_SAAS_API_KEY ausentes' };
  const result = await pushBlocklist(storeKey, config);
  result.roster = await pushRoster(storeKey, config);
  return result;
}

function logRejected(r) {
  if (r.ok && r.rejectedCount > 0) {
    logger.warn(`[IPBAN-SAAS] loja ${r.store}: central descartou ${r.rejectedCount} item(ns) que nao sao IP publico unico (ex.: ${r.rejected.slice(0, 5).join(', ')})`);
  }
  // Maquina recusada no roster nunca e movida pro site da loja no central.
  if (r.roster && r.roster.ok && r.roster.rejected > 0) {
    logger.warn(`[IPBAN-SAAS] loja ${r.store}: central recusou ${r.roster.rejected} maquina(s) da lista de maquinas (id/hostname invalido ou repetido) -- essas nao sao movidas pra loja`);
  }
}

function logResult(r) {
  if (!r.ok) logger.warn(`[IPBAN-SAAS] envio da loja ${r.store} falhou: ${r.error} -- reenvio automatico em ate 15 min`);
  else if (r.changed) logger.info(`[IPBAN-SAAS] loja ${r.store}: ${r.count} IPs enviados ao central`);
  if (r.roster && !r.roster.ok) {
    logger.warn(`[IPBAN-SAAS] loja ${r.store}: envio da lista de maquinas falhou: ${r.roster.error}`);
  }
  logRejected(r);
}

// Fila por loja (envio apos mudanca E reenvio periodico): dois envios da mesma
// loja nao podem chegar fora de ordem no central (o mais antigo, com lista
// velha, ganharia). Entre as 2 VMs do HA nao ha fila comum; o reenvio de 15 min
// corrige uma eventual inversao rara.
function enqueue(storeKey, config) {
  const previous = state.chains.get(storeKey) || Promise.resolve();
  const next = previous
    .then(() => pushStore(storeKey, config))
    .catch((err) => ({ store: storeKey, ok: false, error: err.message }));
  state.chains.set(storeKey, next);
  next.then(() => {
    if (state.chains.get(storeKey) === next) state.chains.delete(storeKey);
  });
  return next;
}

function enqueueAndLog(storeKey) {
  return enqueue(storeKey).then((r) => {
    try { logResult(r); } catch { /* log nunca derruba o processo */ }
    return r;
  });
}

// Chamado pelas rotas do Bloqueio de IPs depois de mexer em lojas. Nao espera:
// a resposta do pfSense pro operador nao depende do IPBan.
function notifyStoresChanged(storeKeys) {
  if (!isEnabled()) return [];
  return [...new Set(storeKeys)].map(enqueueAndLog);
}

async function resyncAll() {
  if (!isEnabled() || !leaderElection.isLeader()) return null;
  const config = getConfig();
  if (!config) {
    logger.warn('[IPBAN-SAAS] FEATURE_IPBAN_SAAS_SYNC ligado mas IPBAN_SAAS_URL/IPBAN_SAAS_API_KEY ausentes -- nada enviado');
    return null;
  }
  const results = [];
  for (const store of PFSENSE_STORES) {
    results.push(await enqueue(store.key, config));
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    logger.warn(`[IPBAN-SAAS] reenvio: ${failed.length}/${results.length} lojas falharam -- ${failed.map((r) => `${r.store}: ${r.error}`).join(' | ')}`);
  }
  const rosterFailed = results.filter((r) => r.roster && !r.roster.ok);
  if (rosterFailed.length) {
    logger.warn(`[IPBAN-SAAS] reenvio: lista de maquinas falhou em ${rosterFailed.length}/${results.length} lojas -- ${rosterFailed.map((r) => `${r.store}: ${r.roster.error}`).join(' | ')}`);
  }
  results.forEach(logRejected);
  const changed = results.filter((r) => r.ok && r.changed);
  if (changed.length) {
    logger.info(`[IPBAN-SAAS] reenvio atualizou ${changed.map((r) => `${r.store}(${r.count})`).join(', ')}`);
  }
  return results;
}

function runResync() {
  resyncAll().catch((err) => logger.error(`[IPBAN-SAAS] reenvio erro inesperado: ${err.message}`));
}

function start() {
  if (!isEnabled() || state.timer) return;
  state.firstTimer = setTimeout(runResync, FIRST_RESYNC_DELAY_MS);
  state.timer = setInterval(runResync, RESYNC_INTERVAL_MS);
  state.firstTimer.unref?.();
  state.timer.unref?.();
}

function stop() {
  clearTimeout(state.firstTimer);
  clearInterval(state.timer);
  state.firstTimer = null;
  state.timer = null;
}

module.exports = { start, stop, notifyStoresChanged, resyncAll, pushStore, normalizeStoreName };
