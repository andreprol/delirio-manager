'use strict';

// Escolha do relay de Wake-on-LAN: mesmo grupo (location) E alguma /24 em
// comum entre os IPs de LAN correntes do relay e do alvo. Evita escolher um PC que fisicamente esta em outra LAN
// (ex.: PC de casa), onde o magic packet nao chega.

const db            = require('../db-pg');
const { broadcast } = require('./websocket');

class WolError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'WolError';
    this.code = code;
  }
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIPv4(ip) {
  const m = IPV4_RE.exec(String(ip || '').trim());
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every(o => o <= 255) ? octets : null;
}

function sameSubnet24(ipA, ipB) {
  const a = parseIPv4(ipA);
  const b = parseIPv4(ipB);
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

// IPs fora de LAN: VPN/CGNAT (100.64.0.0/10, ex. Tailscale) e link-local
// (169.254/16). Dois PCs nessas faixas nao estao na mesma rede fisica.
function isLanIpv4(ip) {
  const o = parseIPv4(ip);
  if (!o) return false;
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return false;
  if (o[0] === 169 && o[1] === 254) return false;
  return true;
}

// IPs IPv4 correntes segundo a ultima metrica (ips). ip_interno nunca e
// substituido depois de privado (routes/agent.js selectNewIp), entao um PC que
// mudou de rede manteria o IP antigo. Devolve null se nao houver lista utilizavel.
function currentIpv4s(machine) {
  let lm = machine.last_metrics;
  if (typeof lm === 'string') {
    try { lm = JSON.parse(lm); } catch { return null; }
  }
  // Em producao last_metrics.ips vem como string JSON (coluna TEXT em metrics.ips).
  let raw = lm ? lm.ips : null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  const ips = Array.isArray(raw) ? raw.filter(isLanIpv4) : [];
  return ips.length > 0 ? ips : null;
}

// IPs de LAN do PC: os correntes da ultima metrica; sem eles, o ip_interno.
function lanIpv4s(machine) {
  const current = currentIpv4s(machine);
  if (current) return current;
  return isLanIpv4(machine.ip_interno) ? [machine.ip_interno] : [];
}

function sharesSubnet(relay, target) {
  const targetIps = lanIpv4s(target);
  return lanIpv4s(relay).some(r => targetIps.some(t => sameSubnet24(r, t)));
}

// O alvo pode vir sem last_metrics (getMachineById, getMachinesOfflineForWake):
// nesse caso usa a linha da lista (getAllMachines), que traz a ultima metrica.
function withMetrics(target, machines) {
  if (target.last_metrics != null) return target;
  const row = (machines || []).find(m => m.id === target.id);
  return row && row.last_metrics != null ? { ...target, last_metrics: row.last_metrics } : target;
}

function pickWolRelay(target, machines) {
  if (!target) return null;
  const t = withMetrics(target, machines);
  return (machines || []).find(m =>
    m.id !== t.id &&
    m.status === 'online' &&
    m.location === t.location &&
    sharesSubnet(m, t)
  ) || null;
}

async function markWolTesting(relay, targetId) {
  const now = new Date().toISOString();
  await db.setWolStatus(targetId, 'testing', now);
  await db.addEvent(targetId, 'wol_testing', `WoL iniciado via relay ${relay.id}`);
  const target = await db.getMachineById(targetId);
  if (target) {
    broadcast('machine:update', {
      machineId:   targetId,
      displayName: target.display_name || target.hostname,
      status:      target.status || 'offline',
      lastSeen:    target.last_seen,
      wolStatus:   'testing',
      motherboard: target.motherboard,
    });
  }
  console.log(`[WoL] Teste iniciado para ${targetId} via relay ${relay.id} às ${now}`);
}

async function wakeMachine(targetId) {
  const target = await db.getMachineById(targetId);
  if (!target) throw new WolError('NOT_FOUND', 'Maquina nao encontrada');
  if (target.status === 'online') throw new WolError('ALREADY_ONLINE', 'Maquina ja esta ligada');
  if (!target.mac) throw new WolError('NO_MAC', 'Maquina sem MAC cadastrado');
  const machines = await db.getAllMachines();
  if (lanIpv4s(withMetrics(target, machines)).length === 0) {
    throw new WolError('NO_TARGET_IP', 'Maquina sem IP interno conhecido');
  }

  const relay = pickWolRelay(target, machines);
  if (!relay) throw new WolError('NO_RELAY', 'Nenhuma maquina online na mesma rede para enviar o WoL');

  const commandId = await db.createCommand(relay.id, 'wol', { mac: target.mac, targetId });
  await markWolTesting(relay, targetId);
  return { commandId, relayId: relay.id };
}

module.exports = { sameSubnet24, pickWolRelay, wakeMachine, markWolTesting, WolError };
