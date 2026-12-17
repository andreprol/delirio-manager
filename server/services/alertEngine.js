'use strict';

const path       = require('path');
const fs         = require('fs');
const nodemailer = require('nodemailer');
const db         = require('../db-pg');
const { broadcast } = require('./websocket');
const { getBiosGuide } = require('./wolBiosGuide');
const leaderElection = require('./leaderElection');
const { planWol } = require('./wolRelay');

const CHECK_INTERVAL_MS = 30 * 1000;
const OFFLINE_ALERT_COOLDOWN_MS = 30 * 60 * 1000; // 30 min entre alertas offline por máquina
const cpuAlertStart = new Map();
const offlineAlertCooldown = new Map(); // machineId → timestamp do último alerta offline
const drAlertCooldown      = new Map();
const DR_COOLDOWN_MS       = 6 * 60 * 60 * 1000; // 6h
let timer;

function loadConfig() {
  try {
    const cfgPath = path.join(__dirname, '..', 'config.json');
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return { alerts: { email: { enabled: false }, teams: { enabled: false } } };
  }
}

// Master switch da topbar (botão 🔔/🔕). Antes só suprimia o email/Teams de
// máquina offline — agora é o interruptor global de TODA notificação
// (dashboard, email, Teams). Detecção e automações (WoL, DR, restart) não
// passam por aqui e continuam rodando com o flag desligado.
function alertsEnabled() {
  return loadConfig().alerts?.offlineEnabled !== false;
}

function start() {
  timer = setInterval(() => { checkAll().catch(e => console.error('[AlertEngine] checkAll erro:', e.message)); }, CHECK_INTERVAL_MS);
  console.log('[AlertEngine] Iniciado (intervalo: 30s, threshold offline: 90s)');
}

function stop() {
  if (timer) clearInterval(timer);
}

async function checkDRBackups() {
  const cfg = loadConfig();
  const alertAfterHours = cfg.dr?.alert_after_hours || 24;
  const threshold = new Date(Date.now() - alertAfterHours * 60 * 60 * 1000).toISOString();
  const due = await db.getMachinesDRDue(threshold);

  for (const machine of due) {
    const now       = Date.now();
    const lastAlert = drAlertCooldown.get(machine.id) || 0;
    if ((now - lastAlert) < DR_COOLDOWN_MS) continue;

    drAlertCooldown.set(machine.id, now);
    const displayName = machine.display_name || machine.hostname;
    const location    = machine.location || 'Sem localidade';
    const hoursAgo    = machine.dr_last_ok
      ? Math.round((now - new Date(machine.dr_last_ok).getTime()) / 3600000)
      : null;
    const msg = hoursAgo
      ? `${displayName}: backup DR atrasado (último há ${hoursAgo}h)`
      : `${displayName}: backup DR nunca realizado`;

    await fireAlert(machine.id, 'dr_overdue', msg);
    sendDROverdueEmail(displayName, location, hoursAgo, machine.dr_last_ok);
    console.log(`[AlertEngine] DR overdue: ${machine.id}`);
  }
}

async function sendDROverdueEmail(displayName, location, hoursAgo, lastOkISO) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.email;
  if (!cfg?.enabled || !cfg.to?.length) return;

  const transporter = nodemailer.createTransport({
    host: cfg.smtp_host, port: cfg.smtp_port,
    secure: cfg.smtp_port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
  });

  const when = lastOkISO
    ? `há ${hoursAgo}h (${new Date(lastOkISO).toLocaleString('pt-BR')})`
    : 'nunca';

  try {
    await transporter.sendMail({
      from:    `"Delirio Manager" <${cfg.user}>`,
      to:      cfg.to.join(', '),
      subject: `⚠️ Backup DR Atrasado: ${displayName}`,
      html: `
        <h2 style="color:#f59e0b">⚠️ Backup DR Atrasado</h2>
        <p><strong>Máquina:</strong> ${displayName}</p>
        <p><strong>Localidade:</strong> ${location}</p>
        <p><strong>Último backup OK:</strong> ${when}</p>
        <p>Verifique o status do Veeam Agent nesta máquina no Dashboard.</p>
        <hr><p style="color:#888;font-size:12px">Delirio Manager — Bare Metal Recovery</p>
      `,
    });
    console.log(`[AlertEngine] Email DR overdue enviado: ${displayName}`);
  } catch (err) {
    console.error('[AlertEngine] Falha email DR overdue:', err.message);
  }
}

