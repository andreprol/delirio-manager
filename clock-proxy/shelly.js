// Cliente RPC minimo do Shelly (Gen2+) com autenticacao digest SHA-256.
// So guarda realm + ha1 (nunca a senha). Algoritmo igual ao de
// deploy/shelly-relogio.ps1 (Invoke-ShellyRpc).
'use strict';

const http   = require('http');
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// POST JSON em http://host/rpc. Resolve { status, headers, body } — nunca
// rejeita por status HTTP, so por falha de conexao/timeout.
function postRpc(host, payload, extraHeaders, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(payload);
    const url = new URL(`http://${host}/rpc`); // aceita "ip" ou "ip:porta"
    const req = http.request({
      hostname: url.hostname, port: url.port || 80, path: '/rpc', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...extraHeaders },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`timeout apos ${timeoutMs}ms`), { code: 'SHELLY_TIMEOUT' })));
    req.on('error', reject);
    req.end(data);
  });
}

function createShellyClient({ host, realm, ha1, timeoutMs = 8000 }) {
  let rpcId = 0;

  async function send(method, payload, headers) {
    try {
      return await postRpc(host, payload, headers, timeoutMs);
    } catch (err) {
      // timeout = resultado ambiguo (o Shelly pode ter executado o comando e so a
      // resposta se perdeu); o chamador decide o que fazer com isso.
      throw Object.assign(new Error(`${method}: sem resposta do Shelly ${host} (${err.message})`), {
        timeout: err.code === 'SHELLY_TIMEOUT',
      });
    }
  }

  async function rpc(method, params) {
    rpcId += 1;
    const body = { id: rpcId, method };
    if (params && Object.keys(params).length) body.params = params;
    const payload = JSON.stringify(body);

    let resp = await send(method, payload, {});
    if (resp.status === 401) {
      const hdr = String(resp.headers['www-authenticate'] || '');
      const nonceM = /nonce="([^"]+)"/.exec(hdr);
      if (!nonceM) throw new Error(`${method}: 401 sem nonce (${hdr})`);
      const nonce = nonceM[1];
      const realmM = /realm="([^"]+)"/.exec(hdr);
      const useRealm = realmM ? realmM[1] : realm;
      const cnonce = crypto.randomBytes(8).toString('hex');
      const nc = '00000001';
      const ha2 = sha256('POST:/rpc');
      const response = sha256(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
      const auth = `Digest username="admin", realm="${useRealm}", nonce="${nonce}", uri="/rpc", `
        + `algorithm=SHA-256, response="${response}", qop=auth, nc=${nc}, cnonce="${cnonce}"`;
      resp = await send(method, payload, { Authorization: auth });
      if (resp.status === 401) throw new Error(`${method}: senha recusada pelo Shelly ${host}`);
    }
    if (resp.status === 429) {
      throw new Error(`${method}: Shelly ${host} bloqueou por excesso de tentativas, espere alguns minutos`);
    }

    let data = null;
    try { data = JSON.parse(resp.body); } catch { /* tratado abaixo */ }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${method}: resposta sem JSON valido de ${host} (HTTP ${resp.status})`);
    }
    if (data.error) {
      throw new Error(`${method} falhou: ${data.error.code} ${data.error.message}`);
    }
    if (!('result' in data)) {
      throw new Error(`${method}: resposta de ${host} sem result (HTTP ${resp.status})`);
    }
    return data.result;
  }

  return { rpc };
}

module.exports = { createShellyClient };
