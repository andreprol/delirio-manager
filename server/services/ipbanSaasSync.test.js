'use strict';

jest.mock('../db-pg', () => ({ getBlockedIps: jest.fn() }));
jest.mock('./leaderElection', () => ({ isLeader: jest.fn(() => true) }));
jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../db-pg');
const leaderElection = require('./leaderElection');
const logger = require('./logger');
const sync = require('./ipbanSaasSync');

const ENV_KEYS = ['FEATURE_IPBAN_SAAS_SYNC', 'IPBAN_SAAS_URL', 'IPBAN_SAAS_API_KEY'];
const savedEnv = {};

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeAll(() => ENV_KEYS.forEach((k) => { savedEnv[k] = process.env[k]; }));
afterAll(() => ENV_KEYS.forEach((k) => {
  if (savedEnv[k] === undefined) delete process.env[k];
  else process.env[k] = savedEnv[k];
}));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.FEATURE_IPBAN_SAAS_SYNC = 'true';
  process.env.IPBAN_SAAS_URL = 'https://central.test/';
  process.env.IPBAN_SAAS_API_KEY = 'ipbt_test';
  leaderElection.isLeader.mockReturnValue(true);
  db.getBlockedIps.mockResolvedValue([{ ip: '8.8.8.8' }, { ip: '1.1.1.1' }, { ip: '8.8.8.8' }]);
  global.fetch = jest.fn().mockResolvedValue(jsonResponse(200, { count: 2, changed: true }));
});

describe('pushStore', () => {
  it('envia PUT com a lista sem repeticao e a chave no Authorization', async () => {
    const r = await sync.pushStore('escritorio_central');

    expect(r).toEqual({ store: 'escritorio_central', ok: true, count: 2, changed: true, rejectedCount: 0, rejected: [] });
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe('https://central.test/api/sites/escritorio_central/blocklist');
    expect(opts.method).toBe('PUT');
    expect(opts.headers.Authorization).toBe('Bearer ipbt_test');
    expect(JSON.parse(opts.body)).toEqual({ ips: ['8.8.8.8', '1.1.1.1'] });
  });

  it('central recusa (400 com IPs invalidos): devolve erro descritivo, nao lanca', async () => {
    global.fetch.mockResolvedValue(jsonResponse(400, { error: 'IPs invalidos', invalidCount: 1, invalid: ['10.0.0.1'] }));
    const r = await sync.pushStore('tijuca');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('HTTP 400');
    expect(r.error).toContain('10.0.0.1');
  });

  it('central fora do ar (rede/timeout): devolve erro, nao lanca', async () => {
    global.fetch.mockRejectedValue(new Error('The operation was aborted due to timeout'));
    const r = await sync.pushStore('tijuca');
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('timeout') });
  });

  it('banco falha: devolve erro, nao lanca', async () => {
    db.getBlockedIps.mockRejectedValue(new Error('connection refused'));
    const r = await sync.pushStore('tijuca');
    expect(r).toMatchObject({ ok: false, error: 'connection refused' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('sem URL/chave configuradas: nao chama o central', async () => {
    delete process.env.IPBAN_SAAS_API_KEY;
    const r = await sync.pushStore('tijuca');
    expect(r.ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('notifyStoresChanged', () => {
  it('flag desligada: nao chama nada', async () => {
    process.env.FEATURE_IPBAN_SAAS_SYNC = 'false';
    expect(sync.notifyStoresChanged(['tijuca'])).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('envia cada loja uma vez, mesmo repetida', async () => {
    const pending = sync.notifyStoresChanged(['tijuca', 'tijuca', 'gavea']);
    await Promise.all(pending);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('envios da mesma loja saem em ordem (um so comeca quando o anterior termina)', async () => {
    let releaseFirst;
    const order = [];
    global.fetch
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => { order.push('1'); resolve(jsonResponse(200, { count: 1, changed: true })); }; }))
      .mockImplementationOnce(async () => { order.push('2'); return jsonResponse(200, { count: 1, changed: true }); });

    const [first] = sync.notifyStoresChanged(['tijuca']);
    const [second] = sync.notifyStoresChanged(['tijuca']);
    await new Promise((r) => setImmediate(r));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['1', '2']);
  });

});

describe('notifyStoresChanged -- log', () => {
  it('itens descartados pelo central viram aviso no log', async () => {
    global.fetch.mockResolvedValue(jsonResponse(200, { count: 1, changed: true, rejectedCount: 1, rejected: ['10.0.0.0/8'] }));
    await Promise.all(sync.notifyStoresChanged(['tijuca']));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('10.0.0.0/8'));
  });

  it('logger quebrado nao vira rejeicao nao tratada', async () => {
    logger.info.mockImplementationOnce(() => { throw new Error('logger caiu'); });
    const [p] = sync.notifyStoresChanged(['tijuca']);
    await expect(p).resolves.toMatchObject({ ok: true });
  });

  it('falha do central vira aviso no log', async () => {
    global.fetch.mockRejectedValue(new Error('ECONNREFUSED'));
    await Promise.all(sync.notifyStoresChanged(['tijuca']));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });
});

describe('resyncAll', () => {
  it('lider: envia todas as 10 lojas e resume falhas num aviso so', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(500, {}))
      .mockResolvedValue(jsonResponse(200, { count: 2, changed: false }));
    const results = await sync.resyncAll();
    expect(results).toHaveLength(10);
    expect(global.fetch).toHaveBeenCalledTimes(10);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('1/10'));
  });

  it('reenvio entra na mesma fila da loja (nao ultrapassa envio em andamento)', async () => {
    let releaseFirst;
    const order = [];
    global.fetch
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => { order.push('notify'); resolve(jsonResponse(200, { count: 1, changed: true })); }; }))
      .mockImplementation(async () => { order.push('resync'); return jsonResponse(200, { count: 1, changed: false }); });
    const [first] = sync.notifyStoresChanged(['assembleia']);
    const resync = sync.resyncAll();
    await new Promise((r) => setImmediate(r));
    releaseFirst();
    await Promise.all([first, resync]);
    expect(order[0]).toBe('notify');
  });

  it('nao lider: nao envia', async () => {
    leaderElection.isLeader.mockReturnValue(false);
    expect(await sync.resyncAll()).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('flag ligada sem chave: avisa e nao envia', async () => {
    delete process.env.IPBAN_SAAS_API_KEY;
    expect(await sync.resyncAll()).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ausentes'));
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