async function checkAll() {
  if (!leaderElection.isLeader()) return;

  await checkOffline();
  await checkMetricThresholds();
  await checkWolTests();
  await checkWolAutoTests();
  await checkAutoWake();
  await checkDRBackups();
}

function maybeSendOfflineNotification(machineId, displayName, location, lastSeen, lastMetrics) {
  const now        = Date.now();
  const lastAlert  = offlineAlertCooldown.get(machineId) || 0;
  const inCooldown = (now - lastAlert) < OFFLINE_ALERT_COOLDOWN_MS;

  if (!alertsEnabled()) {
    console.log(`[AlertEngine] Offline: ${machineId} (alertas desabilitados)`);
    return;
  }
  if (inCooldown) {
    console.log(`[AlertEngine] Offline: ${machineId} (email/Teams suprimido — cooldown 30min)`);
    return;
  }
  offlineAlertCooldown.set(machineId, now);
  sendOfflineEmail(displayName, location, lastSeen, lastMetrics);
  sendOfflineTeams(displayName, location, lastSeen, lastMetrics);
  console.log(`[AlertEngine] Offline: ${machineId}`);
}

// Detecta maquinas que pararam de enviar heartbeat
async function checkOffline() {
  const threshold = new Date(Date.now() - 90 * 1000).toISOString();
  const stale     = await db.getMachinesStale(threshold);

  for (const machine of stale) {
    await db.setMachineStatus(machine.id, 'offline');
    await db.addEvent(machine.id, 'offline', 'Sem heartbeat por mais de 5 minutos');

    let lastMetrics = null;
    try {
      const raw = await db.getMetrics(machine.id, 1);
      if (raw.length > 0) lastMetrics = raw[raw.length - 1];
    } catch {}

    const displayName = machine.display_name || machine.hostname;
    const location    = machine.location || 'Sem localidade';

    broadcast('machine:offline', {
      machineId:   machine.id,
      displayName,
      location,
      lastSeen:    machine.last_seen,
      onlineSince: machine.online_since,
      lastMetrics,
    });

    maybeSendOfflineNotification(machine.id, displayName, location, machine.last_seen, lastMetrics);

    await fireAlert(machine.id, 'offline', `${displayName} ficou offline`);
  }
}

// Chamado quando a máquina volta online — reseta cooldown para que
// uma nova queda gere alerta imediato, sem esperar os 30 min
function clearOfflineCooldown(machineId) {
  offlineAlertCooldown.delete(machineId);
}

async function checkCpuAlerts(machineId, displayName, m, alerts) {
  const key = `${machineId}:cpu`;
  for (const rule of alerts) {
    if (m.cpuPct >= rule.threshold) {
      if (!cpuAlertStart.has(key)) cpuAlertStart.set(key, Date.now());
      const elapsed = (Date.now() - cpuAlertStart.get(key)) / 60000;
      if (elapsed >= rule.duration_mins) {
        await fireAlert(machineId, 'cpu_high',
          `${displayName}: CPU em ${m.cpuPct}% por ${Math.round(elapsed)}min`);
        cpuAlertStart.delete(key);
      }
    } else {
      cpuAlertStart.delete(key);
    }
  }
}

async function checkTempAlerts(machineId, displayName, m, alerts) {
  for (const rule of alerts) {
    if (m.cpuTempC > 0 && m.cpuTempC >= rule.threshold) {
      await fireAlert(machineId, 'temp_high',
        `${displayName}: Temperatura CPU em ${m.cpuTempC}C`);
    }
  }
}

