require('dotenv').config();
const fs      = require('fs');
const path    = require('path');
const express = require('express');

// Guarda de módulos obrigatórios — evita crash uncaught + restart-loop mudo do PM2
// quando um arquivo sumir do disco (incidente 2026-09-10: utils.js ausente).
// Em vez de derrubar o processo, sobe um servidor mínimo com /health honesto,
// pra ficar visível (502→503 diferenciado) em vez de porta fechada indistinguível.
const REQUIRED_MODULES = ['./henry-hexa.js', './utils.js'];
const missingModules = REQUIRED_MODULES.filter(f => !fs.existsSync(path.join(__dirname, f)));
if (missingModules.length > 0) {
  console.error('[dt-clock-proxy] módulo(s) ausente(s), rodando em modo degradado:', missingModules);
  const mini = express();
  mini.get('/health', (req, res) => {
    res.status(503).json({ ok: false, service: 'dt-clock-proxy', missing: missingModules });
  });
  mini.listen(process.env.PORT || 4321, () => {
    console.error('[dt-clock-proxy] modo degradado ativo na porta', process.env.PORT || 4321);
  });
  return;
}

const { HenryHexa } = require('./henry-hexa');
const cron = require('node-cron');
const {
  buildMasterCache, pad2, monthRangeStrs, dayRangeStrs, formatDateKey, parseDateKey,
  pontoFilename, looksLikeValidAfd, placeDailyAfdFile,
} = require('./utils');
const {
  loadFlags,
  isNewClockBypassActive,
  markAsNewClock,
  consumeNewClockFlag,
  isSuspiciousReading,
} = require('./newClockFlags');
const { parseShellyDevices, createRebootService, sanitizeTriggeredBy } = require('./clockReboot');
const { ClockQueue } = require('./clockQueue');

const app = express();
const PORT       = process.env.PORT       || 4321;
const API_TOKEN  = process.env.API_TOKEN;
const CLOCK_USER = process.env.CLOCK_USER;
const CLOCK_PASS = process.env.CLOCK_PASS;

function getClockCredentials(ip) {
  const suffix = ip.replace(/\./g, '_');
  return {
    user: process.env[`CLOCK_USER_${suffix}`] || CLOCK_USER,
    pass: process.env[`CLOCK_PASS_${suffix}`] || CLOCK_PASS,
  };
}
const CLOCK_IPS  = (process.env.CLOCK_IPS || '')
  .split(',').map(ip => ip.trim()).filter(Boolean);
const LGPD_DIR           = process.env.LGPD_DIR           || 'G:\\CENTRAL\\LGPD\\06_Evidências_e_Registros\\Exclusoes_Biometria';
const LGPD_EXPLORER_PATH = process.env.LGPD_EXPLORER_PATH || '\\\\fileservergeral.file.core.windows.net\\escritoriocentral\\CENTRAL\\LGPD\\06_Evidências_e_Registros\\Exclusoes_Biometria';

const IP_TO_STORE = {
  '192.168.15.151': 'Gávea',
  '192.168.14.151': 'Metro',
  '192.168.12.151': 'Bshop',
  '192.168.0.151':  'Assembleia',
  '192.168.13.151': 'Città',
  '192.168.18.151': 'Ipanema',
  '192.168.16.151': 'Rio Sul',
  '192.168.20.151': 'Tijuca',
  '192.168.10.150': 'Niterói',
};

// ─── PER-IP OPERATION QUEUE ───────────────────────────────────────────────────
// Serializa as sessoes Playwright por IP de relogio (ver clockQueue.js).

// Cooldown entre sessões Playwright consecutivas no mesmo relógio.
// O firmware Henry Hexa ADV esgota o servidor HTTP embarcado após sessões seguidas —
// o checkReachable (5s timeout) começa a falhar com "Relógio offline: timeout".
// 5s de pausa permite ao firmware recuperar antes do próximo job.
const INTER_JOB_COOLDOWN_MS = parseInt(process.env.INTER_JOB_COOLDOWN_MS || '5000');

const clockQueue = new ClockQueue({ cooldownMs: INTER_JOB_COOLDOWN_MS, ipLabels: IP_TO_STORE });

// Reinicio de relogio via rele Shelly (SHELLY_DEVICES no .env). Config invalida
// nao derruba o processo: loga e sobe sem nenhum Shelly.
let _shellyDevices = {};
try {
  _shellyDevices = parseShellyDevices(process.env.SHELLY_DEVICES);
} catch (err) {
  console.error('[dt-clock-proxy] SHELLY_DEVICES invalido, reinicio de relogio desativado:', err.message);
}
const rebootService = createRebootService({ devices: _shellyDevices, queue: clockQueue });

// ─── GLOBAL PLAYWRIGHT SEMAPHORE ─────────────────────────────────────────────
// Limits the TOTAL number of concurrent Chrome/Playwright instances across ALL
// operations (scan + enroll + offboard + card update) to MAX_PW_SLOTS.
// The ClockQueue above serializes per-IP; this semaphore caps the global total.
// Servidor Skill tem 100GB RAM — 4 Chrome simultâneos (~600MB) é trivial.
const MAX_PW_SLOTS = 4;
let _pwSlots = MAX_PW_SLOTS;
const _pwQueue = [];

async function withPlaywrightSlot(fn) {
  if (_pwSlots <= 0) {
    await new Promise(resolve => _pwQueue.push(resolve));
  }
  _pwSlots--;
  try {
    return await fn();
  } finally {
    _pwSlots++;
    if (_pwQueue.length > 0) _pwQueue.shift()();
  }
}

// ─── ASYNC ENROLL JOB STORE ──────────────────────────────────────────────────
// POST /rh/enroll retorna 202 + jobId imediatamente — processa em background.
// GET /rh/enroll/:jobId retorna 202 enquanto roda, 200 com resultado ao terminar.
// Isso evita segurar a conexão HTTP por 60-120s (causa de "socket hang up" via proxy Perl).
const _enrollJobs = {};
let _enrollJobSeq = 0;

