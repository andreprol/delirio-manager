'use strict';

// Testa só os endpoints NOVOS de acompanhamento diário de AFD
// (POST/GET /api/rh/afd/daily/*) — mesmo padrão de services/rhHealthMonitor.test.js:
// sobe um clock-proxy FAKE num servidor HTTP real (porta efêmera), sem mockar
// o módulo http interno de routes/rh.js.

const http    = require('http');
const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({}));

const KEY = 'test-internal-key';

function startMockClockProxy(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, () => resolve(server));
  });
}

describe('routes/rh.js — acompanhamento diário de AFD', () => {
  let mockServer;
  let app;
  const savedEnv = { ...process.env };

  beforeEach(() => { process.env.INTERNAL_API_KEY = KEY; });

  afterEach(async () => {
    if (mockServer) await new Promise(r => mockServer.close(r));
    mockServer = undefined;
    process.env = { ...savedEnv };
  });

  async function mountWithMockClockProxy(handler) {
    mockServer = await startMockClockProxy(handler);
    process.env.CLOCK_PROXY_URL   = `http://127.0.0.1:${mockServer.address().port}`;
    process.env.CLOCK_PROXY_TOKEN = 'test-token';
    process.env.INTERNAL_API_KEY  = KEY;
    jest.resetModules();
    jest.mock('../db-pg', () => ({}));
    const router = require('./rh');
    app = express();
    app.use(express.json());
    app.use('/api/rh', router);
  }

  describe('POST /api/rh/afd/daily/run', () => {
    it('happy path — 202 com status running e a data devolvida pelo clock-proxy', async () => {
      await mountWithMockClockProxy((req, res) => {
        expect(req.method).toBe('POST');
        expect(req.url).toBe('/rh/afd/daily/run');
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'running', date: '2026-12-02' }));
      });

      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({ date: '2026-12-02' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'running', date: '2026-12-02' });
    });

    it('ips com formato inválido (não é lista de strings) → 400, nem tenta conectar no clock-proxy', async () => {
      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({ ips: 'não-é-array' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/lista de strings/);
    });

    it('encaminha ips (forçar releitura de loja específica) no corpo pro clock-proxy', async () => {
      await mountWithMockClockProxy((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          expect(JSON.parse(body)).toEqual({ date: '2026-12-02', ips: ['192.168.14.151'] });
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'running', date: '2026-12-02', ips: ['192.168.14.151'] }));
        });
      });

      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({ date: '2026-12-02', ips: ['192.168.14.151'] });
      expect(res.status).toBe(202);
      expect(res.body.ips).toEqual(['192.168.14.151']);
    });

    it('clock-proxy ocupado (409) — repassa o status e a mensagem, não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Já existe uma leitura diária em andamento (2026-12-01)' }));
      });

      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({});
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/em andamento/);
    });

    it('clock-proxy inacessível — 502 com hint do CLOCK_PROXY_URL', async () => {
      // Porta alta que ninguém escuta -> ECONNREFUSED imediato (diferente da
      // porta 1, que em alguns ambientes Windows não recusa rápido e deixa o
      // teste preso até CONNECT_TIMEOUT_MS).
      process.env.CLOCK_PROXY_URL   = 'http://127.0.0.1:65533';
      process.env.CLOCK_PROXY_TOKEN = 'test-token';
      jest.resetModules();
      jest.mock('../db-pg', () => ({}));
      const router = require('./rh');
      app = express();
      app.use(express.json());
      app.use('/api/rh', router);

      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({});
      expect(res.status).toBe(502);
      expect(res.body.hint).toContain('127.0.0.1:65533');
    });

    it('CLOCK_PROXY_TOKEN não configurado no servidor → 500, não tenta nem conectar', async () => {
      delete process.env.CLOCK_PROXY_TOKEN;
      process.env.CLOCK_PROXY_URL = 'http://127.0.0.1:65533';
      jest.resetModules();
      jest.mock('../db-pg', () => ({}));
      const router = require('./rh');
      app = express();
      app.use(express.json());
      app.use('/api/rh', router);

      const res = await request(app).post('/api/rh/afd/daily/run').set('x-internal-key', KEY).send({});
      expect(res.status).toBe(500);
    });
  });

  describe('POST /api/rh/afd/backfill/reset', () => {
    it('happy path — repassa { ok: true }', async () => {
      await mountWithMockClockProxy((req, res) => {
        expect(req.method).toBe('POST');
        expect(req.url).toBe('/rh/afd/backfill/reset');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });

      const res = await request(app).post('/api/rh/afd/backfill/reset').set('x-internal-key', KEY);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    });

    it('backfill em andamento no clock-proxy → repassa 409, não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Não dá pra resetar com um backfill em andamento.' }));
      });

      const res = await request(app).post('/api/rh/afd/backfill/reset').set('x-internal-key', KEY);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/em andamento/);
    });
  });

  describe('GET /api/rh/afd/daily/log', () => {
    it('com date — devolve o log do dia', async () => {
      await mountWithMockClockProxy((req, res) => {
        expect(req.url).toBe('/rh/afd/daily/log?date=2026-12-01');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          date: '2026-12-01',
          items: [
            { ip: '192.168.15.151', store: 'Gávea', status: 'done' },
            { ip: '192.168.10.150', store: 'Niterói', status: 'skipped' },
          ],
        }));
      });

      const res = await request(app).get('/api/rh/afd/daily/log?date=2026-12-01').set('x-internal-key', KEY);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items.find(i => i.store === 'Niterói').status).toBe('skipped');
    });

    it('dia sem log registrado → repassa 404 (not_run), não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ date: '2026-11-15', status: 'not_run' }));
      });

      const res = await request(app).get('/api/rh/afd/daily/log?date=2026-11-15').set('x-internal-key', KEY);
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('not_run');
    });

    it('sem date — devolve a lista de datas disponíveis', async () => {
      await mountWithMockClockProxy((req, res) => {
        expect(req.url).toBe('/rh/afd/daily/log');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ dates: ['2026-12-02', '2026-12-01'] }));
      });

      const res = await request(app).get('/api/rh/afd/daily/log').set('x-internal-key', KEY);
      expect(res.status).toBe(200);
      expect(res.body.dates).toEqual(['2026-12-02', '2026-12-01']);
    });
  });

  describe('autenticacao de /api/rh', () => {
    const okProxy = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ clocks: [] }));
    };

    it('GET sem x-internal-key -> 401', async () => {
      await mountWithMockClockProxy(okProxy);
      const res = await request(app).get('/api/rh/clocks/status');
      expect(res.status).toBe(401);
    });

    it('POST sem x-internal-key -> 401', async () => {
      await mountWithMockClockProxy(okProxy);
      const res = await request(app).post('/api/rh/clock/192.168.14.151/mark-new');
      expect(res.status).toBe(401);
    });

    it('GET com x-internal-key correta -> passa', async () => {
      await mountWithMockClockProxy(okProxy);
      const res = await request(app).get('/api/rh/clocks/status').set('x-internal-key', KEY);
      expect(res.status).toBe(200);
    });
  });

  const IP = '192.168.14.151';
  const SECRET = 'test-admin-secret';
  let db;

  async function mountReboot(handler) {
    await mountWithMockClockProxy(handler);
    process.env.ADMIN_SECRET = SECRET;
    db = require('../db-pg');
    db.logClockOperation = jest.fn().mockResolvedValue();
  }
  const reboot = (body = { offSeconds: 10 }) => request(app)
    .post(`/api/rh/clock/${IP}/reboot`).set('x-internal-key', KEY).set('X-Admin-Secret', SECRET).send(body);
  const json = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  describe('reinicio de relogio — flag e validacao', () => {
    it('sem X-Admin-Secret -> 401', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { ok: true }));
      const res = await request(app).post(`/api/rh/clock/${IP}/reboot`).set('x-internal-key', KEY).send({});
      expect(res.status).toBe(401);
    });

    it('flag desligada -> 404 e nao chama o clock-proxy', async () => {
      delete process.env.FEATURE_CLOCK_REBOOT;
      const proxy = jest.fn((req, res) => json(res, 200, { ok: true }));
      await mountReboot(proxy);
      const res = await reboot();
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Reinicio de relogio desabilitado');
      expect(proxy).not.toHaveBeenCalled();
    });

    it('flag desligada -> clocks/status forca rebootAvailable:false', async () => {
      delete process.env.FEATURE_CLOCK_REBOOT;
      await mountReboot((req, res) => json(res, 200, { clocks: [{ ip: IP, rebootAvailable: true }, { ip: '1.1.1.1', rebootAvailable: true }] }));
      const res = await request(app).get('/api/rh/clocks/status').set('x-internal-key', KEY);
      expect(res.body.clocks.map(c => c.rebootAvailable)).toEqual([false, false]);
    });

    it('flag ligada -> clocks/status preserva rebootAvailable do proxy', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { clocks: [{ ip: IP, rebootAvailable: true }] }));
      const res = await request(app).get('/api/rh/clocks/status').set('x-internal-key', KEY);
      expect(res.body.clocks[0].rebootAvailable).toBe(true);
    });

    it('IP invalido -> 400', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { ok: true }));
      const res = await request(app).post('/api/rh/clock/abc/reboot')
        .set('x-internal-key', KEY).set('X-Admin-Secret', SECRET).send({});
      expect(res.status).toBe(400);
    });
  });

  describe('reinicio de relogio — sucesso e auditoria', () => {
    it('flag ligada + proxy 200 -> 200, repassa offSeconds/triggeredBy e grava auditoria', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      let received;
      await mountReboot((req, res) => {
        let b = '';
        req.on('data', c => { b += c; });
        req.on('end', () => {
          received = { url: req.url, body: JSON.parse(b) };
          json(res, 200, { ok: true, ip: IP, store: 'Tijuca', offSeconds: 10, wasOn: true, at: 'x' });
        });
      });
      const res = await reboot({ offSeconds: 10 });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(received).toEqual({ url: `/clock/${IP}/reboot`, body: { offSeconds: 10, triggeredBy: 'dashboard' } });
      expect(db.logClockOperation).toHaveBeenCalledTimes(1);
      const arg = db.logClockOperation.mock.calls[0][0];
      expect(arg).toMatchObject({ operation: 'clock_reboot', triggeredBy: 'dashboard', success: true });
      expect(arg.detail).toContain(IP);
      expect(arg.detail).toContain('Tijuca');
    });

    it('falha ao gravar auditoria nao derruba a resposta', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { ok: true, ip: IP, store: 'Tijuca' }));
      db.logClockOperation.mockRejectedValue(new Error('db fora'));
      const res = await reboot();
      expect(res.status).toBe(200);
    });
  });

  describe('reinicio de relogio — triggeredBy', () => {
    it('triggeredBy e sanitizado antes de auditar e repassar ao proxy', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      let received;
      await mountReboot((req, res) => {
        let b = '';
        req.on('data', c => { b += c; });
        req.on('end', () => {
          received = JSON.parse(b);
          json(res, 200, { ok: true, ip: IP, store: 'Metro' });
        });
      });
      const res = await reboot({ offSeconds: 10, triggeredBy: 'andre\n[reboot] forjado' + 'x'.repeat(100) });
      expect(res.status).toBe(200);
      const audited = db.logClockOperation.mock.calls[0][0].triggeredBy;
      expect(audited).not.toMatch(/[\n[\]]/);
      expect(audited.length).toBeLessThanOrEqual(64);
      expect(audited.startsWith('andrereboot forjado')).toBe(true);
      expect(received.triggeredBy).toBe(audited);
    });

    it('triggeredBy que vira vazio apos sanitizar -> dashboard', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { ok: true, ip: IP }));
      await reboot({ offSeconds: 10, triggeredBy: '<>\n' });
      expect(db.logClockOperation.mock.calls[0][0].triggeredBy).toBe('dashboard');
    });
  });

  describe('reinicio de relogio — fila ocupada e resposta invalida do proxy', () => {
    it('proxy 409 (fila ocupada) -> 409 com o mesmo body', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      const body = { error: 'Relogio ocupado com outra operacao, tente de novo em alguns minutos' };
      await mountReboot((req, res) => json(res, 409, body));
      const res = await reboot();
      expect(res.status).toBe(409);
      expect(res.body).toEqual(body);
      expect(db.logClockOperation.mock.calls[0][0].success).toBe(false);
    });

    it.each([404, 200])('proxy devolve HTML (status %i) -> 502 e audita como falha', async (status) => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => {
        res.writeHead(status, { 'Content-Type': 'text/html' });
        res.end('<html><body>Not Found</body></html>');
      });
      const res = await reboot();
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('Falha ao reiniciar relogio');
      expect(res.body.detail).toContain('Not Found');
      expect(db.logClockOperation).toHaveBeenCalledTimes(1);
      expect(db.logClockOperation.mock.calls[0][0].success).toBe(false);
    });

    it('proxy 200 JSON sem ok:true -> 502 e audita como falha', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, { algo: 'inesperado' }));
      const res = await reboot();
      expect(res.status).toBe(502);
      expect(db.logClockOperation.mock.calls[0][0].success).toBe(false);
    });
  });

  describe('reinicio de relogio — detail do erro do proxy', () => {
    it('proxy 502 com detail (timeout do Shelly) -> repassa o detail na resposta e na auditoria', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      const aviso = 'Switch.Set: sem resposta (timeout) - o corte pode ter ocorrido mesmo assim';
      await mountReboot((req, res) => json(res, 502, { error: 'Shelly nao respondeu ou recusou o comando', detail: aviso }));
      const res = await reboot();
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: 'Falha ao reiniciar relogio', detail: aviso });
      expect(JSON.parse(db.logClockOperation.mock.calls[0][0].detail).error).toBe(aviso);
    });
  });

  describe('reinicio de relogio — erros do clock-proxy', () => {
    it('proxy 429 -> 429 com retryAfterSec repassado', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 429, { error: 'Aguarde', retryAfterSec: 120 }));
      const res = await reboot();
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'Aguarde', retryAfterSec: 120 });
      expect(db.logClockOperation.mock.calls[0][0].success).toBe(false);
    });

    it('proxy 404 -> 404 com o mesmo body', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 404, { error: 'Sem Shelly' }));
      const res = await reboot();
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Sem Shelly' });
    });

    it('proxy 500 -> 502 Falha ao reiniciar relogio', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 500, { error: 'boom' }));
      const res = await reboot();
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('Falha ao reiniciar relogio');
    });

    it('proxy fora do ar -> 502', async () => {
      process.env.FEATURE_CLOCK_REBOOT = 'true';
      await mountReboot((req, res) => json(res, 200, {}));
      await new Promise(r => mockServer.close(r));
      mockServer = undefined;
      const res = await reboot();
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('Falha ao reiniciar relogio');
      expect(res.body.detail).toBeTruthy();
    });
  });
});