async function checkDiskAlerts(machineId, displayName, m, alerts) {
  for (const rule of alerts) {
    if (m.diskFreeGB > 0 && m.diskFreeGB <= rule.threshold) {
      await fireAlert(machineId, 'disk_low',
        `${displayName}: Disco livre: ${m.diskFreeGB}GB`);
    }
  }
}

// Verifica limiares de CPU, temperatura e disco
async function checkMetricThresholds() {
  const machines = await db.getAllMachines();

  for (const machine of machines) {
    if (machine.status !== 'online' || !machine.last_metrics) continue;

    let m;
    try { m = JSON.parse(machine.last_metrics); } catch { continue; }

    const displayName = machine.display_name || machine.id;
    const allAlerts   = await db.getAlerts(machine.id);

    await checkCpuAlerts(machine.id, displayName, m,
      allAlerts.filter(a => a.enabled && a.type === 'cpu_high'));
    await checkTempAlerts(machine.id, displayName, m,
      allAlerts.filter(a => a.enabled && a.type === 'temp_high'));
    await checkDiskAlerts(machine.id, displayName, m,
      allAlerts.filter(a => a.enabled && a.type === 'disk_low'));
  }
}

async function checkWolTests() {
  const timeout = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const machines = await db.getMachinesWolTesting(timeout);

  for (const machine of machines) {
    const displayName = machine.display_name || machine.hostname;
    const location    = machine.location || 'Sem localidade';

    if (machine.status === 'online') {
      await db.setWolStatus(machine.id, 'wol_confirmed');
      await fireAlert(machine.id, 'wol_confirmed',
        `${displayName}: WoL confirmado! Máquina ligou via magic packet.`);
      console.log(`[WoL] Confirmado: ${machine.id}`);
    } else {
      await db.setWolStatus(machine.id, 'bios_needed');
      const guide = getBiosGuide(machine.motherboard);
      sendWolBiosAlert(machine, displayName, location, guide);
      console.log(`[WoL] BIOS needed: ${machine.id} (${guide.manufacturer})`);
    }
  }
}

async function checkAutoWake() {
  const cfg = loadConfig();
  if (!cfg.autoWake?.enabled) return;

  const cutoff      = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const allMachines = await db.getAllMachines();
  const candidates  = await db.getMachinesOfflineForWake(cutoff);

  for (const machine of candidates) {
    const plan = planWol(machine, allMachines);
    if (!plan) {
      console.log(`[AutoWake] Sem relay para ${machine.id} em ${machine.location}`);
      continue;
    }

    const relay      = plan.relay;
    const now        = new Date().toISOString();
    const offlineMin = Math.round((Date.now() - new Date(machine.last_seen).getTime()) / 60000);
    const name       = machine.display_name || machine.hostname;
    const location   = machine.location || 'Sem localidade';

    const wolParams = { mac: machine.mac, targetId: machine.id };
    if (plan.broadcast) wolParams.broadcast = plan.broadcast;
    await db.createCommand(relay.id, 'wol', wolParams);
    await db.setWolStatus(machine.id, 'wol_auto_testing', now);
    await db.addEvent(machine.id, 'auto_wake_sent', `Auto-Wake: magic packet enviado via ${relay.display_name || relay.hostname}`);

    await fireAlert(machine.id, 'auto_wake',
      `Auto-Wake: enviando magic packet para ${name} (offline há ${offlineMin} min)`);

    sendAutoWakeEmail(name, location, offlineMin);
    sendAutoWakeTeams(name, location, offlineMin);

    console.log(`[AutoWake] Magic packet enviado para ${machine.id} via relay ${relay.id}`);
  }
}