function writeLgpdKit(summary) {
  try {
    const safeName = (summary.employeeName || 'DESCONHECIDO')
      .replace(/[\\/:*?"<>|]/g, '_')
      .toUpperCase();
    const safeCpf    = summary.cpf.replace(/[\\/:*?"<>|]/g, '_');
    // Pasta nomeada por NOME_CPF — sem timestamp — para ser idempotente.
    // Segunda execução (re-offboard ou retry parcial) atualiza os arquivos
    // dentro da mesma pasta em vez de criar uma duplicata.
    const folderName = `${safeName}_${safeCpf}`;
    const folderPath = path.join(LGPD_DIR, folderName);

    const isRerun = fs.existsSync(folderPath);
    fs.mkdirSync(folderPath, { recursive: true });
    if (isRerun) {
      console.log(`[LGPD] Pasta já existia — atualizando evidências: ${folderPath}`);
    }

    // log-remocao.json — registro estruturado (sem buffers binários)
    const summaryForJson = {
      ...summary,
      clocks: summary.clocks.map(({ screenshotBuffer, ...rest }) => rest),
    };
    fs.writeFileSync(
      path.join(folderPath, 'log-remocao.json'),
      JSON.stringify(summaryForJson, null, 2),
      'utf8',
    );

    // comprovante.txt — leitura humana para arquivo LGPD
    const dtBR = new Date(summary.timestamp).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const lines = [
      '=================================================',
      '  COMPROVANTE DE EXCLUSÃO DE DADOS BIOMÉTRICOS',
      '  Delírio Tropical — LGPD Art. 15 e 16',
      '=================================================',
      '',
      `Funcionário : ${summary.employeeName || '—'}`,
      `CPF         : ${summary.cpf}`,
      `Data/Hora   : ${dtBR}`,
      `Operador    : ${summary.triggeredBy || 'dashboard'}`,
      '',
      '-------------------------------------------------',
      'RELÓGIOS PROCESSADOS',
      '-------------------------------------------------',
    ];

    for (const c of summary.clocks) {
      const store  = IP_TO_STORE[c.clockIp] || c.clockIp;
      const icon   = c.success && !c.alreadyAbsent ? '✓' : c.alreadyAbsent ? '~' : '✗';
      const status = c.success && !c.alreadyAbsent ? 'Removido com sucesso'
                   : c.alreadyAbsent               ? 'Já ausente (não cadastrado)'
                   :                                  'Falhou';
      lines.push(`${icon} ${store.padEnd(14)} (${c.clockIp}) — ${status}`);
    }

    lines.push(
      '',
      '-------------------------------------------------',
      'RESUMO',
      '-------------------------------------------------',
      `Relógios processados  : ${summary.total}`,
      `Removidos com sucesso : ${summary.removed}`,
      `Já ausentes           : ${summary.alreadyAbsent}`,
      `Falhas                : ${summary.failed}`,
      '',
      '-------------------------------------------------',
      'DECLARAÇÃO',
      '-------------------------------------------------',
      'Os dados biométricos (impressões digitais e',
      'credenciais NFC) do titular identificado acima',
      'foram excluídos dos sistemas de controle de',
      'acesso/ponto da Delírio Tropical Ltda.,',
      'em conformidade com a Lei nº 13.709/2018',
      '(LGPD), Art. 15 e 16.',
      '',
      'Este documento é válido como comprovante de',
      'eliminação de dados pessoais sensíveis.',
      '=================================================',
    );

    fs.writeFileSync(
      path.join(folderPath, 'comprovante.txt'),
      lines.join('\r\n'),
      'utf8',
    );

    // Screenshots por relógio — evidência visual da exclusão (ou ausência)
    let screenshotsSaved = 0;
    for (const c of summary.clocks) {
      if (!c.screenshotBuffer) continue;
      const store     = (IP_TO_STORE[c.clockIp] || c.clockIp).replace(/[\\/:*?"<>|]/g, '_');
      const safeIp    = c.clockIp.replace(/\./g, '-');
      const suffix    = c.success && !c.alreadyAbsent ? 'removido'
                      : c.alreadyAbsent               ? 'ja_ausente'
                      :                                  'falhou';
      const shotName  = `screenshot_${store}_${safeIp}_${suffix}.png`;
      const buf = Buffer.isBuffer(c.screenshotBuffer)
        ? c.screenshotBuffer
        : Buffer.from(c.screenshotBuffer.data ?? c.screenshotBuffer);
      fs.writeFileSync(path.join(folderPath, shotName), buf);
      screenshotsSaved++;
    }

    const explorerPath = path.join(LGPD_EXPLORER_PATH, folderName);
    console.log(`[LGPD] Kit salvo em: ${folderPath} | screenshots: ${screenshotsSaved}/${summary.clocks.length} | UNC: ${explorerPath}`);
    return { lgpdExplorerPath: explorerPath, lgpdExplorerBase: LGPD_EXPLORER_PATH, screenshotsSaved, isRerun };
  } catch (err) {
    console.error(`[LGPD] Erro ao salvar kit: ${err.message}`);
    return { lgpdError: err.message };
  }
}


if (!API_TOKEN || !CLOCK_USER || !CLOCK_PASS) {
  console.error('ERRO: API_TOKEN, CLOCK_USER e CLOCK_PASS sao obrigatorios no .env');
  process.exit(1);
}

app.use(express.json());

// Health check sem autenticação (usado pelo Delirio Manager para checar se o proxy está vivo)
app.get('/health', (req, res) => res.json({ ok: true, service: 'dt-clock-proxy' }));

// Middleware de autenticação Bearer
app.use((req, res, next) => {
  const auth = req.headers['authorization'] || '';
  if (auth !== `Bearer ${API_TOKEN}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

// ─── OFFBOARDING (LGPD Art. 15/16) ──────────────────────────────────────────
// Remove funcionário de um relógio específico
// Body: { cpf, employeeName, triggeredBy }
app.post('/clock/:ip/offboard', async (req, res) => {
  const { ip } = req.params;
  const { cpf, employeeName, triggeredBy } = req.body;

  if (!cpf) return res.status(400).json({ error: 'cpf obrigatório' });

  console.log(`[${new Date().toISOString()}] OFFBOARD ${cpf} (${employeeName}) em ${ip} — por ${triggeredBy}`);

  const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
  const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.deleteEmployee(cpf)));

  console.log(`[${new Date().toISOString()}] OFFBOARD resultado: ${JSON.stringify(result)}`);
  res.json(result);
});

// ─── ONBOARDING ──────────────────────────────────────────────────────────────
// Cadastra funcionário em um relógio específico
// Body: { cpf, name, ref1, ref2, password }
app.post('/clock/:ip/enroll', async (req, res) => {
  const { ip } = req.params;
  const { cpf, name, ref1, ref2, password } = req.body;

  if (!cpf || !name || !ref1) return res.status(400).json({ error: 'cpf, name e ref1 (matrícula) são obrigatórios' });

  console.log(`[${new Date().toISOString()}] ENROLL ${cpf} (${name}) ref1=${ref1} em ${ip}`);

  const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
  const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.enrollEmployee({ cpf, name, ref1, ref2, password })));

  console.log(`[${new Date().toISOString()}] ENROLL resultado: ${JSON.stringify(result)}`);
  res.json(result);
});

// ─── ATUALIZAR CARTÃO ────────────────────────────────────────────────────────
// Atualiza Referência 2 (UID do cartão NFC) de um funcionário
// Body: { cpf, ref2 }
app.put('/clock/:ip/card', async (req, res) => {
  const { ip } = req.params;
  const { cpf, ref2 } = req.body;

  if (!cpf || !ref2) return res.status(400).json({ error: 'cpf e ref2 obrigatórios' });

  const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
  const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.updateCardRef2(cpf, ref2)));

  res.json(result);
});

// ─── LISTAR FUNCIONÁRIOS ─────────────────────────────────────────────────────
// Lista todos os funcionários cadastrados em um relógio
app.get('/clock/:ip/employees', async (req, res) => {
  const { ip } = req.params;

  const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
  const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.listEmployees()));

  res.json(result);
});

// ─── DEBUG — ESTRUTURA REAL DA TABELA ────────────────────────────────────────
// Retorna dados brutos das primeiras 5 linhas para diagnóstico de colunas.
app.get('/clock/:ip/employees/debug', async (req, res) => {
  const { ip } = req.params;
  if (!CLOCK_IPS.includes(ip)) return res.status(400).json({ error: 'IP nao configurado' });
  const henry  = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
  const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.debugListEmployees()));
  res.json(result);
});

// ─── OFFBOARD LGPD — TODOS OS RELÓGIOS ───────────────────────────────────────
// Chamado pelo Delirio Manager (Azure) no desligamento de funcionário.
// Body: { cpf, employeeName, triggeredBy }
app.post('/rh/offboard', async (req, res) => {
  const { cpf, employeeName, triggeredBy } = req.body;

  if (!cpf) return res.status(400).json({ error: 'cpf obrigatorio' });

  if (CLOCK_IPS.length === 0) {
    return res.status(500).json({ error: 'CLOCK_IPS nao configurado no .env do servidor' });
  }

  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] RH OFFBOARD ${cpf} (${employeeName}) em ${CLOCK_IPS.length} relogios — por ${triggeredBy}`);

  const results = [];
  for (const ip of CLOCK_IPS) {
    const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
    const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.deleteEmployee(cpf)));
    results.push({ clockIp: ip, ...result });
    console.log(`[${new Date().toISOString()}] ${ip}: ${result.success ? 'OK' : result.alreadyAbsent ? 'JA_AUSENTE' : 'FALHOU'}`);
  }

  const summary = {
    success:       results.every(r => r.success || r.alreadyAbsent),
    cpf,
    employeeName,
    triggeredBy,
    timestamp,
    clocks:        results,
    total:         results.length,
    removed:       results.filter(r => r.success && !r.alreadyAbsent).length,
    alreadyAbsent: results.filter(r => r.alreadyAbsent).length,
    failed:        results.filter(r => !r.success && !r.alreadyAbsent).length,
  };

  const lgpdResult = writeLgpdKit(summary);
  // Remove screenshotBuffers antes de serializar — os PNGs ficam salvos na pasta LGPD
  const summaryForResponse = {
    ...summary,
    clocks: summary.clocks.map(({ screenshotBuffer, ...rest }) => rest),
  };
  res.json({ ...summaryForResponse, ...lgpdResult });
});

// ─── LGPD INFO ───────────────────────────────────────────────────────────────
// Retorna o caminho UNC da pasta de evidências LGPD (para o Electron abrir no Explorer)
app.get('/rh/lgpd-info', (req, res) => {
  res.json({ explorerPath: LGPD_EXPLORER_PATH });
});

// ─── STATUS DE TODOS OS RELÓGIOS ─────────────────────────────────────────────
// Verifica acessibilidade de cada relógio em paralelo (checkReachable, ~5s)
app.get('/rh/clocks/status', async (req, res) => {
  try {
    if (CLOCK_IPS.length === 0) {
      return res.status(500).json({ error: 'CLOCK_IPS nao configurado no .env' });
    }

    const results = await Promise.all(
      CLOCK_IPS.map(async (ip) => {
        const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
        const check = await henry.checkReachable();
        return { ip, ...check, rebootAvailable: rebootService.isAvailable(ip) };
      })
    );

    res.json({
      total:       results.length,
      reachable:   results.filter(r => r.reachable).length,
      unreachable: results.filter(r => !r.reachable).length,
      clocks:      results,
      armed:       [..._newClockFlags],
      timestamp:   new Date().toISOString(),
    });
  } catch (err) {
    console.error('[/rh/clocks/status]', err.message);
    res.status(500).json({ error: 'Internal server error', detail: err.message });
  }
});

// POST /clock/:ip/mark-new
// Marca um IP para bypass do guard de divergência na próxima leitura de funcionários —
// usar quando o relógio físico foi substituído por um novo (mesmo IP, zerado).
// Flag de um-tiro: some sozinha após a próxima leitura desse IP.
app.post('/clock/:ip/mark-new', (req, res) => {
  const { ip } = req.params;
  if (!CLOCK_IPS.includes(ip)) {
    return res.status(400).json({ error: `IP ${ip} nao esta em CLOCK_IPS` });
  }
  markAsNewClock(_newClockFlags, ip, NEW_CLOCK_FLAGS_FILE);
  console.log(`[dt-clock-proxy] ${ip} marcado como relógio novo — próxima leitura vai ignorar o guard de divergência`);
  res.json({ ok: true, ip });
});

// POST /clock/:ip/reboot
// Reinicia o relogio cortando a energia pelo rele Shelly (religa sozinho apos offSeconds).
// Body: { offSeconds?: 5-60 (padrao 10), triggeredBy?: string }
// Respostas de erro: 400/404 (config), 409 (fila ocupada), 429 (cooldown), 502 (Shelly).
app.post('/clock/:ip/reboot', async (req, res) => {
  const { ip } = req.params;
  if (!CLOCK_IPS.includes(ip)) {
    return res.status(400).json({ error: `IP ${ip} nao esta em CLOCK_IPS` });
  }
  const { offSeconds = 10 } = req.body || {};
  const triggeredBy = sanitizeTriggeredBy((req.body || {}).triggeredBy);
  const store = IP_TO_STORE[ip] || ip;
  try {
    const r = await rebootService.reboot(ip, offSeconds);
    console.log(`[reboot] ${store} ${ip} por ${r.offSeconds}s (${triggeredBy})`);
    res.json({ ok: true, ip, store, ...r });
  } catch (err) {
    const status = err.statusCode || 500;
    console.error(`[reboot] ${store} ${ip} falhou (${status}): ${err.message}${err.detail ? ` — ${err.detail}` : ''}`);
    const body = { error: err.message };
    if (err.retryAfterSec !== undefined) body.retryAfterSec = err.retryAfterSec;
    if (err.detail !== undefined) body.detail = err.detail;
    res.status(status).json(body);
  }
});

// ─── FUNCIONÁRIOS DE TODOS OS RELÓGIOS ───────────────────────────────────────
// Assíncrono: inicia job em background, retorna 202 imediatamente.
// Polling: chamar GET /rh/employees até receber 200 com dados.
// Partial refresh: POST /rh/employees/refresh com { clockIps: [...] } atualiza IPs específicos.
let _empJobState       = 'idle'; // 'idle' | 'running'
let _empCache          = null;   // resultado completo ou { error: msg }
let _empCacheAt        = 0;
let _clockResults      = [];     // dados brutos por relógio — persistidos para partial refresh
let _pendingRefreshIps = null;   // IPs aguardando partial refresh enquanto job está rodando
const EMP_CACHE_TTL    = 10 * 60 * 1000;
const EMP_CACHE_FILE   = path.join(process.cwd(), 'employee-cache.json');

// Flag "relógio novo" — bypass de um-tiro do guard de divergência por IP
const NEW_CLOCK_FLAGS_FILE = path.join(process.cwd(), 'new-clock-flags.json');
let _newClockFlags = loadFlags(NEW_CLOCK_FLAGS_FILE);

// Carrega cache do disco na inicialização — garante que guard tem dados mesmo após restart/deploy
try {
  if (fs.existsSync(EMP_CACHE_FILE)) {
    _clockResults = JSON.parse(fs.readFileSync(EMP_CACHE_FILE, 'utf8'));
    console.log(`[dt-clock-proxy] Cache de funcionários carregado do disco: ${_clockResults.length} relógios`);
  }
} catch (e) {
  console.warn(`[dt-clock-proxy] Falha ao carregar cache do disco: ${e.message}`);
  _clockResults = [];
}


// targetIps: undefined = full refresh (todos CLOCK_IPS); array = partial refresh (só esses IPs)
// Todos os IPs são processados em PARALELO, cada um na sua própria fila.
// Isso reduz o tempo de scan de ~270s (sequencial) para ~30-60s (limitado pelo mais lento).
async function runEmployeesInBackground(targetIps) {
  _empJobState = 'running';

  // Partial refresh: garante que _clockResults terá dados de TODOS os CLOCK_IPS ao final.
  if (targetIps) {
    const cachedIps = new Set(_clockResults.map(r => r.ip));
    const uncached  = CLOCK_IPS.filter(ip => !cachedIps.has(ip) && !targetIps.includes(ip));
    if (uncached.length > 0) targetIps = [...targetIps, ...uncached];
  }

  const ips           = targetIps || CLOCK_IPS;
  const isFullRefresh = !targetIps;

  // Full refresh: remove apenas IPs que saíram do CLOCK_IPS — NÃO limpa todos os dados.
  // Manter _clockResults populado garante que o guard sempre tem uma entrada anterior para comparar,
  // inclusive após restart do processo (dados já foram recarregados do disco na inicialização).
  if (isFullRefresh) {
    _clockResults = _clockResults.filter(r => CLOCK_IPS.includes(r.ip));
  }

  try {
    if (CLOCK_IPS.length === 0) throw new Error('CLOCK_IPS nao configurado no .env');

    // Scan em lotes de 5 IPs por vez. MAX_PW_SLOTS=4 garante no máximo 4 Chrome simultâneos.
    // A ClockQueue garante que operações de usuário aguardam na fila por IP sem bloquear os demais.
    const SCAN_BATCH = 5;
    for (let i = 0; i < ips.length; i += SCAN_BATCH) {
      const batch = ips.slice(i, i + SCAN_BATCH);
      await Promise.allSettled(batch.map(async (ip) => {
        const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);

        // Pré-verifica acessibilidade antes de abrir Playwright (5s timeout via HTTP simples)
        const reach = await henry.checkReachable();
        if (!reach.reachable) {
          console.warn(`[/rh/employees] ${ip}: offline (${reach.error}) — pulando Playwright`);
          const idx = _clockResults.findIndex(r => r.ip === ip);
          if (idx < 0) {
            // Sem dados anteriores — registra a falha normalmente
            _clockResults.push({ ip, success: false, employees: [], total: 0, message: 'Relógio offline' });
          }
          // Com dados anteriores: mantém os dados bons — não sobrescreve com offline temporário
          return;
        }

        console.log(`[${new Date().toISOString()}] Buscando funcionarios de ${ip}...`);
        const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.listEmployees()));

        const idx      = _clockResults.findIndex(r => r.ip === ip);
        // prevEntry agora é sempre _clockResults[idx] — não há mais distinção full/partial.
        // _clockResults é preservado entre scans (nunca limpo) então o guard sempre tem base.
        const prevEntry = idx >= 0 ? _clockResults[idx] : undefined;
        const prevCount = prevEntry?.employees?.length || 0;
        const newCount  = result.employees?.length     || 0;

        // Guard: resultado suspeito = novo count < 50% do count anterior com dados válidos.
        // Cobre tanto lista vazia (firmware bug) quanto fetch parcial (paginação truncada).
        // Bypass de um-tiro: se o IP foi marcado como "relógio novo", aceita a leitura mesmo
        // que caia >50% (troca física de hardware, não glitch de firmware).
        const bypassGuard = isNewClockBypassActive(_newClockFlags, ip);
        const isSuspicious = isSuspiciousReading({
          bypassGuard,
          prevSuccess: prevEntry?.success,
          prevCount,
          newCount,
        });
        if (bypassGuard && result.success) {
          consumeNewClockFlag(_newClockFlags, ip, NEW_CLOCK_FLAGS_FILE);
          console.log(`[/rh/employees] ${ip}: flag "relógio novo" consumida — aceitando ${newCount} funcionário(s) sem checagem de divergência`);
        }

        if (!result.success || isSuspicious) {
          if (isSuspicious && result.success) {
            // Firmware Henry Hexa retorna lista truncada/vazia sob carga pós-Playwright.
            // Aguarda 30s e tenta novamente para obter dado fresco antes de preservar cache.
            console.warn(`[/rh/employees] ${ip}: retornou ${newCount} funcionários (tinha ${prevCount}, <50%) — aguardando 30s e tentando novamente`);
            await new Promise(r => setTimeout(r, 30000));
            try {
              const retry      = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.listEmployees()));
              const retryCount = retry.employees?.length || 0;
              if (retry.success && retryCount >= Math.ceil(prevCount * 0.5)) {
                console.log(`[/rh/employees] ${ip}: retry retornou ${retryCount} funcionários — dado fresco`);
                if (idx >= 0) _clockResults[idx] = { ip, ...retry };
                else          _clockResults.push({ ip, ...retry });
                return;
              }
              console.warn(`[/rh/employees] ${ip}: ainda suspeito após retry (${retryCount}) — mantendo dados anteriores (${prevCount} funcionários)`);
            } catch (retryErr) {
              console.warn(`[/rh/employees] ${ip}: retry falhou (${retryErr.message}) — mantendo dados anteriores`);
            }
          } else {
            // Falha explícita (success:false) com dados anteriores: mantém dados bons.
            // O firmware Henry Hexa fica estressado logo após uma sessão Playwright.
            console.warn(`[/rh/employees] ${ip}: listEmployees falhou (${result.message}) — mantendo dados anteriores (${prevCount} funcionários)`);
          }
          // Preserva dados anteriores (sem alterar _clockResults[idx])
          if (idx < 0 && prevEntry) _clockResults.push({ ...prevEntry });
          return;
        }

        // Resultado normal — atualiza
        if (idx >= 0) _clockResults[idx] = { ip, ...result };
        else          _clockResults.push({ ip, ...result });
      }));
    }

    _empCache   = buildMasterCache(_clockResults, CLOCK_IPS);
    _empCacheAt = Date.now();
    console.log(`[/rh/employees] Job concluído — ${_empCache.total} funcionários, ${_empCache.divergent} divergentes, ${_empCache.incomplete} incompletos`);

    // Persiste _clockResults em disco para sobreviver a restarts/deploys
    try {
      fs.writeFileSync(EMP_CACHE_FILE, JSON.stringify(_clockResults), 'utf8');
    } catch (e) {
      console.warn(`[/rh/employees] Falha ao salvar cache em disco: ${e.message}`);
    }
  } catch (err) {
    console.error('[/rh/employees bg]', err.message);
    _empCache   = { error: err.message };
    _empCacheAt = Date.now();
  } finally {
    _empJobState = 'idle';
    // Se houve partial refresh acumulado durante este job, executa agora
    const pending = _pendingRefreshIps;
    _pendingRefreshIps = null;
    if (pending && pending.length > 0) {
      console.log(`[/rh/employees] Iniciando partial refresh pendente: ${pending.join(', ')}`);
      setTimeout(() => runEmployeesInBackground(pending), 0);
    }
  }
}

