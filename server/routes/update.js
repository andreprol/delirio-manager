'use strict';

// routes/update.js — gerencia versao do agente e atualizacoes em massa

const express  = require('express');
const router   = express.Router();
const path     = require('path');
const fs       = require('fs');
const crypto   = require('crypto');
const db       = require('../db-pg');
const { broadcast } = require('../services/websocket');
const { asyncHandler } = require('../middleware/asyncHandler');
const { adminAuth, safeSecretEqual } = require('../middleware/adminAuth');
const logger   = require('../services/logger');

const PUBLIC_DIR    = path.join(__dirname, '..', 'public');
const VERSION_FILE  = path.join(PUBLIC_DIR, 'version.json');
const AGENT_EXE     = path.join(PUBLIC_DIR, 'downloads', 'delirio-agent.exe');

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
// Heartbeat chama readVersionInfo ~4x/s com a frota inteira; sem throttle um
// version.json quebrado enche o log. 1 linha por minuto basta pra alertar.
const ERROR_LOG_INTERVAL_MS = 60 * 1000;
let lastErrorLogAt = 0;

function logVersionError(msg) {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorLogAt = now;
  logger.error('[Update] version.json invalido, NENHUM update sera anunciado', { motivo: msg });
}

// Le version.json. Retorna null se o arquivo faltar, nao parsear ou vier com
// version/sha256 invalidos -- NUNCA um fallback tipo '1.0.0'.
// Incidente 06-14/12/2026: version.json gravado com BOM pelo PowerShell 5.1,
// JSON.parse falhava, o fallback anunciava '1.0.0' sem sha256 e ~119 agents
// baixavam o exe (8 MB) a cada 30 s por 8 dias (~R$ 20,9 mil de egress Azure).
function readVersionInfo() {
  let raw;
  try {
    raw = fs.readFileSync(VERSION_FILE, 'utf8');
  } catch (err) {
    logVersionError(`leitura falhou (${err.code || err.message})`);
    return null;
  }
  let info;
  try {
    // Tolera BOM UTF-8 (PowerShell 5.1 Set-Content -Encoding utf8 grava EF BB BF).
    info = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    logVersionError(`JSON invalido (${err.message})`);
    return null;
  }
  if (!info || typeof info.version !== 'string' || !SEMVER_RE.test(info.version)) {
    logVersionError(`version ausente ou fora do formato X.Y.Z (${JSON.stringify(info && info.version)})`);
    return null;
  }
  if (typeof info.sha256 !== 'string' || !SHA256_RE.test(info.sha256)) {
    logVersionError('sha256 ausente ou invalido');
    return null;
  }
  return info;
}

const NO_VERSION_ERROR = 'version.json ausente ou invalido no servidor -- nenhum update disponivel';

// GET /api/update/version — retorna versao atual publicada
router.get('/version', (req, res) => {
  const info = readVersionInfo();
  if (!info) return res.status(503).json({ error: NO_VERSION_ERROR });
  res.json(info);
});

// POST /api/update/publish — faz upload do novo agente.exe
// Body: multipart form com campo "binary" (o .exe)
// OU JSON com { base64: "...", version: "1.1.0" } para upload via API
// adminAuth ANTES do express.raw: rejeita sem nunca bufferizar o corpo (até
// 50MB) -- não reabre a superfície de exaustão de memória/banda que o
// endpoint tinha sem autenticação. O próprio adminAuth faz req.resume() no
// caminho de rejeição pra drenar o socket sem processar, evitando o
// ECONNRESET que apareceria aqui sem isso (achado nos testes, app.test.js).
router.post('/publish', adminAuth, express.raw({ type: 'application/octet-stream', limit: '50mb' }), (req, res) => {
  const version = req.headers['x-agent-version'];
  if (!version) {
    return res.status(400).json({ error: 'Header X-Agent-Version obrigatorio' });
  }
  // Valida ANTES de tocar no disco: versao fora de X.Y.Z gravaria um
  // version.json que readVersionInfo rejeita (frota para de atualizar) e
  // ainda sobrescreveria o exe bom.
  if (!SEMVER_RE.test(version)) {
    return res.status(400).json({ error: `X-Agent-Version invalido: ${String(version).slice(0, 40)} (esperado X.Y.Z)` });
  }

  if (!req.body || req.body.length < 1024 * 1024) {
    return res.status(400).json({ error: 'Binario muito pequeno (minimo 1 MB) — verifique se o build foi para Windows (GOOS=windows)' });
  }

  // Valida magic bytes MZ — todo PE/EXE Windows começa com 0x4D 0x5A
  if (req.body[0] !== 0x4D || req.body[1] !== 0x5A) {
    return res.status(400).json({
      error: `Binario invalido: magic bytes ${req.body[0].toString(16).toUpperCase()}${req.body[1].toString(16).toUpperCase()} (esperado 4D5A). Compile com GOOS=windows GOARCH=amd64.`
    });
  }

  // Calcula SHA256 do binario recebido
  const sha256 = crypto.createHash('sha256').update(req.body).digest('hex');

  // Salva o binario
  fs.mkdirSync(path.dirname(AGENT_EXE), { recursive: true });
  fs.writeFileSync(AGENT_EXE, req.body);

  // Salva version.json
  const info = {
    version,
    sha256,
    publishedAt: new Date().toISOString(),
    sizeBytes: req.body.length,
  };
  fs.writeFileSync(VERSION_FILE, JSON.stringify(info, null, 2));

  console.log(`[Update] Nova versao publicada: v${version} (${Math.round(req.body.length / 1024)}KB, sha256: ${sha256.slice(0, 16)}...)`);

  // Notifica dashboards em tempo real
  broadcast('agent:version', { version, sha256, publishedAt: info.publishedAt });

  res.json({ ok: true, version, sha256, sizeBytes: req.body.length });
});

