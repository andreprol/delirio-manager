'use strict';

// server/routes/ipBlock.js — módulo "Bloqueio de IPs": aplica/remove entradas
// no alias block_range dos pfSenses das 10 lojas (ver services/pfsenseBlocklist.js
// pro mecanismo e server/config/pfsenseStores.js pro mapa loja->domínio).
//
// Ação administrativa e sensível (mexe em firewall de produção) -- mesmo
// padrão de watchlist.js: router.use(adminAuth) cobre 100% das rotas, não só
// uma, pra ser estruturalmente impossível esquecer numa rota nova.

const express = require('express');
const router  = express.Router();
const db      = require('../db-pg');
const { adminAuth } = require('../middleware/adminAuth');
const { asyncHandler } = require('../middleware/asyncHandler');
const { PFSENSE_STORES, getStoreByKey } = require('../config/pfsenseStores');
const blocklist = require('../services/pfsenseBlocklist');
const ipbanSaasSync = require('../services/ipbanSaasSync');
const logger = require('../services/logger');

router.use(adminAuth);

function resolveTargetStores(storeKeys) {
  if (storeKeys === 'all' || !storeKeys) return PFSENSE_STORES;
  const keys = Array.isArray(storeKeys) ? storeKeys : [storeKeys];
  return keys.map(getStoreByKey).filter(Boolean);
}

// GET /api/ip-block/stores
router.get('/stores', (req, res) => {
  res.json(PFSENSE_STORES.map(({ key, name }) => ({ key, name })));
});

// GET /api/ip-block/list?store=<key>  (omitido = todas, do cache)
router.get('/list', asyncHandler(async (req, res) => {
  const rows = await db.getBlockedIps(req.query.store || null);
  res.json(rows);
}));

// GET /api/ip-block/search?ip=1.2.3.4
router.get('/search', asyncHandler(async (req, res) => {
  const ip = (req.query.ip || '').trim();
  if (!blocklist.isValidIpv4(ip)) {
    return res.status(400).json({ error: 'parametro ip invalido ou ausente' });
  }
  res.json(await db.searchBlockedIp(ip));
}));

// Responde 200 se tudo OK, 207 (Multi-Status) se alguma loja/IP falhou --
// nunca falha a request inteira por causa de 1 loja fora do ar.
function respondMultiStore(res, results) {
  const allOk = results.every((r) => r.ok);
  res.status(allOk ? 200 : 207).json({ ok: allOk, results });
  // Depois da resposta: lojas onde algo mudou vao pro IPBan SaaS (no-op se a
  // flag estiver desligada; erro so vai pro log).
  try {
    ipbanSaasSync.notifyStoresChanged(results.filter((r) => r.ok).map((r) => r.store));
  } catch (err) {
    logger.warn(`[IPBAN-SAAS] falha ao agendar envio: ${err.message}`);
  }
}

// Bloqueia todos os `ips` numa única loja abrindo UMA sessão (não 1 login
// por IP, ver pfsenseBlocklist.addIpsToStore) -- se a loja inteira falhar
// (offline/timeout), devolve 1 resultado de erro por IP pedido, pra manter
// o mesmo formato de resposta sem derrubar as outras lojas da chamada.
async function blockIpsInStore(ips, store, reason) {
  try {
    const perIp = await blocklist.addIpsToStore(store.domain, ips);
    return Promise.all(perIp.map(async (r) => {
      if (r.ok) await db.upsertBlockedIp({ ip: r.ip, storeKey: store.key, storeName: store.name, reason: reason || null, blockedBy: 'dashboard' });
      return { ip: r.ip, store: store.key, storeName: store.name, ok: r.ok, error: r.error, statusCode: r.statusCode };
    }));
  } catch (err) {
    return ips.map((ip) => ({
      ip, store: store.key, storeName: store.name, ok: false,
      error: err.message, statusCode: err.statusCode || 500,
    }));
  }
}

async function unblockIpInStore(ip, store) {
  try {
    const [r] = await blocklist.removeIpsFromStore(store.domain, [ip]);
    if (!r.ok) return { store: store.key, storeName: store.name, ok: false, error: r.error, statusCode: r.statusCode };
    await db.removeBlockedIpRecord(ip, store.key);
    return { store: store.key, storeName: store.name, ok: true };
  } catch (err) {
    return { store: store.key, storeName: store.name, ok: false, error: err.message, statusCode: err.statusCode || 500 };
  }
}

// POST /api/ip-block/block  { ip: "1.2.3.4" | ["1.2.3.4", ...], stores: "all" | ["ec", ...], reason? }
router.post('/block', asyncHandler(async (req, res) => {
  const { ip, stores, reason } = req.body || {};
  const ips = Array.isArray(ip) ? ip : [ip];
  if (!ips.length || ips.some((x) => typeof x !== 'string' || !x.trim())) {
    return res.status(400).json({ error: 'ip e obrigatorio (string ou array de strings)' });
  }
  const ipsTrim = ips.map((x) => x.trim());

  const targets = resolveTargetStores(stores);
  if (!targets.length) {
    return res.status(400).json({ error: 'nenhuma loja valida em stores' });
  }

  const perStore = await Promise.all(targets.map((store) => blockIpsInStore(ipsTrim, store, reason)));
  respondMultiStore(res, perStore.flat());
}));

// POST /api/ip-block/unblock  { ip, stores }
router.post('/unblock', asyncHandler(async (req, res) => {
  const { ip, stores } = req.body || {};
  if (typeof ip !== 'string' || !ip.trim()) {
    return res.status(400).json({ error: 'ip e obrigatorio' });
  }
  const ipTrim = ip.trim();
  const targets = resolveTargetStores(stores);
  if (!targets.length) {
    return res.status(400).json({ error: 'nenhuma loja valida em stores' });
  }

  const results = await Promise.all(targets.map((store) => unblockIpInStore(ipTrim, store)));
  respondMultiStore(res, results);
}));

// POST /api/ip-block/sync  { stores? } — reconcilia o cache com o que está
// de fato em cada pfSense (fonte de verdade). Sem stores = todas.
router.post('/sync', asyncHandler(async (req, res) => {
  const targets = resolveTargetStores(req.body?.stores);
  const results = await Promise.all(targets.map(async (store) => {
    try {
      const ips = await blocklist.listIps(store.domain);
      await db.replaceBlockedIpsForStore(store.key, store.name, ips);
      return { store: store.key, storeName: store.name, ok: true, count: ips.length };
    } catch (err) {
      return { store: store.key, storeName: store.name, ok: false, error: err.message };
    }
  }));
  respondMultiStore(res, results);
}));

module.exports = router;