// Job state é verificado ANTES do cache para que partial refresh cause polling correto
app.get('/rh/employees', (req, res) => {
  if (_empJobState === 'running') {
    return res.status(202).json({ status: 'running' });
  }
  if (_empCache && !_empCache.error && (Date.now() - _empCacheAt) < EMP_CACHE_TTL) {
    return res.json({ ..._empCache, cached: true });
  }
  runEmployeesInBackground();
  return res.status(202).json({ status: 'started' });
});

// POST /rh/employees/refresh — atualiza leitura de relógios específicos sem descartar os demais
// Body: { clockIps: ["192.168.x.x", ...] }
app.post('/rh/employees/refresh', (req, res) => {
  const { clockIps } = req.body || {};
  if (!clockIps || !Array.isArray(clockIps) || clockIps.length === 0) {
    return res.status(400).json({ error: 'clockIps array obrigatorio' });
  }
  const invalid = clockIps.filter(ip => !CLOCK_IPS.includes(ip));
  if (invalid.length > 0) {
    return res.status(400).json({ error: `IPs nao permitidos: ${invalid.join(', ')}` });
  }
  if (_empJobState === 'running') {
    // Acumula IPs — serão atualizados automaticamente quando o job atual terminar
    _pendingRefreshIps = _pendingRefreshIps
      ? [...new Set([..._pendingRefreshIps, ...clockIps])]
      : [...clockIps];
    return res.status(202).json({ status: 'running', queued: clockIps });
  }
  runEmployeesInBackground(clockIps);
  return res.status(202).json({ status: 'started', clockIps });
});

