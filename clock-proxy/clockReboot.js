// Reinicio de relogio de ponto cortando a energia via rele Shelly.
// Logica separada do server.js (monolito sem export) para ser testavel.
'use strict';

const { createShellyClient } = require('./shelly');

const HA1_RE  = /^[0-9a-f]{64}$/i;
const HOST_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/;

// host do Shelly: IPv4 com porta opcional ("192.168.15.200" ou "192.168.15.200:8080").
function isValidShellyHost(host) {
  const m = HOST_RE.exec(host);
  if (!m) return false;
  if (m.slice(1, 5).some((octeto) => Number(octeto) > 255)) return false;
  if (m[5] !== undefined && (Number(m[5]) < 1 || Number(m[5]) > 65535)) return false;
  return true;
}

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
      if (!dev || typeof dev[campo] !== 'string' || !dev[campo].trim()) {
        throw new Error(`SHELLY_DEVICES[${ip}] sem o campo "${campo}"`);
      }
    }
    if (!isValidShellyHost(dev.host)) {
      throw new Error(`SHELLY_DEVICES[${ip}]: host "${dev.host}" invalido (esperado IPv4, com porta opcional)`);
    }
    // Valor do ha1 nao vai pra mensagem: e derivado da senha do Shelly.
    if (!HA1_RE.test(dev.ha1)) {
      throw new Error(`SHELLY_DEVICES[${ip}]: ha1 invalido (esperado SHA-256 em hex, 64 caracteres)`);
    }
  }
  return obj;
}

function httpError(statusCode, message, extra) {
  return Object.assign(new Error(message), { statusCode }, extra);
}

// triggeredBy vem do corpo da requisicao e vai pro log: tira quebra de linha e
// qualquer caractere fora de [letra/numero/_ .@-] (evita log forjado) e limita o tamanho.
function sanitizeTriggeredBy(value) {
  if (value === undefined || value === null) return 'desconhecido';
  return String(value).replace(/[^\w .@-]/g, '').slice(0, 64) || 'desconhecido';
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createRebootService({
  devices, queue, clientFactory = createShellyClient, now = Date.now, cooldownMs = 300000,
  queueWaitMs = 60000, // espera maxima na fila do IP antes de desistir com 409
  bootWaitMs = 90000,  // tempo do relogio subir depois de religado
  sleep = defaultSleep,
}) {
  const lastOk = new Map(); // ip -> timestamp do ultimo reinicio (ou corte possivel)

  function isAvailable(ip) {
    return Object.prototype.hasOwnProperty.call(devices, ip);
  }

  // Segura a fila do IP ate o relogio voltar: leitura AFD/enroll que chegar depois
  // do corte espera em vez de bater num relogio desligado. Nao e aguardado (nao
  // segura a resposta) e nunca pode virar unhandled rejection.
  function holdQueueUntilBoot(ip, offSeconds) {
    Promise.resolve()
      .then(() => queue.run(ip, () => sleep(offSeconds * 1000 + bootWaitMs)))
      .catch((err) => console.error(`[reboot] ${ip}: falha na espera pos-reinicio: ${err.message}`));
  }

  // Marca o cooldown e segura a fila: usado quando o corte ocorreu (ou pode ter ocorrido).
  function registerCut(ip, offSeconds) {
    lastOk.set(ip, now());
    holdQueueUntilBoot(ip, offSeconds);
  }

  // Erro 429 se o IP ainda esta no cooldown de um reinicio anterior; senao null.
  function cooldownError(ip) {
    const last = lastOk.get(ip);
    if (last === undefined || now() - last >= cooldownMs) return null;
    const retryAfterSec = Math.ceil((cooldownMs - (now() - last)) / 1000);
    return httpError(429, `Relogio ${ip} reiniciado ha pouco, aguarde ${retryAfterSec}s`, { retryAfterSec });
  }

  async function reboot(ip, offSeconds = 10) {
    if (!Number.isInteger(offSeconds) || offSeconds < 5 || offSeconds > 60) {
      throw httpError(400, 'offSeconds deve ser um inteiro entre 5 e 60');
    }
    if (!isAvailable(ip)) {
      throw httpError(404, `Relogio ${ip} nao tem Shelly configurado`);
    }
    // Cooldown checado ANTES da fila: depois de um corte a fila fica presa ~100 s
    // esperando o relogio voltar, e sem isso o 2o clique esperava 60 s e levava 409.
    const early = cooldownError(ip);
    if (early) throw early;
    const client = clientFactory(devices[ip]);
    let started = false;
    let cancelled = false; // desistiu por tempo de fila: o job NAO pode cortar depois
    // E de novo DENTRO da fila: dois cliques simultaneos serializam e o
    // segundo ja enxerga o reinicio do primeiro.
    const job = queue.run(ip, async () => {
      if (cancelled) return null;
      started = true;
      const inQueue = cooldownError(ip);
      if (inQueue) throw inQueue;
      try {
        const r = await client.rpc('Switch.Set', { id: 0, on: false, toggle_after: offSeconds });
        registerCut(ip, offSeconds);
        return r;
      } catch (err) {
        if (err.timeout) {
          // Timeout e ambiguo: o Shelly pode ter cortado e so a resposta se perdeu.
          // Conta como corte (cooldown + espera) pra nao cortar de novo em seguida.
          registerCut(ip, offSeconds);
          throw httpError(502, 'Shelly nao respondeu ou recusou o comando', {
            detail: `${err.message} - o corte pode ter ocorrido mesmo assim, confira o relogio antes de tentar de novo`,
          });
        }
        throw httpError(502, 'Shelly nao respondeu ou recusou o comando', { detail: err.message });
      }
    });

    // Espera na fila limitada: se o job nao COMECAR em queueWaitMs (fila presa num
    // scan longo), responde 409 e marca o job como cancelado.
    let timer;
    const queueTimeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (started) return;
        cancelled = true;
        reject(httpError(409, 'Relogio ocupado com outra operacao, tente de novo em alguns minutos'));
      }, queueWaitMs);
    });
    let result;
    try {
      result = await Promise.race([job, queueTimeout]);
    } finally {
      clearTimeout(timer);
    }
    return { wasOn: !!(result && result.was_on), offSeconds, at: new Date(now()).toISOString() };
  }

  return { isAvailable, reboot };
}

module.exports = { parseShellyDevices, createRebootService, sanitizeTriggeredBy };
