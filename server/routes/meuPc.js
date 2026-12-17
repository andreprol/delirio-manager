'use strict';

// routes/meuPc.js — pagina "PC do Escritorio": uma pessoa (link pessoal com
// token) ve o status, liga (WoL) e reinicia exatamente UMA maquina.
// Rotas publicas autenticadas por Bearer (hash sha256 no banco); rotas
// /admin/* por X-Admin-Secret. Rate limits em memoria (mesmo padrao do
// pontoRemoto.js). Erros publicos sempre { erro: '<texto pra Kione>' }.

const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();

const db = require('../db-pg');
const { adminAuth } = require('../middleware/adminAuth');
const { hashToken } = require('../middleware/employeeAuth');
const { wakeMachine, WolError } = require('../services/wolRelay');
const { clientIp } = require('../services/clientIp');
const logger = require('../services/logger');

const MSG_INVALID = 'Link inválido. Peça um novo ao André.';
const MSG_WAIT    = 'Aguarde um pouco antes de tentar de novo.';
const MSG_ERROR   = 'Algo deu errado. Chame o André.';

const INVALID_WINDOW_MS   = 15 * 60 * 1000;
const INVALID_MAX         = 10;
const WAKE_WINDOW_MS      = 2 * 60 * 1000;
const REBOOT_WINDOW_MS    = 10 * 60 * 1000;

const _invalidByIp = new Map(); // ip -> { count, windowStart }
const _lastWake    = new Map(); // linkId -> timestamp
const _lastReboot  = new Map(); // linkId -> timestamp

function prune(map, ttlMs, isEntryExpired) {
  const now = Date.now();
  for (const [k, v] of map) if (isEntryExpired(v, now, ttlMs)) map.delete(k);
}

function isIpBlocked(ip) {
  const e = _invalidByIp.get(ip);
  if (!e) return false;
  if (Date.now() - e.windowStart > INVALID_WINDOW_MS) { _invalidByIp.delete(ip); return false; }
  return e.count >= INVALID_MAX;
}

function recordInvalid(ip) {
  const e = _invalidByIp.get(ip);
  if (!e || Date.now() - e.windowStart > INVALID_WINDOW_MS) {
    if (_invalidByIp.size > 5000) prune(_invalidByIp, INVALID_WINDOW_MS, (v, n, t) => n - v.windowStart > t);
    _invalidByIp.set(ip, { count: 1, windowStart: Date.now() });
  } else {
    e.count += 1;
  }
}

function inWindow(map, key, windowMs) {
  const t = map.get(key);
  return t !== undefined && Date.now() - t < windowMs;
}

// Handler async que nunca vaza err.message/stack pro cliente.
function safe(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      logger.error('[meu-pc] erro', { error: err.message });
      if (!res.headersSent) res.status(500).json({ erro: MSG_ERROR });
    });
  };
}

// ─── Auth por link pessoal ──────────────────────────────────────────────────
const selfServiceAuth = safe(async (req, res, next) => {
  const ip = clientIp(req);
  if (isIpBlocked(ip)) return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em alguns minutos.' });

  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const link = m ? await db.getActiveSelfServiceLinkByHash(hashToken(m[1])) : null;
  const machine = link ? await db.getMachineById(link.machine_id) : null;
  if (!link || !machine) {
    recordInvalid(ip);
    return res.status(401).json({ erro: MSG_INVALID });
  }
  req.link = link;
  req.machine = machine;
  next();
});

// Auditoria best-effort: roda DEPOIS da acao enfileirada, entao falha aqui nao
// pode virar 500 (o cliente tentaria de novo e duplicaria WoL/reboot).
async function registrar(req, tipo, texto) {
  try {
    await db.touchSelfServiceLink(req.link.id);
    await db.addEvent(req.machine.id, tipo, `${texto} por ${req.link.label} (PC do Escritório)`);
  } catch (err) {
    logger.warn('[meu-pc] falha ao registrar auditoria apos acao enfileirada', { tipo, error: err.message });
  }
}

// GET /api/meu-pc/status
router.get('/status', selfServiceAuth, (req, res) => {
  res.json({ nome: req.machine.display_name || req.machine.hostname, online: req.machine.status === 'online' });
});

// POST /api/meu-pc/ligar — o alvo e SEMPRE o machine_id do link, nunca o corpo.
router.post('/ligar', selfServiceAuth, safe(async (req, res) => {
  const { link, machine } = req;
  if (inWindow(_lastWake, link.id, WAKE_WINDOW_MS)) return res.status(429).json({ erro: MSG_WAIT });
  if (machine.status === 'online') return res.status(409).json({ erro: 'O PC já está ligado.' });

  // Janela comeca na tentativa: erro depois de enfileirar o WoL nao permite duplicar.
  if (_lastWake.size > 1000) prune(_lastWake, WAKE_WINDOW_MS, (t, n, w) => n - t > w);
  _lastWake.set(link.id, Date.now());
  try {
    await wakeMachine(link.machine_id);
  } catch (err) {
    if (err instanceof WolError) {
      _lastWake.delete(link.id); // 409 de precondicao nao consome a janela
      const erro = err.code === 'NO_RELAY'
        ? 'Nenhum computador do escritório está ligado pra acordar o seu. Chame o André.'
        : 'Não consegui ligar. Chame o André.';
      return res.status(409).json({ erro });
    }
    throw err;
  }
  await registrar(req, 'self_service_ligar', 'Ligar pedido');
  res.status(202).json({ ok: true });
}));

// POST /api/meu-pc/reiniciar
router.post('/reiniciar', selfServiceAuth, safe(async (req, res) => {
  const { link, machine } = req;
  if (inWindow(_lastReboot, link.id, REBOOT_WINDOW_MS)) return res.status(429).json({ erro: MSG_WAIT });
  if (machine.status !== 'online') return res.status(409).json({ erro: 'O PC está desligado. Use Ligar.' });
  if (machine.critica) return res.status(409).json({ erro: 'Este PC não pode ser reiniciado por aqui. Chame o André.' });

  if (_lastReboot.size > 1000) prune(_lastReboot, REBOOT_WINDOW_MS, (t, n, w) => n - t > w);
  _lastReboot.set(link.id, Date.now());
  await db.createCommand(machine.id, 'reboot', {});
  await registrar(req, 'self_service_reiniciar', 'Reinício pedido');
  res.status(202).json({ ok: true });
}));

// ─── Admin ──────────────────────────────────────────────────────────────────
// POST /api/meu-pc/admin/links { label, machineId } => 201 { id, url } (token so aqui)
router.post('/admin/links', adminAuth, safe(async (req, res) => {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 80) : '';
  const machineId = req.body?.machineId;
  if (!label) return res.status(400).json({ error: 'label é obrigatório' });
  if (!req.hostname) return res.status(500).json({ error: 'Host da requisição ausente' });
  if (!machineId || !(await db.getMachineById(machineId))) {
    return res.status(404).json({ error: 'Máquina não encontrada' });
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const { id } = await db.createSelfServiceLink({ label, machineId, tokenHash: hashToken(token) });
  res.status(201).json({ id, url: `https://${req.hostname}/meu-pc/#t=${token}` });
}));

router.get('/admin/links', adminAuth, safe(async (req, res) => {
  res.json(await db.listSelfServiceLinks());
}));

router.delete('/admin/links/:id', adminAuth, safe(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'id inválido' });
  const ok = await db.revokeSelfServiceLink(id);
  if (!ok) return res.status(404).json({ error: 'Link não encontrado' });
  res.json({ ok: true });
}));

module.exports = router;