// ─── CADASTRO EM TODOS OS RELÓGIOS (ASSÍNCRONO) ──────────────────────────────
// Retorna 202 + jobId imediatamente. Processa todos os relógios em paralelo
// (limitado pelo semáforo global — máx 2 Chrome simultâneos).
// Body: { cpf, name, ref1, ref2, password, clockIps? }
app.post('/rh/enroll', (req, res) => {
  const { cpf, name, ref1, ref2, password, clockIps } = req.body;

  if (!cpf || !name || !ref1) {
    return res.status(400).json({ error: 'cpf, name e ref1 (matricula) sao obrigatorios' });
  }

  const targets = clockIps || CLOCK_IPS;
  if (clockIps) {
    const invalid = clockIps.filter(ip => !CLOCK_IPS.includes(ip));
    if (invalid.length > 0) {
      return res.status(400).json({ error: `IPs nao permitidos: ${invalid.join(', ')}` });
    }
  }
  if (targets.length === 0) {
    return res.status(500).json({ error: 'CLOCK_IPS nao configurado e clockIps nao informado' });
  }

  const jobId = `enroll-${Date.now()}-${++_enrollJobSeq}`;
  _enrollJobs[jobId] = { status: 'running', result: null };

  // Processa em background — NÃO aguarda, retorna 202 imediatamente
  ;(async () => {
    const timestamp = new Date().toISOString();
    console.log(`[/rh/enroll] job ${jobId} — ${cpf} (${name}) em ${targets.length} relógio(s)`);

    // Todos os IPs em paralelo — semáforo garante máx 2 Chrome simultâneos
    // checkReachable() dentro da clockQueue.run() garante que a verificação
    // só ocorre quando nenhuma outra sessão Playwright está ativa no mesmo relógio,
    // evitando falsos "offline" por sobrecarga do HTTP server do relógio.
    const settled = await Promise.allSettled(targets.map(async (ip) => {
      const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
      const result = await clockQueue.run(ip, async () => {
        const reach = await henry.checkReachable();
        if (!reach.reachable) {
          console.warn(`[/rh/enroll] ${ip}: offline — pulando`);
          return { clockIp: ip, success: false, offline: true, message: `Relógio offline: ${reach.error || 'sem resposta'}` };
        }
        return await withPlaywrightSlot(() => henry.enrollEmployee({ cpf, name, ref1, ref2, password }));
      });
      return { clockIp: ip, ...result };
    }));

    const results = settled.map((s, i) =>
      s.status === 'fulfilled' ? s.value : { clockIp: targets[i], success: false, message: s.reason?.message || 'Erro interno' }
    );

    _enrollJobs[jobId] = {
      status: 'done',
      result: {
        success:  results.every(r => r.success),
        cpf, name, ref1,
        timestamp,
        clocks:   results,
        total:    results.length,
        enrolled: results.filter(r => r.success).length,
        failed:   results.filter(r => !r.success).length,
      },
    };

    console.log(`[/rh/enroll] job ${jobId} concluído — ${_enrollJobs[jobId].result.enrolled}/${results.length} OK`);
    // Limpa da memória após 10 minutos
    setTimeout(() => { delete _enrollJobs[jobId]; }, 10 * 60 * 1000);
  })().catch(err => {
    console.error(`[/rh/enroll job ${jobId}]`, err.message);
    _enrollJobs[jobId] = { status: 'done', result: { success: false, error: err.message, clocks: [], total: 0, enrolled: 0, failed: 0 } };
  });

  res.status(202).json({ jobId, status: 'running' });
});

