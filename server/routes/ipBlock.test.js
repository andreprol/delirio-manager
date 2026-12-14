'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({
  getBlockedIps:          jest.fn().mockResolvedValue([]),
  searchBlockedIp:        jest.fn().mockResolvedValue([]),
  upsertBlockedIp:        jest.fn().mockResolvedValue(undefined),
  removeBlockedIpRecord:  jest.fn().mockResolvedValue(undefined),
  replaceBlockedIpsForStore: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/pfsenseBlocklist', () => ({
  isValidIpv4: (ip) => /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip),
  addIpsToStore:      jest.fn().mockResolvedValue([{ ip: '194.165.16.166', ok: true }]),
  removeIpsFromStore: jest.fn().mockResolvedValue([{ ip: '8.8.8.8', ok: true, removed: true }]),
  listIps:            jest.fn().mockResolvedValue([]),
}));

jest.mock('../services/ipbanSaasSync', () => ({ notifyStoresChanged: jest.fn(() => []) }));

const ipbanSaasSync = require('../services/ipbanSaasSync');
const ADMIN_SECRET = 'segredo-123';

function makeApp() {
  const router = require('./ipBlock');
  const app = express();
  app.use(express.json());
  app.use('/api/ip-block', router);
  return app;
}

const ORIGINAL_SECRET = process.env.ADMIN_SECRET;
beforeEach(() => {
  process.env.ADMIN_SECRET = ADMIN_SECRET;
  jest.clearAllMocks();
});
afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.ADMIN_SECRET;
  else process.env.ADMIN_SECRET = ORIGINAL_SECRET;
});

describe('autenticação — todas as rotas exigem X-Admin-Secret', () => {
  it('401 sem header em cada rota', async () => {
    const app = makeApp();
    expect((await request(app).get('/api/ip-block/stores')).status).toBe(401);
    expect((await request(app).get('/api/ip-block/list')).status).toBe(401);
    expect((await request(app).get('/api/ip-block/search?ip=1.1.1.1')).status).toBe(401);
    expect((await request(app).post('/api/ip-block/block').send({ ip: '1.1.1.1', stores: 'all' })).status).toBe(401);
    expect((await request(app).post('/api/ip-block/unblock').send({ ip: '1.1.1.1', stores: 'all' })).status).toBe(401);
    expect((await request(app).post('/api/ip-block/sync').send({})).status).toBe(401);
  });
});

describe('GET /api/ip-block/stores', () => {
  it('lista as 10 lojas', async () => {
    const app = makeApp();
    const res = await request(app).get('/api/ip-block/stores').set('x-admin-secret', ADMIN_SECRET);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(10);
    expect(res.body.map((s) => s.key)).toContain('escritorio_central');
  });
});

describe('POST /api/ip-block/block', () => {
  it('400 quando ip ausente', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET).send({ stores: 'all' });
    expect(res.status).toBe(400);
  });

  it('happy path — 1 IP em 1 loja', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    const db = require('../db-pg');
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '194.165.16.166', stores: ['escritorio_central'] });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(blocklist.addIpsToStore).toHaveBeenCalledWith('ec.delirio.com.br:50100', ['194.165.16.166']);
    expect(db.upsertBlockedIp).toHaveBeenCalledWith({
      ip: '194.165.16.166', storeKey: 'escritorio_central', storeName: 'Escritório Central',
      reason: null, blockedBy: 'dashboard',
    });
  });

  it('bloqueia em todas as lojas (1 sessão por loja, não por IP) quando stores="all"', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '194.165.16.166', stores: 'all' });

    expect(res.status).toBe(200);
    expect(blocklist.addIpsToStore).toHaveBeenCalledTimes(10);
  });
});

describe('POST /api/ip-block/block — múltiplos IPs', () => {
  it('múltiplos IPs numa única chamada por loja (não 1 login por IP)', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    blocklist.addIpsToStore.mockResolvedValue([
      { ip: '1.1.1.1', ok: true }, { ip: '2.2.2.2', ok: true },
    ]);
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: ['1.1.1.1', '2.2.2.2'], stores: ['escritorio_central'] });

    expect(res.status).toBe(200);
    expect(blocklist.addIpsToStore).toHaveBeenCalledTimes(1);
    expect(blocklist.addIpsToStore).toHaveBeenCalledWith('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);
    expect(res.body.results).toHaveLength(2);
  });
});