async function checkWolAutoTests() {
  const timeout  = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const machines = await db.getMachinesAutoWolTesting(timeout);

  for (const machine of machines) {
    const name     = machine.display_name || machine.hostname;
    const location = machine.location || 'Sem localidade';

    if (machine.status === 'online') {
      await db.setWolStatus(machine.id, 'wol_confirmed');
      await db.addEvent(machine.id, 'auto_wake_success', 'Máquina ligada automaticamente com sucesso');
      await fireAlert(machine.id, 'auto_wake_success',
        `✅ ${name}: ligada automaticamente com sucesso!`);
      sendAutoWakeResultEmail(name, location, true);
      sendAutoWakeResultTeams(name, location, true);
      console.log(`[AutoWake] Sucesso: ${machine.id}`);
    } else {
      await db.setWolStatus(machine.id, 'wol_confirmed');
      await db.addEvent(machine.id, 'auto_wake_failed', 'Auto-Wake: sem resposta em 3 min');
      await fireAlert(machine.id, 'auto_wake_failed',
        `⚠️ ${name}: Auto-Wake falhou — sem resposta em 3 min`);
      sendAutoWakeResultEmail(name, location, false);
      sendAutoWakeResultTeams(name, location, false);
      console.log(`[AutoWake] Falhou: ${machine.id}`);
    }
  }
}

async function sendWolBiosAlert(machine, displayName, location, guide) {
  const subject = `⚠️ WoL — Configurar BIOS: ${displayName}`;

  fireAlert(machine.id, 'wol_bios_needed',
    `${displayName}: WoL falhou — configurar BIOS (${guide.manufacturer} ${guide.model})`);

  await sendWolBiosEmail(subject, displayName, location, guide);
  await sendWolBiosTeams(displayName, location, guide);
}

async function sendWolBiosEmail(subject, displayName, location, guide) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.email;
  if (!cfg?.enabled || !cfg.to?.length) return;

  const transporter = nodemailer.createTransport({
    host:   cfg.smtp_host,
    port:   cfg.smtp_port,
    secure: cfg.smtp_port === 465,
    auth:   { user: cfg.user, pass: cfg.pass },
  });

  try {
    await transporter.sendMail({
      from:    `"Delirio Manager" <${cfg.user}>`,
      to:      cfg.to.join(', '),
      subject,
      html: `
        <h2 style="color:#f59e0b">⚠️ Wake-on-LAN — Configuração de BIOS Necessária</h2>
        <p><strong>Máquina:</strong> ${displayName}</p>
        <p><strong>Localidade:</strong> ${location}</p>
        <p><strong>Placa-mãe:</strong> ${guide.manufacturer} — ${guide.model}</p>
        <hr>
        <p>O <strong>driver Windows</strong> está corretamente configurado, mas a máquina não respondeu ao magic packet.</p>
        <p>É necessário habilitar Wake-on-LAN na BIOS:</p>
        <div style="background:#1e1e1e;color:#fff;padding:12px;border-radius:6px;font-family:monospace">
          ${guide.path}
        </div>
        ${guide.note ? `<p style="color:#888"><em>Obs: ${guide.note}</em></p>` : ''}
        <hr>
        <p style="color:#888;font-size:12px">Delirio Manager — Sistema de Monitoramento</p>
      `,
    });
    console.log(`[AlertEngine] Email WoL BIOS enviado: ${displayName}`);
  } catch (err) {
    console.error('[AlertEngine] Falha email WoL BIOS:', err.message);
  }
}

async function sendWolBiosTeams(displayName, location, guide) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.teams;
  if (!cfg?.enabled || !cfg.webhook_url) return;

  const facts = [
    { title: 'Máquina',      value: displayName },
    { title: 'Localidade',   value: location },
    { title: 'Placa-mãe',    value: `${guide.manufacturer} — ${guide.model}` },
    { title: 'Caminho BIOS', value: guide.path },
  ];
  if (guide.note) facts.push({ title: 'Obs', value: guide.note });

  const body = {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text: '⚠️ WoL — Configurar BIOS', weight: 'Bolder', size: 'Medium', color: 'Warning' },
          { type: 'FactSet', facts },
        ],
      },
    }],
  };

  try {
    await fetch(cfg.webhook_url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    console.log(`[AlertEngine] Teams WoL BIOS enviado: ${displayName}`);
  } catch (err) {
    console.error('[AlertEngine] Falha Teams WoL BIOS:', err.message);
  }
}

