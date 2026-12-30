'use strict';

const path    = require('path');
const fs      = require('fs');
const express = require('express');
const { asyncHandler } = require('./middleware/asyncHandler');

const zamakService    = require('./services/zamak');

const agentRoutes     = require('./routes/agent');
const machineRoutes   = require('./routes/machines');
const alertRoutes     = require('./routes/alerts');
const updateRoutes    = require('./routes/update');
const groupRoutes     = require('./routes/groups');
const winEventsRoutes = require('./routes/winEvents');
const insightRoutes   = require('./routes/insights');
const reportRoutes    = require('./routes/reports');
const settingsRoutes  = require('./routes/settings');
const rhRoutes        = require('./routes/rh');
const alohaRoutes     = require('./routes/aloha');
const drRoutes        = require('./routes/dr');
const relatorioRoutes = require('./routes/relatorio');
const zamakRoutes     = require('./routes/zamak');
const adminRoutes     = require('./routes/admin');
const watchlistRoutes = require('./routes/watchlist');
const activityRoutes  = require('./routes/activity');
const liveRoutes      = require('./routes/live');
const pontoRemotoRoutes = require('./routes/pontoRemoto');
const meuPcRoutes = require('./routes/meuPc');
const healthzRoutes    = require('./routes/healthz');
const ipBlockRoutes    = require('./routes/ipBlock');
const installCommandsRoutes = require('./routes/installCommands');

const { findDashboardInstaller } = require('./services/dashboardInstaller');

const logger  = require('./services/logger');
const VERSION = '1.0.0';

const app = express();

app.use(express.json({ limit: '5mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  // X-Admin-Secret (Acesso Remoto/watchlist, adminAuth.js) e X-Internal-Key
  // (internalAuth.js) faltavam aqui -- achado 12/11/2026: dashboard/src/api.js
  // já manda os dois de origens de browser (ex: dev mode, localhost:5173),
  // e sem entrar na allow-list o preflight recusa a requisição real ANTES
  // dela sair ("Request header field x-admin-secret is not allowed by
  // Access-Control-Allow-Headers"), aparecendo no cliente só como "Failed
  // to fetch" -- sem nenhum detalhe do motivo real.
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Agent-Version,X-Admin-Secret,X-Internal-Key');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ── Request logger ────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (req.path !== '/health') {
    logger.info(`${req.method} ${req.path}`, { ip: req.ip });
  }
  next();
});

// ── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', asyncHandler(async (req, res) => {
  const { getPool } = require('./db-pg');
  const pool = getPool();

  const { rows: [machines] } = await pool.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'online'  THEN 1 ELSE 0 END) AS online,
      SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END) AS offline
    FROM machines
  `);

  const { rows: [alertRow] } = await pool.query('SELECT COUNT(*) AS c FROM alerts WHERE enabled = 1');
  const alertRulesEnabled = Number(alertRow.c);

  const { rows: [cmdRow] } = await pool.query("SELECT COUNT(*) AS c FROM commands WHERE status = 'pending'");
  const pendingCommands = Number(cmdRow.c);

  const mem = process.memoryUsage();
  const uptimeSec = Math.round(process.uptime());

  res.json({
    status:   'ok',
    version:  VERSION,
    uptime:   uptimeSec,
    uptimeHuman: logger.formatUptime(uptimeSec),
    machines: {
      total:   Number(machines.total)   || 0,
      online:  Number(machines.online)  || 0,
      offline: Number(machines.offline) || 0,
    },
    alertRulesEnabled,
    pendingCommands,
    memory: {
      heapUsedMB: Math.round(mem.heapUsed  / 1024 / 1024),
      rssMB:      Math.round(mem.rss       / 1024 / 1024),
    },
    timestamp: new Date().toISOString(),
  });
}));

// ── Status integrações ────────────────────────────────────────────────────────
app.get('/api/status/integrations', asyncHandler(async (req, res) => {
  const { getIntegrationsStatus } = require('./db-pg');
  const { isMsGraphConfigured } = require('./services/nfce-mailer');
  const { isWhatsappConfigured } = require('./services/nfce-whatsapp');
  const status = await getIntegrationsStatus();
  status.zamak.syncing = zamakService.isSyncing();
  status.msGraph  = { configured: isMsGraphConfigured() };
  status.whatsapp = { configured: isWhatsappConfigured() };
  res.json(status);
}));

// ── Diagnóstico de medições horárias ─────────────────────────────────────────
// GET /api/metrics/hourly/status — mostra leituras 24h + última medição por máquina
app.get('/api/metrics/hourly/status', asyncHandler(async (req, res) => {
  const { getHourlyMetricsDiag } = require('./db-pg');
  const rows = await getHourlyMetricsDiag();
  const now = Math.floor(Date.now() / 1000);
  const result = rows.map(r => ({
    id:            r.id,
    hostname:      r.hostname,
    location:      r.location,
    status:        r.status,
    agentVersion:  r.agent_version || '?',
    lastHourlyAt:  r.last_hourly_at || null,
    lastSnapshotAgoMin: r.last_snapshot_ts
      ? Math.round((now - r.last_snapshot_ts) / 60)
      : null,
    readings24h:   r.readings_24h,
    coverage:      `${Math.round(r.readings_24h / 24 * 100)}%`,
  }));
  const noReadings = result.filter(r => r.readings24h === 0).length;
  res.json({ total: result.length, noReadings, machines: result });
}));

// ── Rotas ─────────────────────────────────────────────────────────────────────
app.use('/api',           agentRoutes);
app.use('/api',           winEventsRoutes);
app.use('/api/machines',  machineRoutes);
app.use('/api/alerts',    alertRoutes);
app.use('/api/update',    updateRoutes);
app.use('/api/groups',    groupRoutes);
app.use('/api/insights',  insightRoutes);
app.use('/api/reports',   reportRoutes);
app.use('/api/settings',  settingsRoutes);
app.use('/api/rh',        rhRoutes);
app.use('/api/aloha',     alohaRoutes);
app.use('/api/dr',        drRoutes);
app.use('/api/relatorio', relatorioRoutes);
app.use('/api/zamak',     zamakRoutes);
app.use('/api/admin',     adminRoutes);
app.use('/api/healthz',   healthzRoutes);
app.use('/api/install-commands', installCommandsRoutes);

if (process.env.FEATURE_LIVE_ACCESS === 'true') {
  // Ingestão do companion (agente, uma máquina por vez) — auth por token de
  // agente (agentAuthNoLimit), trust boundary diferente das duas de baixo.
  app.use('/api',           activityRoutes);
  // Controle administrativo (dashboard) — auth por X-Admin-Secret (adminAuth).
  app.use('/api/watchlist', watchlistRoutes);
  app.use('/api/live',      liveRoutes);
}

if (process.env.FEATURE_PONTO_REMOTO === 'true') {
  // Ponto remoto (REP-P/REP-A) — grupo específico de funcionários, fora do
  // fluxo dos relógios Henry Hexa físicos. Login/clock-in usam sessão própria
  // de funcionário (employeeAuth); rotas /admin/* usam X-Admin-Secret (adminAuth).
  app.use('/api/ponto-remoto', pontoRemotoRoutes);
}

if (process.env.FEATURE_MEU_PC === 'true') {
  // Pagina "PC do Escritorio": link pessoal (Bearer) liga/reinicia uma unica
  // maquina; rotas /admin/* usam X-Admin-Secret (adminAuth).
  app.use('/api/meu-pc', meuPcRoutes);
  // Pagina estatica (sem build step); o token vai no hash (#t=...), nunca no servidor.
  app.use('/meu-pc', express.static(path.join(__dirname, 'meu-pc-web')));
}

if (process.env.FEATURE_IP_BLOCK === 'true') {
  // Bloqueio de IPs — mexe em firewall de produção das 10 lojas (pfSense),
  // flag desligada por padrão até validar em staging/canário (ver CLAUDE.md
  // "Feature Flags — Convenção de Desenvolvimento").
  app.use('/api/ip-block', ipBlockRoutes);
}

// ── Arquivos estáticos ────────────────────────────────────────────────────────
const PUBLIC_DIR = path.join(__dirname, 'public');

const DASHBOARD_UPDATES_DIR = path.join(PUBLIC_DIR, 'dashboard-updates');
fs.mkdirSync(DASHBOARD_UPDATES_DIR, { recursive: true });
app.use('/dashboard-updates', express.static(DASHBOARD_UPDATES_DIR));

const DOWNLOADS_DIR = path.join(PUBLIC_DIR, 'downloads');
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
app.use('/downloads', express.static(DOWNLOADS_DIR));

const RELATORIOS_DIR = path.join(__dirname, '..', 'downloads', 'relatorios');
fs.mkdirSync(RELATORIOS_DIR, { recursive: true });
try { fs.chmodSync(path.join(__dirname, '..', 'downloads'), 0o777); } catch (_) {}
try { fs.chmodSync(RELATORIOS_DIR, 0o777); } catch (_) {}
app.use('/downloads/relatorios', express.static(RELATORIOS_DIR));

const RELATORIO_PHOTOS_DIR = path.join(PUBLIC_DIR, 'relatorio-photos');
fs.mkdirSync(RELATORIO_PHOTOS_DIR, { recursive: true });
try { fs.chmodSync(RELATORIO_PHOTOS_DIR, 0o777); } catch (_) {}
app.use('/relatorio-photos', express.static(RELATORIO_PHOTOS_DIR));

if (process.env.FEATURE_PONTO_REMOTO === 'true') {
  // Página do funcionário (login + bater ponto) — estática, sem build step.
  // Fora de PUBLIC_DIR de propósito: server/public/ é só artefato de runtime
  // (.gitignore inteiro), isso aqui é código-fonte e precisa ir no deploy.
  app.use('/ponto-remoto', express.static(path.join(__dirname, 'ponto-remoto-web')));
}

app.get('/downloads/dashboard', (req, res) => {
  try {
    const installer = findDashboardInstaller(DASHBOARD_UPDATES_DIR);
    if (!installer) return res.status(404).json({ error: 'Installer nao encontrado' });
    res.download(path.join(DASHBOARD_UPDATES_DIR, installer));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/install.ps1', (req, res) => {
  const serverUrl = `https://${req.hostname}`;
  const script = `
$Servidor    = "${serverUrl}"
$InstallDir  = "C:\\Program Files\\DelirioAgent"
$ExePath     = "$InstallDir\\delirio-agent.exe"
$DownloadUrl = "$Servidor/downloads/delirio-agent.exe"
$ServiceName = "DelirioAgent"

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Step([int]$n, [int]$total, [string]$msg) { Write-Host "[$n/$total] $msg" -ForegroundColor Yellow }
function Write-Detail([string]$msg) { Write-Host "      $msg" -ForegroundColor Gray }
function Write-OK([string]$msg)     { Write-Host "      OK: $msg" -ForegroundColor Green }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "ERRO: Execute como Administrador (clique direito -> Executar como administrador)." -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "╔══════════════════════════════════════════════════════╗" -ForegroundColor Cyan
Write-Host "║       DELIRIO MANAGER AGENT — Instalação             ║" -ForegroundColor Cyan
Write-Host "╚══════════════════════════════════════════════════════╝" -ForegroundColor Cyan
Write-Host ""
Write-Host "  Servidor   : $Servidor"
Write-Host "  Diretório  : $InstallDir"
Write-Host "  Computador : $env:COMPUTERNAME"
Write-Host ""

Write-Step 1 5 "Verificando conectividade com o servidor..."
try {
    $h = Invoke-WebRequest -Uri "$Servidor/health" -UseBasicParsing -TimeoutSec 10 -ErrorAction Stop
    Write-OK "Servidor acessível (HTTP $($h.StatusCode))"
} catch {
    Write-Host "ERRO: Servidor inacessível: $Servidor/health" -ForegroundColor Red
    exit 1
}

Write-Step 2 5 "Verificando serviço existente..."
$svcExistente = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($svcExistente) {
    Write-Detail "Parando serviço (status: $($svcExistente.Status))..."
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Name "delirio-agent" -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
    }
    Stop-Process -Name "delirio-agent" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
    Write-OK "Serviço parado"
} else {
    Write-OK "Instalação nova (sem serviço anterior)"
}

Write-Step 3 5 "Baixando delirio-agent.exe..."
if (-not (Test-Path $InstallDir)) { New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null }
try {
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $ExePath -UseBasicParsing -TimeoutSec 120
    $mb = [math]::Round((Get-Item $ExePath).Length / 1MB, 1)
    Write-OK "Download concluido ($mb MB)"
} catch {
    Write-Host "ERRO: Falha ao baixar o agente: $_" -ForegroundColor Red
    exit 1
}

Write-Step 4 5 "Configurando e instalando serviço..."
& $ExePath -server $Servidor
& $ExePath -install
Write-OK "Serviço instalado e iniciado"

Write-Step 5 5 "Verificando instalação..."
Start-Sleep -Seconds 4
$svcFinal = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue

if ($svcFinal -and $svcFinal.Status -eq "Running") {
    $proc = Get-Process -Name "delirio-agent" -ErrorAction SilentlyContinue
    $ram  = if ($proc) { "$([math]::Round($proc.WorkingSet64/1MB,1))MB" } else { "N/D" }
    $ver  = (& $ExePath -version 2>&1) -replace "DelirioAgent v",""
    Write-Host ""
    Write-Host "╔══════════════════════════════════════════════════════╗" -ForegroundColor Green
    Write-Host "║   INSTALACAO CONCLUIDA COM SUCESSO                   ║" -ForegroundColor Green
    Write-Host "╚══════════════════════════════════════════════════════╝" -ForegroundColor Green
    Write-Host ""
    Write-Host "  Versão     : $ver"
    Write-Host "  Computador : $env:COMPUTERNAME"
    Write-Host "  Serviço    : $ServiceName (RUNNING)"
    Write-Host "  RAM atual  : $ram"
    Write-Host "  Log        : $InstallDir\\logs\\agent.log"
    Write-Host ""
    Write-Host "  O agente aparecera online no dashboard em < 60 segundos." -ForegroundColor Cyan
    Write-Host "  Dashboard  : $Servidor" -ForegroundColor Cyan
    Write-Host ""
} else {
    $status = if ($svcFinal) { $svcFinal.Status } else { "NAO ENCONTRADO" }
    Write-Host "ERRO: Servico nao subiu (status: $status)" -ForegroundColor Red
    Write-Host "Log: Get-Content '$InstallDir\\logs\\agent.log' -Tail 30"
    exit 1
}
`.trimStart();

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="install.ps1"');
  res.send(script);
});

app.get('/downloads/lhm.zip', (req, res) => {
  const zipPath = path.join(PUBLIC_DIR, 'lhm.zip');
  if (!fs.existsSync(zipPath)) {
    return res.status(404).json({ error: 'lhm.zip nao encontrado na pasta public/' });
  }
  res.download(zipPath, 'lhm.zip');
});

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: 'Rota nao encontrada' });
});

// ── Erro global ───────────────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  logger.error(err.message, { path: req.path, stack: err.stack?.split('\n')[1]?.trim() });
  res.status(500).json({ error: 'Erro interno do servidor' });
});

module.exports = app;