// GET /rh/enroll/:jobId — polling de resultado
app.get('/rh/enroll/:jobId', (req, res) => {
  const job = _enrollJobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'Job nao encontrado ou expirado' });
  if (job.status === 'running') return res.status(202).json({ jobId: req.params.jobId, status: 'running' });
  res.json({ jobId: req.params.jobId, status: 'done', ...job.result });
});

// ─── ATUALIZAR CARTÃO EM TODOS OS RELÓGIOS ───────────────────────────────────
// Body: { cpf, ref2, clockIps? }
app.put('/rh/employee', async (req, res) => {
  try {
    const { cpf, ref2, clockIps } = req.body;

    if (!cpf || !ref2) {
      return res.status(400).json({ error: 'cpf e ref2 sao obrigatorios' });
    }

    const targets = clockIps || CLOCK_IPS;
    if (targets.length === 0) {
      return res.status(500).json({ error: 'CLOCK_IPS nao configurado' });
    }

    const timestamp = new Date().toISOString();
    const results = [];
    for (const ip of targets) {
      const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
      const result = await clockQueue.run(ip, () => withPlaywrightSlot(() => henry.updateCardRef2(cpf, ref2)));
      results.push({ clockIp: ip, ...result });
    }

    res.json({
      success: results.every(r => r.success),
      cpf, ref2,
      timestamp,
      clocks:  results,
      total:   results.length,
      updated: results.filter(r => r.success).length,
      failed:  results.filter(r => !r.success).length,
    });
  } catch (err) {
    console.error('[/rh/employee]', err.message);
    res.status(500).json({ error: 'Internal server error', detail: err.message });
  }
});

// ─── BACKFILL RETROATIVO DE AFD (ESPELHO DE PONTO) ───────────────────────────
// Extração histórica via "Eventos > Download de eventos > Filtro por data/hora"
// no próprio Henry Hexa. Pensado pra backfill pontual (ex: período em que a
// leitura ficou atrasada), não é a automação de acompanhamento diário.
// Arquivo salvo como Ponto_{Loja}_{DD-MM-AAAA}_{HH-MM-SS} (timestamp da EXTRAÇÃO,
// mesma convenção da automação anterior), dentro de uma subpasta por mês em
// AFD_BACKFILL_DIR — nunca direto em Processados, pra o André conferir antes.
const AFD_BACKFILL_DIR = process.env.AFD_BACKFILL_DIR || 'Z:\\AFDs\\Retroativo_2026';
const AFD_BACKFILL_JOB_FILE = path.join(process.cwd(), 'afd-backfill-job.json');

const _afdBackfillJobs = {};
let _afdBackfillJobSeq = 0;

function saveAfdBackfillJob(jobId) {
  try {
    fs.writeFileSync(AFD_BACKFILL_JOB_FILE, JSON.stringify({ jobId, ..._afdBackfillJobs[jobId] }), 'utf8');
  } catch (e) {
    console.warn(`[/rh/afd/backfill] Falha ao persistir progresso: ${e.message}`);
  }
}

