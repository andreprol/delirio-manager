'use strict';

const http   = require('http');
const crypto = require('crypto');
const { createShellyClient } = require('./shelly');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const REALM = 'shelly1pmminig4-000000000000';
const HA1   = sha256(`admin:${REALM}:senha-de-teste`);
const NONCE = 'nonce-de-teste';

// Shelly falso: exige digest SHA-256 valido e registra o que recebeu.
function startFake(handlerOverride) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ headers: req.headers, body: body ? JSON.parse(body) : null });
      if (handlerOverride) return handlerOverride(req, res, body);
      const auth = req.headers.authorization;
      const challenge = () => {
        res.writeHead(401, { 'WWW-Authenticate': `Digest qop="auth", realm="${REALM}", nonce="${NONCE}", algorithm=SHA-256` });
        res.end('{}');
      };
      if (!auth) return challenge();
      const f = (k) => (new RegExp(`${k}="?([^",]+)"?`).exec(auth) || [])[1];
      const expected = sha256(`${HA1}:${f('nonce')}:${f('nc')}:${f('cnonce')}:auth:${sha256('POST:/rpc')}`);
      if (f('nonce') !== NONCE || f('response') !== expected) return challenge();
      const { id, method, params } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, src: 'fake', result: { was_on: true, method, params } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, host: `127.0.0.1:${server.address().port}` })));
}

describe('createShellyClient', () => {
  let fake;
  afterEach(() => new Promise((r) => (fake ? fake.server.close(r) : r())));

  it('autentica via digest e devolve result', async () => {
    fake = await startFake();
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1 });
    const r = await c.rpc('Switch.Set', { id: 0, on: false, toggle_after: 10 });
    expect(r).toEqual({ was_on: true, method: 'Switch.Set', params: { id: 0, on: false, toggle_after: 10 } });
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0].headers.authorization).toBeUndefined();
    expect(fake.calls[1].headers.authorization).toMatch(/^Digest username="admin".*algorithm=SHA-256/);
  });

  it('senha errada -> erro "senha recusada"', async () => {
    fake = await startFake();
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: sha256('outra') });
    await expect(c.rpc('Shelly.GetStatus')).rejects.toThrow(/senha recusada/);
  });

  it('timeout -> erro claro', async () => {
    fake = await startFake(() => { /* nunca responde */ });
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1, timeoutMs: 150 });
    await expect(c.rpc('Shelly.GetStatus')).rejects.toMatchObject({
      message: expect.stringMatching(/sem resposta do Shelly/), timeout: true,
    });
  });

  it('conexao recusada -> erro claro', async () => {
    fake = await startFake();
    const host = fake.host;
    await new Promise((r) => fake.server.close(r));
    const c = createShellyClient({ host, realm: REALM, ha1: HA1, timeoutMs: 500 });
    await expect(c.rpc('Shelly.GetStatus')).rejects.toMatchObject({
      message: expect.stringMatching(/sem resposta do Shelly/), timeout: false,
    });
  });

  it('resposta sem result -> erro', async () => {
    fake = await startFake((req, res) => { res.writeHead(200); res.end('{"id":1}'); });
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1 });
    await expect(c.rpc('X')).rejects.toThrow(/sem result/);
  });

  it('resposta sem JSON -> erro', async () => {
    fake = await startFake((req, res) => { res.writeHead(200); res.end('<html>'); });
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1 });
    await expect(c.rpc('X')).rejects.toThrow(/sem JSON/);
  });

  it('resposta com error -> erro com codigo e mensagem', async () => {
    fake = await startFake((req, res) => { res.writeHead(200); res.end('{"id":1,"error":{"code":-103,"message":"invalid argument"}}'); });
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1 });
    await expect(c.rpc('X')).rejects.toThrow(/-103 invalid argument/);
  });

  it('429 -> erro de excesso de tentativas', async () => {
    fake = await startFake((req, res) => { res.writeHead(429); res.end('{}'); });
    const c = createShellyClient({ host: fake.host, realm: REALM, ha1: HA1 });
    await expect(c.rpc('X')).rejects.toThrow(/excesso de tentativas/);
  });
});