describe('POST /api/ip-block/block — falha isolada por loja', () => {
  it('1 loja falhando não derruba as outras — resposta 207 com erro isolado', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    blocklist.addIpsToStore.mockImplementation(async (domain) => {
      if (domain.includes('tij')) throw new Error('Timeout ao conectar em tij.delirio.com.br');
      return [{ ip: '194.165.16.166', ok: true }];
    });

    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '194.165.16.166', stores: 'all' });

    expect(res.status).toBe(207);
    expect(res.body.ok).toBe(false);
    const tijResult = res.body.results.find((r) => r.store === 'tijuca');
    expect(tijResult.ok).toBe(false);
    expect(tijResult.error).toMatch(/Timeout/);
    const others = res.body.results.filter((r) => r.store !== 'tijuca');
    expect(others.every((r) => r.ok)).toBe(true);
  });
});

describe('POST /api/ip-block/unblock', () => {
  it('idempotente — desbloquear IP que não está bloqueado não gera erro', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    blocklist.removeIpsFromStore.mockResolvedValue([{ ip: '8.8.8.8', ok: true, removed: false }]);

    const app = makeApp();
    const res = await request(app).post('/api/ip-block/unblock')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '8.8.8.8', stores: ['escritorio_central'] });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

describe('POST /api/ip-block/sync', () => {
  it('happy path — reconcilia o cache com o pfSense de cada loja', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    const db = require('../db-pg');
    blocklist.listIps.mockResolvedValue(['1.1.1.1', '2.2.2.2']);

    const app = makeApp();
    const res = await request(app).post('/api/ip-block/sync')
      .set('x-admin-secret', ADMIN_SECRET).send({ stores: ['escritorio_central'] });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.results[0]).toMatchObject({ store: 'escritorio_central', ok: true, count: 2 });
    expect(db.replaceBlockedIpsForStore).toHaveBeenCalledWith('escritorio_central', 'Escritório Central', ['1.1.1.1', '2.2.2.2']);
  });

  it('1 loja offline não derruba o sync das outras — 207 isolado', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    const db = require('../db-pg');
    blocklist.listIps.mockImplementation(async (domain) => {
      if (domain.includes('tij')) throw new Error('Timeout');
      return [];
    });

    const app = makeApp();
    const res = await request(app).post('/api/ip-block/sync')
      .set('x-admin-secret', ADMIN_SECRET).send({ stores: 'all' });

    expect(res.status).toBe(207);
    const tijResult = res.body.results.find((r) => r.store === 'tijuca');
    expect(tijResult.ok).toBe(false);
    expect(db.replaceBlockedIpsForStore).toHaveBeenCalledTimes(9); // todas menos Tijuca
  });
});

describe('GET /api/ip-block/search', () => {
  it('400 com IP inválido', async () => {
    const app = makeApp();
    const res = await request(app).get('/api/ip-block/search?ip=abc').set('x-admin-secret', ADMIN_SECRET);
    expect(res.status).toBe(400);
  });

  it('200 e devolve as lojas onde o IP está bloqueado', async () => {
    const db = require('../db-pg');
    db.searchBlockedIp.mockResolvedValue([{ store_key: 'escritorio_central', store_name: 'Escritório Central' }]);
    const app = makeApp();
    const res = await request(app).get('/api/ip-block/search?ip=194.165.16.166').set('x-admin-secret', ADMIN_SECRET);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});

describe('envio ao IPBan SaaS depois de mexer nas lojas', () => {
  it('bloqueio com sucesso avisa so as lojas que deram certo', async () => {
    const blocklist = require('../services/pfsenseBlocklist');
    blocklist.addIpsToStore
      .mockResolvedValueOnce([{ ip: '194.165.16.166', ok: true }])
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { statusCode: 504 }));
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/block')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '194.165.16.166', stores: ['tijuca', 'gavea'] });
    expect(res.status).toBe(207);
    expect(ipbanSaasSync.notifyStoresChanged).toHaveBeenCalledWith(['tijuca']);
  });

  it('erro no envio ao IPBan nao muda a resposta do pfSense', async () => {
    ipbanSaasSync.notifyStoresChanged.mockImplementationOnce(() => { throw new Error('nao deveria propagar'); });
    const app = makeApp();
    const res = await request(app).post('/api/ip-block/unblock')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ ip: '8.8.8.8', stores: ['tijuca'] });
    expect(res.status).toBe(200);
  });
});