// Carrega o último job do disco na inicialização — permite consultar progresso
// mesmo que o dashboard reconecte depois de um restart do clock-proxy.
try {
  if (fs.existsSync(AFD_BACKFILL_JOB_FILE)) {
    const loaded = JSON.parse(fs.readFileSync(AFD_BACKFILL_JOB_FILE, 'utf8'));
    if (loaded.jobId) {
      // Um job 'running' persistido não está realmente rodando mais (processo reiniciou).
      if (loaded.status === 'running') loaded.status = 'interrupted';
      _afdBackfillJobs[loaded.jobId] = loaded;
    }
  }
} catch (e) {
  console.warn(`[/rh/afd/backfill] Falha ao carregar progresso do disco: ${e.message}`);
}

// POST /rh/afd/backfill
// Body: { clockIps?: string[], months: [{ year, month }, ...] }
// Retorna 202 + jobId imediatamente. Processa loja por loja (reusa clockQueue +
// semáforo global de Playwright), mês por mês, sequencialmente dentro de cada loja.
app.post('/rh/afd/backfill', (req, res) => {
  const { clockIps, months } = req.body || {};

  if (!Array.isArray(months) || months.length === 0) {
    return res.status(400).json({ error: 'months (array de {year, month}) obrigatorio' });
  }
  const targets = clockIps || CLOCK_IPS;
  if (clockIps) {
    const invalid = clockIps.filter(ip => !CLOCK_IPS.includes(ip));
    if (invalid.length > 0) return res.status(400).json({ error: `IPs nao permitidos: ${invalid.join(', ')}` });
  }
  if (targets.length === 0) return res.status(500).json({ error: 'CLOCK_IPS nao configurado' });

  const alreadyRunning = Object.values(_afdBackfillJobs).some(j => j.status === 'running');
  if (alreadyRunning) return res.status(409).json({ error: 'Já existe um backfill em andamento' });

  const items = [];
  for (const ip of targets) {
    for (const { year, month } of months) {
      items.push({ ip, store: IP_TO_STORE[ip] || ip, year, month, status: 'pending' });
    }
  }

  const jobId = `afd-backfill-${Date.now()}-${++_afdBackfillJobSeq}`;
  _afdBackfillJobs[jobId] = { status: 'running', startedAt: new Date().toISOString(), items };
  saveAfdBackfillJob(jobId);

  ;(async () => {
    try {
      fs.mkdirSync(AFD_BACKFILL_DIR, { recursive: true });
    } catch (e) {
      _afdBackfillJobs[jobId].status = 'done';
      _afdBackfillJobs[jobId].error  = `Nao foi possivel criar pasta de destino: ${e.message}`;
      saveAfdBackfillJob(jobId);
      return;
    }

    for (const ip of targets) {
      const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
      const storeLabel = IP_TO_STORE[ip] || ip;

      for (const { year, month } of months) {
        const item = _afdBackfillJobs[jobId].items.find(
          i => i.ip === ip && i.year === year && i.month === month
        );
        item.status = 'running';
        saveAfdBackfillJob(jobId);

        const { start, end } = monthRangeStrs(year, month);
        const monthDir = path.join(AFD_BACKFILL_DIR, `${year}-${pad2(month)}`);
        try {
          fs.mkdirSync(monthDir, { recursive: true });
          const result = await clockQueue.run(ip, () => withPlaywrightSlot(() =>
            henry.downloadEventsRange({ startStr: start, endStr: end, downloadDir: monthDir })
          ));

          if (result.success) {
            const finalPath = path.join(monthDir, pontoFilename(storeLabel));
            fs.renameSync(result.filePath, finalPath);
            item.filePath = finalPath;
            item.sizeBytes = fs.statSync(finalPath).size;

            // Henry Hexa, quando a janela pedida não tem nenhum evento, às vezes devolve um
            // blob ilegível (visto ao vivo: ~100 bytes, não começa com dígito) em vez de um
            // AFD válido (sempre começa com "0" — linha de cabeçalho NSR). Mantém o arquivo
            // (prova pro André inspecionar) mas sinaliza, não marca como 'done' silencioso.
            const head = fs.readFileSync(finalPath, { encoding: 'utf8', flag: 'r' }).slice(0, 1);
            item.status = looksLikeValidAfd(head) ? 'done' : 'empty';
            if (item.status === 'empty') item.error = 'Relógio devolveu resposta sem dados reconhecíveis pra esse período (pode ser que esse mês não tenha eventos nesse relógio).';
          } else {
            item.status = 'failed';
            item.error = result.message;
          }
        } catch (err) {
          item.status = 'failed';
          item.error = err.message;
        }
        saveAfdBackfillJob(jobId);
      }
    }

    _afdBackfillJobs[jobId].status = 'done';
    _afdBackfillJobs[jobId].finishedAt = new Date().toISOString();
    saveAfdBackfillJob(jobId);
    console.log(`[/rh/afd/backfill] job ${jobId} concluido`);
  })().catch(err => {
    console.error(`[/rh/afd/backfill job ${jobId}]`, err.message);
    _afdBackfillJobs[jobId].status = 'done';
    _afdBackfillJobs[jobId].error  = err.message;
    saveAfdBackfillJob(jobId);
  });

  res.status(202).json({ jobId, status: 'running', total: items.length });
});

// GET /rh/afd/backfill/:jobId — polling de progresso
app.get('/rh/afd/backfill/:jobId', (req, res) => {
  const job = _afdBackfillJobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'Job nao encontrado' });
  res.json({ jobId: req.params.jobId, ...job });
});

// GET /rh/afd/backfill — status do último job (o dashboard não precisa guardar o jobId)
app.get('/rh/afd/backfill', (req, res) => {
  const ids = Object.keys(_afdBackfillJobs);
  if (ids.length === 0) return res.json({ status: 'none' });
  const lastId = ids[ids.length - 1];
  res.json({ jobId: lastId, ..._afdBackfillJobs[lastId] });
});

// POST /rh/afd/backfill/reset — limpa o histórico do backfill retroativo
// (Jun–Nov/2026) da tela "Extração AFD" do dashboard. Pedido do André
// (03/12/2026): a partir de agora o acompanhamento é só a automação diária
// (ver /rh/afd/daily/*) — esse job antigo não precisa mais aparecer. Os
// arquivos já baixados em AFD_BACKFILL_DIR NÃO são apagados por este
// endpoint, só o estado em memória/disco do JOB (o que a tela usa pra
// desenhar a tabela) — não há perda de dado real, é regerável rodando o
// backfill de novo se precisar.
app.post('/rh/afd/backfill/reset', (req, res) => {
  if (Object.values(_afdBackfillJobs).some(j => j.status === 'running')) {
    return res.status(409).json({ error: 'Não dá pra resetar com um backfill em andamento.' });
  }
  for (const id of Object.keys(_afdBackfillJobs)) delete _afdBackfillJobs[id];
  try {
    if (fs.existsSync(AFD_BACKFILL_JOB_FILE)) fs.unlinkSync(AFD_BACKFILL_JOB_FILE);
  } catch (e) {
    return res.status(500).json({ error: `Falha ao apagar o arquivo de job: ${e.message}` });
  }
  res.json({ ok: true });
});

