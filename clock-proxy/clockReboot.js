// Reinicio de relogio de ponto cortando a energia via rele Shelly.
// Logica separada do server.js (monolito sem export) para ser testavel.
'use strict';

const { createShellyClient } = require('./shelly');

// Le o env SHELLY_DEVICES: JSON { "<ip do relogio>": { host, realm, ha1 } }.
// Vazio/ausente -> {}. Invalido -> lanca (o chamador loga e segue com {}).
function parseShellyDevices(jsonString) {
  if (!jsonString || !String(jsonString).trim()) return {};
  let obj;
  try {
    obj = JSON.parse(jsonString);
  } catch (err) {
    throw new Error(`SHELLY_DEVICES nao e um JSON valido: ${err.message}`);
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('SHELLY_DEVICES deve ser um objeto { "<ip do relogio>": { host, realm, ha1 } }');
  }
  for (const [ip, dev] of Object.entries(obj)) {
    for (const campo of ['host', 'realm', 'ha1']) {
      if (!dev || typeof dev[campo] !== 'string' || !dev[campo]) {
        throw new Error(`SHELLY_DEVICES[${ip}] sem o campo "${campo}"`);
      }
    }
  }
  return obj;
}

function httpError(statusCode, message, extra) {
  return Object.assign(new Error(message), { statusCode }, extra);
}

function createRebootService({ devices, queue, clientFactory = createShellyClient, now = Date.now, cooldownMs = 300000 }) {
  const lastOk = new Map(); // ip -> timestamp do ultimo reinicio bem-sucedido

  function isAvailable(ip) {
    return Object.prototype.hasOwnProperty.call(devices, ip);
  }

  async function reboot(ip, offSeconds = 10) {
    if (!Number.isInteger(offSeconds) || offSeconds < 5 || offSeconds > 60) {
      throw httpError(400, 'offSeconds deve ser um inteiro entre 5 e 60');
    }
    if (!isAvailable(ip)) {
      throw httpError(404, `Relogio ${ip} nao tem Shelly configurado`);
    }
    const client = clientFactory(devices[ip]);
    // Cooldown checado DENTRO da fila: dois cliques simultaneos serializam e o
    // segundo ja enxerga o reinicio do primeiro.
    const result = await queue.run(ip, async () => {
      const last = lastOk.get(ip);
      if (last !== undefined && now() - last < cooldownMs) {
        const retryAfterSec = Math.ceil((cooldownMs - (now() - last)) / 1000);
        throw httpError(429, `Relogio ${ip} reiniciado ha pouco, aguarde ${retryAfterSec}s`, { retryAfterSec });
      }
      try {
        const r = await client.rpc('Switch.Set', { id: 0, on: false, toggle_after: offSeconds });
        lastOk.set(ip, now());
        return r;
      } catch (err) {
        throw httpError(502, 'Shelly nao respondeu ou recusou o comando', { detail: err.message });
      }
    });
    return { wasOn: !!(result && result.was_on), offSeconds, at: new Date(now()).toISOString() };
  }

  return { isAvailable, reboot };
}

module.exports = { parseShellyDevices, createRebootService };