async function sendAutoWakeEmail(name, location, offlineMin) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.email;
  if (!cfg?.enabled || !cfg.to?.length) return;

  const transporter = nodemailer.createTransport({
    host: cfg.smtp_host, port: cfg.smtp_port,
    secure: cfg.smtp_port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
  });

  try {
    await transporter.sendMail({
      from:    `"Delirio Manager" <${cfg.user}>`,
      to:      cfg.to.join(', '),
      subject: `🔄 Auto-Wake iniciado: ${name}`,
      html: `
        <h2 style="color:#3b82f6">🔄 Auto-Wake Iniciado</h2>
        <p><strong>Máquina:</strong> ${name}</p>
        <p><strong>Localidade:</strong> ${location}</p>
        <p><strong>Offline há:</strong> ${offlineMin} minutos</p>
        <p>Magic packet enviado automaticamente.</p>
        <hr><p style="color:#888;font-size:12px">Delirio Manager — Auto-Wake</p>
      `,
    });
  } catch (err) {
    console.error('[AutoWake] Falha email init:', err.message);
  }
}

function buildAutoWakeResultMailContent(name, location, success) {
  const icon   = success ? '✅' : '⚠️';
  const color  = success ? '#22c55e' : '#f59e0b';
  const status = success ? 'Ligada com sucesso' : 'Falhou — sem resposta em 3 min';
  const label  = success ? 'Concluído' : 'Falhou';
  const okFail = success ? 'OK' : 'Falhou';
  return {
    subject: `${icon} Auto-Wake ${okFail}: ${name}`,
    html: `
        <h2 style="color:${color}">${icon} Auto-Wake ${label}</h2>
        <p><strong>Máquina:</strong> ${name}</p>
        <p><strong>Localidade:</strong> ${location}</p>
        <p><strong>Resultado:</strong> ${status}</p>
        <hr><p style="color:#888;font-size:12px">Delirio Manager — Auto-Wake</p>
      `,
  };
}

async function sendAutoWakeResultEmail(name, location, success) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.email;
  if (!cfg?.enabled || !cfg.to?.length) return;

  const transporter = nodemailer.createTransport({
    host: cfg.smtp_host, port: cfg.smtp_port,
    secure: cfg.smtp_port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
  });

  const { subject, html } = buildAutoWakeResultMailContent(name, location, success);

  try {
    await transporter.sendMail({
      from: `"Delirio Manager" <${cfg.user}>`,
      to:   cfg.to.join(', '),
      subject,
      html,
    });
  } catch (err) {
    console.error('[AutoWake] Falha email result:', err.message);
  }
}

async function sendAutoWakeTeams(name, location, offlineMin) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.teams;
  if (!cfg?.enabled || !cfg.webhook_url) return;

  const body = {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        type: 'AdaptiveCard', version: '1.4',
        body: [
          { type: 'TextBlock', text: '🔄 Auto-Wake Iniciado', weight: 'Bolder', size: 'Medium', color: 'Accent' },
          { type: 'FactSet', facts: [
            { title: 'Máquina',    value: name },
            { title: 'Localidade', value: location },
            { title: 'Offline há', value: `${offlineMin} minutos` },
          ]},
        ],
      },
    }],
  };

  try {
    await fetch(cfg.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error('[AutoWake] Falha Teams init:', err.message);
  }
}

async function sendAutoWakeResultTeams(name, location, success) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.teams;
  if (!cfg?.enabled || !cfg.webhook_url) return;

  const body = {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        type: 'AdaptiveCard', version: '1.4',
        body: [
          {
            type: 'TextBlock',
            text: success ? '✅ Auto-Wake Concluído' : '⚠️ Auto-Wake Falhou',
            weight: 'Bolder', size: 'Medium',
            color: success ? 'Good' : 'Warning',
          },
          { type: 'FactSet', facts: [
            { title: 'Máquina',    value: name },
            { title: 'Localidade', value: location },
            { title: 'Resultado',  value: success ? 'Ligada com sucesso' : 'Sem resposta em 3 min' },
          ]},
        ],
      },
    }],
  };

  try {
    await fetch(cfg.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error('[AutoWake] Falha Teams result:', err.message);
  }
}