// POST /api/update/broadcast — envia comando de update para todas as maquinas online
// Body: { targetVersion: "1.1.0" } (opcional; se vier, TEM que ser a versao publicada --
// o sha256 enviado e sempre o do version.json, nunca combinar versao de um com hash de outro)
router.post('/broadcast', adminAuth, asyncHandler(async (req, res) => {
  const info = readVersionInfo();
  if (!info) return res.status(409).json({ error: NO_VERSION_ERROR });
  const targetVersion = req.body?.targetVersion;
  if (targetVersion && targetVersion !== info.version) {
    return res.status(400).json({ error: `targetVersion ${targetVersion} difere da versao publicada ${info.version}` });
  }
  const version = info.version;

  if (!fs.existsSync(AGENT_EXE)) {
    return res.status(404).json({ error: 'Nenhum binario publicado ainda. Publique primeiro.' });
  }

  const machines = (await db.getAllMachines()).filter(m => m.status === 'online');
  if (machines.length === 0) {
    return res.json({ ok: true, sent: 0, message: 'Nenhuma maquina online no momento.' });
  }

  let sent = 0;
  for (const m of machines) {
    try {
      await db.createCommand(m.id, 'update', {
        version,
        sha256: info.sha256,
      });
      sent++;
    } catch {}
  }

  console.log(`[Update] Broadcast de atualizacao v${version} enviado para ${sent} maquinas.`);
  broadcast('update:broadcast', { version, sent, total: machines.length });

  res.json({ ok: true, sent, total: machines.length, version });
}));

// POST /api/update/machine/:id — envia update para maquina especifica
router.post('/machine/:id', adminAuth, asyncHandler(async (req, res) => {
  const machine = await db.getMachineById(req.params.id);
  if (!machine) return res.status(404).json({ error: 'Maquina nao encontrada' });

  const info = readVersionInfo();
  if (!info) return res.status(409).json({ error: NO_VERSION_ERROR });
  await db.createCommand(machine.id, 'update', {
    version: info.version,
    sha256:  info.sha256,
  });

  res.json({ ok: true, machineId: machine.id, version: info.version });
}));

// ── Upload do installer do dashboard ──────────────────────────────────────

const multer = require('multer');

const dashboardUpdatesDir = path.join(PUBLIC_DIR, 'dashboard-updates');
require('fs').mkdirSync(dashboardUpdatesDir, { recursive: true });

const dashboardStorage = multer.diskStorage({
  destination: dashboardUpdatesDir,
  filename:    (_req, file, cb) => cb(null, file.originalname),
});
const uploadDashboard = multer({
  storage: dashboardStorage,
  limits:  { fileSize: 500 * 1024 * 1024 },
});

function loadServerConfig() {
  try {
    return JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

// POST /api/update/upload-dashboard
// Header: X-Upload-Secret com o valor de config.json.uploadSecret
router.post('/upload-dashboard', (req, res, next) => {
  const cfg    = loadServerConfig();
  const secret = cfg.uploadSecret;
  // safeSecretEqual (timing-safe), não !== -- mesmo padrão que adminAuth.js
  // já documenta como "única fonte de verdade" pra segredos de alto risco.
  if (!secret || !safeSecretEqual(req.headers['x-upload-secret'], secret)) {
    return res.status(401).json({ error: 'Unauthorized — configure uploadSecret em config.json' });
  }
  next();
}, uploadDashboard.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  console.log(`[Update] Dashboard file uploaded: ${req.file.originalname} (${Math.round(req.file.size / 1024)}KB)`);
  res.json({ ok: true, filename: req.file.originalname, size: req.file.size });
});

module.exports = router;
module.exports.readVersionInfo = readVersionInfo;
