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

// Allow-list: so IP privado RFC1918 (10/8, 172.16/12, 192.168/16) conta como
// LAN. VPN/CGNAT (100.64/10, Radmin 26.x, Hamachi 25.x), link-local e publicos
// nao indicam a mesma rede fisica.
function isLanIpv4(ip) {
  const o = parseIPv4(ip);
  if (!o) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  return o[0] === 192 && o[1] === 168;
}

// Lista crua de IPs da ultima metrica (como o agente enviou, sem filtro).
// Em producao last_metrics.ips vem como string JSON (coluna TEXT em metrics.ips).
function rawIps(machine) {
  let lm = machine.last_metrics;
  if (typeof lm === 'string') {
    try { lm = JSON.parse(lm); } catch { return null; }
  }
  let raw = lm ? lm.ips : null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  return Array.isArray(raw) && raw.length > 0 ? raw : null;
}

// IPs IPv4 correntes segundo a ultima metrica (ips). ip_interno nunca e
// substituido depois de privado (routes/agent.js selectNewIp), entao um PC que
// mudou de rede manteria o IP antigo. Devolve null se nao houver lista utilizavel.
function currentIpv4s(machine) {
  const ips = (rawIps(machine) || []).filter(isLanIpv4);
  return ips.length > 0 ? ips : null;
}

// IPs de LAN do PC: os correntes da ultima metrica; sem eles, o ip_interno.
function lanIpv4s(machine) {
  const current = currentIpv4s(machine);
  if (current) return current;
  return isLanIpv4(machine.ip_interno) ? [machine.ip_interno] : [];
}

// Primeiro IP como o agente o enviou: e a placa que localBroadcast() usa.
function rawFirstIp(machine) {
  const raw = rawIps(machine);
  return raw ? raw[0] : machine.ip_interno;
}

// O alvo pode vir sem last_metrics (getMachineById, getMachinesOfflineForWake):
// nesse caso usa a linha da lista (getAllMachines), que traz a ultima metrica.
function withMetrics(target, machines) {
  if (target.last_metrics != null) return target;
  const row = (machines || []).find(m => m.id === target.id);
  return row && row.last_metrics != null ? { ...target, last_metrics: row.last_metrics } : target;
}

// Pontua o relay: 2 = /24 em comum com a placa principal do alvo, 1 = com outra
// placa do alvo, 0 = nenhuma. matchedIp e o IP do relay que casou.
function scoreRelay(relay, targetIps) {
  const relayIps = lanIpv4s(relay);
  const primary = relayIps.find(r => sameSubnet24(r, targetIps[0]));
  if (primary) return { score: 2, matchedIp: primary };
  const other = relayIps.find(r => targetIps.some(t => sameSubnet24(r, t)));
  return other ? { score: 1, matchedIp: other } : { score: 0, matchedIp: null };
}

// PC que fica na casa de alguem, embora esteja no grupo do escritorio: marcado
// com machines.subnet = 'domestica' (PUT /api/machines/:id). A /24 nao basta,
// porque duas casas podem ter a mesma faixa de fabrica do roteador (192.168.0.x).
const HOME_NETWORK = 'domestica';

function isHomeNetwork(machine) {
  const mark = String((machine && machine.subnet) || '');
  return mark.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase() === HOME_NETWORK;
}

function isCandidate(m, t) {
  return m.id !== t.id && m.status === 'online' && m.location === t.location && !isHomeNetwork(m);
}

function bestRelay(t, machines, targetIps) {
  let best = null;
  for (const m of machines || []) {
    if (!isCandidate(m, t)) continue;
    const { score, matchedIp } = scoreRelay(m, targetIps);
    if (score > 0 && (!best || score > best.score)) best = { relay: m, score, matchedIp };
  }
  return best;
}

function planWol(target, machines) {
  if (!target || isHomeNetwork(target)) return null;
  const t = withMetrics(target, machines);
  const targetIps = lanIpv4s(t);
  const best = targetIps.length > 0 ? bestRelay(t, machines, targetIps) : null;
  if (!best) return null;
  const bcast = best.matchedIp === rawFirstIp(best.relay)
    ? null
    : `${best.matchedIp.split('.').slice(0, 3).join('.')}.255`;
  return { relay: best.relay, broadcast: bcast };
}

function pickWolRelay(target, machines) {
  const plan = planWol(target, machines);
  return plan ? plan.relay : null;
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
  if (isHomeNetwork(target)) throw new WolError('HOME_NETWORK', 'Maquina em rede domestica');
  if (!target.mac) throw new WolError('NO_MAC', 'Maquina sem MAC cadastrado');
  const machines = await db.getAllMachines();
  if (lanIpv4s(withMetrics(target, machines)).length === 0) {
    throw new WolError('NO_TARGET_IP', 'Maquina sem IP de rede local conhecido');
  }

  const plan = planWol(target, machines);
  if (!plan) throw new WolError('NO_RELAY', 'Nenhuma maquina online na mesma rede para enviar o WoL');
  const { relay } = plan;

  const params = { mac: target.mac, targetId };
  if (plan.broadcast) params.broadcast = plan.broadcast;
  const commandId = await db.createCommand(relay.id, 'wol', params);
  await markWolTesting(relay, targetId);
  return { commandId, relayId: relay.id };
}

module.exports = { sameSubnet24, planWol, pickWolRelay, wakeMachine, markWolTesting, isHomeNetwork, WolError };