function formatMetricsText(m) {
  if (!m) return 'Métricas não disponíveis';
  const ram = m.ram_total_mb > 0
    ? `${Math.round((1 - m.ram_free_mb / m.ram_total_mb) * 100)}%`
    : 'N/D';
  const cpu  = m.cpu_pct    != null ? `${m.cpu_pct}%`                  : 'N/D';
  const temp = m.cpu_temp_c  > 0    ? `${Math.round(m.cpu_temp_c)}°C`  : 'N/D';
  const sala = m.room_temp_c > 0    ? `${Math.round(m.room_temp_c)}°C` : 'N/D';
  return `CPU: ${cpu} | RAM: ${ram} | Temp CPU: ${temp} | Temp Sala: ${sala}`;
}

async function sendOfflineEmail(displayName, location, lastSeen, lastMetrics) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.email;
  if (!cfg?.enabled || !cfg.to?.length) return;

  const transporter = nodemailer.createTransport({
    host:   cfg.smtp_host,
    port:   cfg.smtp_port,
    secure: cfg.smtp_port === 465,
    auth:   { user: cfg.user, pass: cfg.pass },
  });

  const when    = lastSeen ? new Date(lastSeen).toLocaleString('pt-BR') : 'desconhecido';
  const metrics = formatMetricsText(lastMetrics);

  try {
    await transporter.sendMail({
      from:    `"Delirio Manager" <${cfg.user}>`,
      to:      cfg.to.join(', '),
      subject: `🔴 Máquina Offline: ${displayName}`,
      html: `
        <h2 style="color:#ef4444">🔴 Máquina Offline</h2>
        <p><strong>Máquina:</strong> ${displayName}</p>
        <p><strong>Localidade:</strong> ${location}</p>
        <p><strong>Último contato:</strong> ${when}</p>
        <hr>
        <p><strong>Último estado de saúde:</strong><br>${metrics}</p>
        <hr>
        <p style="color:#888;font-size:12px">Delirio Manager — Sistema de Monitoramento</p>
      `,
    });
    console.log(`[AlertEngine] Email enviado para offline: ${displayName}`);
  } catch (err) {
    console.error('[AlertEngine] Falha ao enviar email:', err.message);
  }
}

async function sendOfflineTeams(displayName, location, lastSeen, lastMetrics) {
  if (!alertsEnabled()) return;
  const cfg = loadConfig().alerts?.teams;
  if (!cfg?.enabled || !cfg.webhook_url) return;

  const when    = lastSeen ? new Date(lastSeen).toLocaleString('pt-BR') : 'desconhecido';
  const metrics = formatMetricsText(lastMetrics);

  const body = {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text: '🔴 Máquina Offline', weight: 'Bolder', size: 'Medium', color: 'Attention' },
          { type: 'FactSet', facts: [
            { title: 'Máquina',        value: displayName },
            { title: 'Localidade',     value: location    },
            { title: 'Último contato', value: when        },
            { title: 'Saúde',          value: metrics     },
          ]},
        ],
      },
    }],
  };

  try {
    // Node.js 22+ has native fetch
    await fetch(cfg.webhook_url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    console.log(`[AlertEngine] Teams webhook enviado para offline: ${displayName}`);
  } catch (err) {
    console.error('[AlertEngine] Falha Teams webhook:', err.message);
  }
}

async function fireAlert(machineId, type, message) {
  if (!alertsEnabled()) return;
  broadcast('alert', { machineId, type, message, ts: new Date().toISOString() });
  await db.addEvent(machineId, `alert_${type}`, message);
  console.log(`[Alert] ${type} | ${machineId}: ${message}`);
}

module.exports = { start, stop, checkAll, clearOfflineCooldown };
