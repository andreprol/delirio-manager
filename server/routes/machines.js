'use strict';

const express        = require('express');
const router         = express.Router();
const db             = require('../db-pg');
const { markWolTesting, wakeMachine, isHomeNetwork, WolError } = require('../services/wolRelay');
const { adminAuth }  = require('../middleware/adminAuth');
const { asyncHandler } = require('../middleware/asyncHandler');

// GET /api/machines
router.get('/', asyncHandler(async (req, res) => {
  try {
    const all = await db.getAllMachines();
    const machines = all.map(parseMachine);
    res.json(machines);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// GET /api/machines/:id
router.get('/:id', asyncHandler(async (req, res) => {
  const m = await db.getMachineById(req.params.id);
  if (!m) return res.status(404).json({ error: 'Maquina nao encontrada' });
  res.json(parseMachine(m));
}));

// GET /api/machines/:id/aloha — ultimo scan de C:\Bootdrv
router.get('/:id/aloha', adminAuth, asyncHandler(async (req, res) => {
  const scan = await db.getLastAlohaScan(req.params.id);
  if (!scan) return res.json(null);
  try {
    const data = JSON.parse(scan.result);
    res.json({ ...data, command_id: scan.id, acked_at: scan.acked_at });
  } catch {
    res.json(null);
  }
}));

// GET /api/machines/:id/metrics?hours=24
router.get('/:id/metrics', asyncHandler(async (req, res) => {
  const hours = parseInt(req.query.hours) || 24;
  const data  = await db.getMetrics(req.params.id, Math.min(hours, 168)); // max 7 dias
  res.json(data.map(m => ({
    ts:         m.ts,
    cpuPct:     m.cpu_pct,
    ramFreeMB:  m.ram_free_mb,
    ramTotalMB: m.ram_total_mb,
    diskFreeGB: m.disk_free_gb,
    diskTotalGB:m.disk_total_gb,
    uptimeH:    m.uptime_h,
    cpuTempC:   m.cpu_temp_c,
    ips:        parseJSON(m.ips, []),
  })));
}));

// GET /api/machines/:id/events
router.get('/:id/events', adminAuth, asyncHandler(async (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  res.json(await db.getEvents(req.params.id, limit));
}));

// Campos de `commands.params` que nunca podem sair numa resposta de leitura:
// companionToken/dashboardToken dão acesso de bearer ao relay da sessão ao
// vivo (ver liveSessionRelay), e o corpo de um script run_powershell pode
// carregar uma URL assinada (`sig=`). redactCommandParams tira isso ANTES de
// responder, defesa em profundidade além do adminAuth (a rota não tem nenhum
// consumidor legítimo hoje, mas um futuro painel de histórico não deve ver o
// segredo).
const SENSITIVE_PARAM_KEYS = ['companionToken', 'dashboardToken', 'token', 'sas_token', 'sasToken'];
// Qualquer valor que carregue uma assinatura de acesso (SAS do Azure, chave de
// conta) nunca pode sair — pega campos futuros que não estão na lista acima,
// como o sas_token do dr-setup (SAS de escrita do storage de backup da frota).
const SIGNED_SECRET_RE = /(?:[?&]sig=|SharedAccessSignature|AccountKey=)/i;
function scrubSecretString(value) {
  return (typeof value === 'string' && SIGNED_SECRET_RE.test(value)) ? '[omitido]' : value;
}
function redactCommandParams(row) {
  // `result` é a saída do comando (stdout de run_powershell etc.) — pode conter
  // segredo e NÃO tem consumidor nesta rota, então nunca é devolvido.
  const { result, ...rest } = row;
  void result;
  if (typeof rest.params !== 'string') return rest;
  let obj;
  try { obj = JSON.parse(rest.params); } catch { return { ...rest, params: scrubSecretString(rest.params) }; }
  if (!obj || typeof obj !== 'object') return rest;
  for (const key of SENSITIVE_PARAM_KEYS) delete obj[key];
  for (const key of Object.keys(obj)) {
    obj[key] = (key === 'script') ? '[omitido]' : scrubSecretString(obj[key]);
  }
  return { ...rest, params: JSON.stringify(obj) };
}

// GET /api/machines/:id/commands
router.get('/:id/commands', adminAuth, asyncHandler(async (req, res) => {
  const rows = await db.getCommandHistory(req.params.id);
  res.json(rows.map(redactCommandParams));
}));

// ── Helpers for POST /:id/commands ───────────────────────────────────────────

function getCriticalCheckError(machine, type, confirm) {
  if (machine.critica && ['reboot', 'shutdown'].includes(type)) {
    if (confirm !== machine.id) {
      return {
        error: 'Maquina critica. Envie confirm=<machineId> para confirmar.',
        machineId: machine.id,
        critica: true,
      };
    }
  }
  return null;
}

// Dashboard antigo (antes da 1.0.143) escolhe o relay sozinho e chama esta rota
// direto, sem planWol: confere quem envia e quem recebe.
async function getHomeNetworkError(machine, type, params) {
  if (type !== 'wol') return null;
  const targetId = params?.targetId;
  const target   = targetId ? await db.getMachineById(targetId) : null;
  if (!isHomeNetwork(machine) && !isHomeNetwork(target)) return null;
  return { error: WOL_MESSAGES.HOME_NETWORK, code: 'HOME_NETWORK' };
}

async function getBlockError(machine, { type, params, confirm }) {
  return getCriticalCheckError(machine, type, confirm) || getHomeNetworkError(machine, type, params);
}

// POST /api/machines/:id/commands
// Envia um comando para a maquina (reboot, shutdown, wol, cancel-shutdown)
router.post('/:id/commands', adminAuth, asyncHandler(async (req, res) => {
  const machine = await db.getMachineById(req.params.id);
  if (!machine) return res.status(404).json({ error: 'Maquina nao encontrada' });

  const { type, params } = req.body;
  const allowed = ['reboot', 'shutdown', 'wol', 'cancel-shutdown', 'uninstall', 'aloha-scan', 'aloha-index-nfce-day', 'aloha-list-nfce-months'];

  if (!type || !allowed.includes(type)) {
    return res.status(400).json({ error: `Tipo invalido. Permitidos: ${allowed.join(', ')}` });
  }

  // Maquina critica: reboot/shutdown so com confirmacao. Rede domestica: sem WoL.
  const blockError = await getBlockError(machine, req.body);
  if (blockError) return res.status(409).json(blockError);

  try {
    const commandId = await db.createCommand(machine.id, type, params || {});

    if (type === 'wol') await markWolTesting(machine, params?.targetId || machine.id);

    await db.addEvent(machine.id, `command_sent`, `Comando ${type} enviado (id: ${commandId})`);

    console.log(`[Command] ${type} enviado para ${machine.id} (cmd: ${commandId})`);
    res.status(201).json({ commandId, machineId: machine.id, type, status: 'pending' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// Mensagens mostradas ao operador (o servico guarda textos internos sem acento)
const WOL_MESSAGES = {
  NOT_FOUND:      'Máquina não encontrada',
  NO_RELAY:       'Nenhuma máquina online na mesma rede para retransmitir o sinal',
  NO_MAC:         'MAC ainda não registrado — aguarde o próximo heartbeat',
  NO_TARGET_IP:   'IP de rede local ainda não registrado',
  ALREADY_ONLINE: 'Máquina já está online',
  HOME_NETWORK:   'Máquina em rede doméstica: não dá para usar Wake-on-LAN',
};

// POST /api/machines/:id/wol
// O servidor escolhe o relay (mesmo grupo + mesma /24 do alvo) e envia o magic packet
router.post('/:id/wol', adminAuth, asyncHandler(async (req, res) => {
  try {
    const { commandId, relayId } = await wakeMachine(req.params.id);
    res.status(201).json({ commandId, relayId, targetId: req.params.id });
  } catch (err) {
    if (!(err instanceof WolError)) throw err;
    const status = err.code === 'NOT_FOUND' ? 404 : 409;
    res.status(status).json({ error: WOL_MESSAGES[err.code] || err.message, code: err.code });
  }
}));

// PUT /api/machines/:id
// Atualiza nome, localidade, critica
router.put('/:id', adminAuth, asyncHandler(async (req, res) => {
  const machine = await db.getMachineById(req.params.id);
  if (!machine) return res.status(404).json({ error: 'Maquina nao encontrada' });

  const { displayName, location, critica, subnet, mac } = req.body;
  const fields = {};

  if (displayName !== undefined) fields.display_name = displayName;
  if (location    !== undefined) fields.location      = location || 'Temporário';
  if (critica     !== undefined) fields.critica        = critica ? 1 : 0;
  if (subnet      !== undefined) fields.subnet         = subnet;
  if (mac         !== undefined) fields.mac            = mac;

  await db.updateMachine(req.params.id, fields);
  res.json({ ok: true });
}));

// DELETE /api/machines/:id
router.delete('/:id', adminAuth, asyncHandler(async (req, res) => {
  const machine = await db.getMachineById(req.params.id);
  if (!machine) return res.status(404).json({ error: 'Maquina nao encontrada' });
  await db.deleteMachine(req.params.id);
  res.json({ ok: true });
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildMachineIdentity(m) {
  return {
    displayName: m.display_name || m.hostname,
    location:    m.location     || '',
    subnet:      m.subnet       || '',
    ipInterno:   m.ip_interno   || '',
    mac:         m.mac          || '',
  };
}

function buildMachineStatus(m) {
  return {
    agentVersion: m.agent_version || '',
    status:       m.status        || 'unknown',
    lastSeen:     m.last_seen     || null,
    onlineSince:  m.online_since  || null,
    wolStatus:    m.wol_status    || 'unknown',
    motherboard:  m.motherboard   || '',
    osVersion:    m.os_version    || '',
    ipbanStatus:  m.ipban_status  || null,
    ipbanDetail:  m.ipban_detail  || null,
  };
}

function parseMachine(m) {
  return {
    id:              m.id,
    hostname:        m.hostname,
    ...buildMachineIdentity(m),
    critica:         m.critica === 1,
    ...buildMachineStatus(m),
    registeredAt:    m.registered_at,
    lastMetrics:     m.last_metrics ? parseJSON(m.last_metrics, null) : null,
    wolEverConfirmed: m.wol_ever_confirmed === 1,
  };
}

// POST /api/machines/:id/run
// Executa script PowerShell na maquina e aguarda resultado sincrono (max 35s).
// Requer header X-Admin-Secret (middleware/adminAuth.js — mesmo segredo do
// endpoint /api/admin/* e de /api/live/*).

function isValidScript(script) {
  return script && typeof script === 'string' && script.trim();
}

async function pollCommandResult(commandId, deadline) {
  const POLL_MS = 500;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_MS));
    const cmd = await db.getCommandResult(commandId);
    if (cmd && cmd.status === 'acked') {
      return { failed: false, output: cmd.result || '' };
    }
    if (cmd && cmd.status === 'failed') {
      return { failed: true, output: cmd.result || '' };
    }
  }
  return null;
}

router.post('/:id/run', adminAuth, asyncHandler(async (req, res) => {
  const machine = await db.getMachineById(req.params.id);
  if (!machine) return res.status(404).json({ error: 'Maquina nao encontrada' });

  const { script } = req.body;
  if (!isValidScript(script)) {
    return res.status(400).json({ error: 'script obrigatorio' });
  }

  const commandId  = await db.createCommand(machine.id, 'run_powershell', { script });
  const TIMEOUT_MS = 35_000;
  const deadline   = Date.now() + TIMEOUT_MS;

  const pollResult = await pollCommandResult(commandId, deadline);
  if (!pollResult) {
    return res.status(504).json({
      error: 'Timeout aguardando resposta da maquina (35s). Maquina pode estar offline.',
      commandId,
    });
  }
  if (pollResult.failed) {
    return res.status(500).json({ success: false, output: pollResult.output, commandId });
  }
  return res.json({ success: true, output: pollResult.output, commandId });
}));

function parseJSON(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

module.exports = router;
