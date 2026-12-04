'use strict';

// Testa só os endpoints NOVOS de acompanhamento diário de AFD
// (POST/GET /api/rh/afd/daily/*) — mesmo padrão de services/rhHealthMonitor.test.js:
// sobe um clock-proxy FAKE num servidor HTTP real (porta efêmera), sem mockar
// o módulo http interno de routes/rh.js.

const http    = require('http');
const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({}));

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

  afterEach(async () => {
    if (mockServer) await new Promise(r => mockServer.close(r));
    mockServer = undefined;
    process.env = { ...savedEnv };
  });

  async function mountWithMockClockProxy(handler) {
    mockServer = await startMockClockProxy(handler);
    process.env.CLOCK_PROXY_URL   = `http://127.0.0.1:${mockServer.address().port}`;
    process.env.CLOCK_PROXY_TOKEN = 'test-token';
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

      const res = await request(app).post('/api/rh/afd/daily/run').send({ date: '2026-12-02' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'running', date: '2026-12-02' });
    });

    it('ips com formato inválido (não é lista de strings) → 400, nem tenta conectar no clock-proxy', async () => {
      const res = await request(app).post('/api/rh/afd/daily/run').send({ ips: 'não-é-array' });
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

      const res = await request(app).post('/api/rh/afd/daily/run').send({ date: '2026-12-02', ips: ['192.168.14.151'] });
      expect(res.status).toBe(202);
      expect(res.body.ips).toEqual(['192.168.14.151']);
    });

    it('clock-proxy ocupado (409) — repassa o status e a mensagem, não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Já existe uma leitura diária em andamento (2026-12-01)' }));
      });

      const res = await request(app).post('/api/rh/afd/daily/run').send({});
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

      const res = await request(app).post('/api/rh/afd/daily/run').send({});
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

      const res = await request(app).post('/api/rh/afd/daily/run').send({});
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

      const res = await request(app).post('/api/rh/afd/backfill/reset');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    });

    it('backfill em andamento no clock-proxy → repassa 409, não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Não dá pra resetar com um backfill em andamento.' }));
      });

      const res = await request(app).post('/api/rh/afd/backfill/reset');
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

      const res = await request(app).get('/api/rh/afd/daily/log?date=2026-12-01');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items.find(i => i.store === 'Niterói').status).toBe('skipped');
    });

    it('dia sem log registrado → repassa 404 (not_run), não vira 502', async () => {
      await mountWithMockClockProxy((req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ date: '2026-11-15', status: 'not_run' }));
      });

      const res = await request(app).get('/api/rh/afd/daily/log?date=2026-11-15');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('not_run');
    });

    it('sem date — devolve a lista de datas disponíveis', async () => {
      await mountWithMockClockProxy((req, res) => {
        expect(req.url).toBe('/rh/afd/daily/log');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ dates: ['2026-12-02', '2026-12-01'] }));
      });

      const res = await request(app).get('/api/rh/afd/daily/log');
      expect(res.status).toBe(200);
      expect(res.body.dates).toEqual(['2026-12-02', '2026-12-01']);
    });
  });
});