// ─── ACOMPANHAMENTO DIÁRIO DE AFD (02:00) ────────────────────────────────────
// Todo dia às 02:00, baixa o dia ANTERIOR de todas as lojas em AFD_DAILY_DIR.
// Destino é a RAIZ de C:\Linx\AFDs, sem subpasta por dia (pedido do André,
// 21/12/2026): é de lá que o Linx importa; antes caía em AFDs\Diario_2026\<dia>\
// e o RH tinha que copiar na mão. O download vai primeiro pra AFD_DAILY_STAGING_DIR
// e só entra no destino completo e válido (placeDailyAfdFile) — o Linx nunca vê
// arquivo pela metade nem o blob ilegível de dia sem evento.
// Mesma extração do backfill retroativo acima (downloadEventsRange), só que
// por dia e automático. Não existe tabela/banco pra AFD (ver comentário do
// backfill) — log append-only em disco, 1 arquivo JSON por dia em
// AFD_DAILY_LOG_DIR, é suficiente pro volume (9 lojas/dia) e dá pro dashboard
// filtrar por dia e mostrar o que faltou.
const AFD_DAILY_DIR         = process.env.AFD_DAILY_DIR         || 'C:\\Linx\\AFDs';
// Mesmo volume do destino (C:) por padrão → entrada no destino por rename atômico.
const AFD_DAILY_STAGING_DIR = process.env.AFD_DAILY_STAGING_DIR || path.join(process.cwd(), 'afd-daily-staging');
const AFD_DAILY_LOG_DIR = process.env.AFD_DAILY_LOG_DIR || path.join(process.cwd(), 'afd-daily-logs');
// Niterói Plaza (192.168.10.150) voltou a responder em 03/12/2026 (relógio
// inacessível de 05/2026 até então, ver histórico do backfill retroativo,
// 48/48 = 8 relógios × 6 meses) — incluída na automação diária por padrão
// desde então. Env var existe pra excluir de novo se o relógio cair outra vez.
const AFD_DAILY_EXCLUDED_IPS = (process.env.AFD_DAILY_EXCLUDED_IPS || '')
  .split(',').map(ip => ip.trim()).filter(Boolean);

let _afdDailyRunningDate = null; // dateKey do run em andamento, ou null se idle

function afdDailyLogPath(dateKey) {
  return path.join(AFD_DAILY_LOG_DIR, `${dateKey}.json`);
}

