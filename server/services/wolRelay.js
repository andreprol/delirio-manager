'use strict';

// Escolha do relay de Wake-on-LAN: mesmo grupo (location) E mesma /24 do
// ip_interno do alvo. Evita escolher um PC que fisicamente esta em outra LAN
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

// IPs IPv4 correntes do relay segundo a ultima metrica (ips). ip_interno nunca
// e substituido depois de privado (routes/agent.js selectNewIp), entao um PC que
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
  const ips = Array.isArray(raw) ? raw.filter(ip => parseIPv4(ip)) : [];
  return ips.length > 0 ? ips : null;
}

function relayInSubnet(relay, target) {
  const current = currentIpv4s(relay);
  if (current) return current.some(ip => sameSubnet24(ip, target.ip_interno));
  return sameSubnet24(relay.ip_interno, target.ip_interno);
}

function pickWolRelay(target, machines) {
  if (!target) return null;
  return (machines || []).find(m =>
    m.id !== target.id &&
    m.status === 'online' &&
    m.location === target.location &&
    relayInSubnet(m, target)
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
  if (!parseIPv4(target.ip_interno)) throw new WolError('NO_TARGET_IP', 'Maquina sem IP interno conhecido');

  const relay = pickWolRelay(target, await db.getAllMachines());
  if (!relay) throw new WolError('NO_RELAY', 'Nenhuma maquina online na mesma rede para enviar o WoL');

  const commandId = await db.createCommand(relay.id, 'wol', { mac: target.mac, targetId });
  await markWolTesting(relay, targetId);
  return { commandId, relayId: relay.id };
}

module.exports = { sameSubnet24, pickWolRelay, wakeMachine, markWolTesting, WolError };