// Escrita atômica (.tmp + rename) — evita log corrompido se o processo cair
// no meio da escrita (mesma classe de risco do guard de módulo ausente no
// topo deste arquivo).
function writeAfdDailyLog(dateKey, log) {
  fs.mkdirSync(AFD_DAILY_LOG_DIR, { recursive: true });
  const finalPath = afdDailyLogPath(dateKey);
  const tmpPath   = `${finalPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(log, null, 2), 'utf8');
  fs.renameSync(tmpPath, finalPath);
}

// null se não existe log pra esse dia ainda (ou se o arquivo estiver
// corrompido) — usado só pra reaproveitar os itens de lojas que NÃO fazem
// parte de um re-disparo filtrado (ver onlyIps em runAfdDailyJob).
function readAfdDailyLogSafe(dateKey) {
  try {
    return JSON.parse(fs.readFileSync(afdDailyLogPath(dateKey), 'utf8'));
  } catch (e) {
    return null;
  }
}

// targetDate: Date do dia cujas leituras serão baixadas — NÃO o dia em que a
// automação roda (às 02:00 do dia D ela baixa o dia D-1). Usado pelo cron e
// pelo disparo manual (ex: dias específicos que ficaram pra trás).
//
// onlyIps: lista de IPs pra rodar SÓ essas lojas (ex: André forçando de novo
// só a loja que falhou), em vez do dia inteiro. As lojas de fora de onlyIps
// não são tocadas -- o item delas no log é reaproveitado do log anterior
// desse dia (se existir), nunca sobrescrito com um "não rodou" genérico.
//
// Loja que JÁ tem leitura 'done' nesse dia não é baixada de novo (reaproveita
// o item do log), a não ser com force: o destino agora é a pasta que o Linx
// importa sozinho, e um 2º arquivo do mesmo dia viraria batida em dobro
// (achado 🟠 do code-reviewer, 21/12/2026).
async function runAfdDailyJob(targetDate, { onlyIps, force = false } = {}) {
  const dateKey = formatDateKey(targetDate);
  if (_afdDailyRunningDate) {
    throw new Error(`Já existe uma leitura diária em andamento (${_afdDailyRunningDate})`);
  }
  _afdDailyRunningDate = dateKey;

  const previousLog = readAfdDailyLogSafe(dateKey);
  const log = { date: dateKey, startedAt: new Date().toISOString(), finishedAt: null, items: [] };
  writeAfdDailyLog(dateKey, log); // log parcial já visível enquanto roda

  // try/finally cobrindo a função inteira (achado 🟠 do code-reviewer,
  // 03/12/2026): sem isso, qualquer exceção fora do try interno por relógio
  // (ex: getClockCredentials/HenryHexa lançando no futuro) subia direto pro
  // .catch() do cron/rota, que só loga — _afdDailyRunningDate ficava travado
  // em "em andamento" pra sempre, bloqueando toda leitura futura (manual ou
  // automática) com 409 até reiniciar o processo na mão.
  try {
    try {
      fs.mkdirSync(AFD_DAILY_DIR, { recursive: true });
      fs.mkdirSync(AFD_DAILY_STAGING_DIR, { recursive: true });
    } catch (e) {
      log.error = `Nao foi possivel criar pasta de destino: ${e.message}`;
      return log;
    }

    const { start, end } = dayRangeStrs(targetDate.getFullYear(), targetDate.getMonth() + 1, targetDate.getDate());

    for (const ip of Object.keys(IP_TO_STORE)) {
      const storeLabel = IP_TO_STORE[ip];

      // Exclusão permanente tem prioridade sobre o filtro de onlyIps (achado
      // 🟠 do code-reviewer, 03/12/2026): checar isso ANTES, senão um
      // relógio excluído sem log anterior virava "not_run" em vez de
      // "skipped" -- entrava no banner de "faltou leitura" à toa.
      if (AFD_DAILY_EXCLUDED_IPS.includes(ip)) {
        log.items.push({ ip, store: storeLabel, status: 'skipped', error: 'Fora da automação diária (relógio inacessível ou excluído manualmente).' });
        writeAfdDailyLog(dateKey, log);
        continue;
      }

      if (onlyIps && !onlyIps.includes(ip)) {
        const prevItem = previousLog?.items?.find(i => i.ip === ip);
        log.items.push(prevItem || { ip, store: storeLabel, status: 'not_run', error: 'Não incluído neste disparo (nenhuma leitura anterior registrada pra esse dia).' });
        writeAfdDailyLog(dateKey, log);
        continue;
      }

      const prevDone = previousLog?.items?.find(i => i.ip === ip && i.status === 'done');
      if (prevDone && !force) {
        log.items.push(prevDone);
        writeAfdDailyLog(dateKey, log);
        continue;
      }

      const item = { ip, store: storeLabel, status: 'running' };
      log.items.push(item);
      writeAfdDailyLog(dateKey, log);

      try {
        const henry = new HenryHexa(ip, getClockCredentials(ip).user, getClockCredentials(ip).pass);
        const result = await clockQueue.run(ip, () => withPlaywrightSlot(() =>
          henry.downloadEventsRange({ startStr: start, endStr: end, downloadDir: AFD_DAILY_STAGING_DIR })
        ));

        if (result.success) {
          // Mesmo guard do backfill retroativo (ver comentário ali): relógio
          // pode devolver blob ilegível quando o dia pedido não tem eventos —
          // esse é descartado e não chega na pasta do Linx.
          const placed = placeDailyAfdFile({
            stagedPath: result.filePath,
            destDir:    AFD_DAILY_DIR,
            filename:   pontoFilename(storeLabel),
          });
          item.status = placed.status;
          if (placed.status === 'done') {
            item.filePath  = placed.filePath;
            item.sizeBytes = placed.sizeBytes;
          } else {
            // Resposta "vazia" do Henry Hexa é sempre um blob de ~100 B; confirmado
            // em 21/12/2026 (diag-afd-loja.ps1) que só aparece em dia sem nenhuma
            // batida (ex: Assembleia todo sáb/dom, dias úteis 52-64 batidas).
            item.error = 'Nenhuma batida registrada no relógio nesse dia.';
          }
        } else {
          item.status = 'failed';
          item.error  = result.message;
        }
      } catch (err) {
        item.status = 'failed';
        item.error  = err.message;
      }
      writeAfdDailyLog(dateKey, log);
    }

    console.log(`[afd-daily] ${dateKey} concluido — ${log.items.filter(i => i.status === 'done').length}/${log.items.length} ok`);
    return log;
  } finally {
    log.finishedAt = new Date().toISOString();
    writeAfdDailyLog(dateKey, log);
    _afdDailyRunningDate = null;
  }
}

// POST /rh/afd/daily/run
// Body: { date?: 'AAAA-MM-DD', ips?: string[] } — dia cujas leituras serão
// baixadas (default: ontem, uso normal do cron) e, opcionalmente, só os IPs
// listados em `ips` (ex: André forçando de novo só a loja que faltou, sem
// re-rodar o dia inteiro). Sem `ips`, roda todas as lojas (comportamento
// original).
app.post('/rh/afd/daily/run', (req, res) => {
  const { date, ips, force } = req.body || {};
  if (force !== undefined && typeof force !== 'boolean') {
    return res.status(400).json({ error: 'force, se enviado, precisa ser true/false' });
  }
  let onlyIps;
  if (ips !== undefined) {
    if (!Array.isArray(ips) || ips.length === 0) {
      return res.status(400).json({ error: 'ips, se enviado, precisa ser uma lista não vazia' });
    }
    const unknown = ips.filter(ip => !Object.prototype.hasOwnProperty.call(IP_TO_STORE, ip));
    if (unknown.length > 0) {
      return res.status(400).json({ error: `ip(s) desconhecido(s): ${unknown.join(', ')}` });
    }
    onlyIps = ips;
  }
  let targetDate;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date precisa estar no formato AAAA-MM-DD' });
    targetDate = parseDateKey(date);
    // new Date(ano,mes,dia) normaliza silenciosamente dia de calendário
    // inválido (ex: 2026-02-31 vira 03/03/2026) -- achado 🟡 do
    // code-reviewer: sem este check o disparo manual rodava/mostrava um dia
    // diferente do que o operador pediu, sem avisar.
    if (formatDateKey(targetDate) !== date) {
      return res.status(400).json({ error: 'date não é um dia de calendário válido' });
    }
  } else {
    targetDate = new Date();
    targetDate.setDate(targetDate.getDate() - 1);
  }

  if (_afdDailyRunningDate) {
    return res.status(409).json({ error: `Já existe uma leitura diária em andamento (${_afdDailyRunningDate})` });
  }

  const dateKey = formatDateKey(targetDate);
  res.status(202).json({ status: 'running', date: dateKey, ips: onlyIps || null });
  runAfdDailyJob(targetDate, { onlyIps, force: force === true }).catch(err => console.error(`[afd-daily] erro no job de ${dateKey}:`, err.message));
});

// GET /rh/afd/daily/log?date=AAAA-MM-DD — log de um dia específico
// GET /rh/afd/daily/log (sem date)       — lista as datas com log disponível
app.get('/rh/afd/daily/log', (req, res) => {
  const { date } = req.query;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date precisa estar no formato AAAA-MM-DD' });
    try {
      res.json(JSON.parse(fs.readFileSync(afdDailyLogPath(date), 'utf8')));
    } catch (e) {
      res.status(404).json({ date, status: 'not_run', error: 'Nenhuma leitura diária registrada pra esse dia.' });
    }
    return;
  }
  try {
    const dates = fs.readdirSync(AFD_DAILY_LOG_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace(/\.json$/, ''))
      .sort().reverse();
    res.json({ dates });
  } catch (e) {
    res.json({ dates: [] });
  }
});

// Cron 02:00 — baixa o dia anterior de todas as lojas. `timezone` fixa
// America/Sao_Paulo explicitamente (não assume o fuso do host/VM).
// AFD_DAILY_CRON_DISABLED=true desliga só o agendamento automático, sem tirar
// os endpoints de disparo manual/consulta de log.
if (process.env.AFD_DAILY_CRON_DISABLED !== 'true') {
  cron.schedule('0 2 * * *', () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    console.log(`[afd-daily] cron disparado — baixando ${formatDateKey(yesterday)}`);
    runAfdDailyJob(yesterday).catch(err => console.error('[afd-daily] erro no cron:', err.message));
  }, { timezone: 'America/Sao_Paulo' });
}

// ─── DEPLOY REMOTO ───────────────────────────────────────────────────────────
// Recebe arquivos como base64, salva em disco e reinicia o processo.
// Body: { files: { "server.js": "<base64>", "henry-hexa.js": "<base64>" } }
app.post('/deploy', (req, res) => {
  const { files } = req.body;
  if (!files || typeof files !== 'object') {
    return res.status(400).json({ error: 'files obrigatorio' });
  }

  const ALLOWED = new Set(['server.js', 'henry-hexa.js', 'utils.js']);
  const TARGET  = process.cwd();
  const results = {};

  for (const [name, b64] of Object.entries(files)) {
    if (!ALLOWED.has(name)) {
      results[name] = { ok: false, error: 'arquivo nao permitido' };
      continue;
    }
    try {
      fs.writeFileSync(path.join(TARGET, name), Buffer.from(b64, 'base64'));
      results[name] = { ok: true };
    } catch (e) {
      results[name] = { ok: false, error: e.message };
    }
  }

  const written = Object.values(results).filter(r => r.ok).length;
  if (written === 0) {
    return res.status(400).json({ success: false, error: 'Nenhum arquivo permitido foi escrito', files: results });
  }
  const failed = Object.values(results).some(r => !r.ok);
  if (failed) {
    return res.status(500).json({ success: false, files: results });
  }

  res.json({ success: true, files: results, message: 'Reiniciando em 2s...' });

  // PM2 reinicia automaticamente quando o processo sai — mais confiável que spawn PowerShell
  setTimeout(() => process.exit(0), 2000);
});

// Escuta em todas as interfaces para ser acessível via LAN/VPN pelo backend Azure
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[dt-clock-proxy] Rodando em 0.0.0.0:${PORT}`);
  console.log(`[dt-clock-proxy] Relogios configurados: ${CLOCK_IPS.length > 0 ? CLOCK_IPS.join(', ') : 'NENHUM — configure CLOCK_IPS no .env'}`);
});
