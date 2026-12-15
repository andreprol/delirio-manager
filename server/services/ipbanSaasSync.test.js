'use strict';

jest.mock('../db-pg', () => ({ getBlockedIps: jest.fn(), getAllMachines: jest.fn() }));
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
  db.getAllMachines.mockResolvedValue([]);
  global.fetch = jest.fn().mockImplementation(async (url) => (String(url).endsWith('/machines')
    ? jsonResponse(200, { site: 'x', matched: 3, moved: 1, unknown: 2, rejected: [] })
    : jsonResponse(200, { count: 2, changed: true })));
});

describe('pushStore', () => {
  it('envia PUT com a lista sem repeticao e a chave no Authorization', async () => {
    const r = await sync.pushStore('escritorio_central');

    expect(r).toEqual({ store: 'escritorio_central', ok: true, count: 2, changed: true, rejectedCount: 0, rejected: [],
      roster: { ok: true, matched: 3, moved: 1, unknown: 2, rejected: 0 } });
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
    expect(r.roster.ok).toBe(false); // central fora do ar: o roster tambem tenta (e falha) de forma independente
  });

  it('banco falha: devolve erro, nao lanca', async () => {
    db.getBlockedIps.mockRejectedValue(new Error('connection refused'));
    const r = await sync.pushStore('tijuca');
    expect(r).toMatchObject({ ok: false, error: 'connection refused' });
    // a lista negra nao chegou ao central; so o roster (independente) foi enviado
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toMatch(/\/machines$/);
  });

  it('sem URL/chave configuradas: nao chama o central', async () => {
    delete process.env.IPBAN_SAAS_API_KEY;
    const r = await sync.pushStore('tijuca');
    expect(r.ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('pushStore -- lista de maquinas (roster)', () => {
  const machines = [
    { id: 'u1', hostname: 'BOH-ASS', location: 'Assembleia' },
    { id: 'u2', hostname: 'CAIXA-ASS', location: ' Assembleia ' },
    { id: 'u3', hostname: 'BOH-GAV', location: 'Gávea' },
    { id: 'u4', hostname: 'TESTE', location: 'Manutenção' },
    { id: 'u5', hostname: 'x', location: 'assembleia' },
    { id: 'u6', hostname: '', location: 'Assembleia' },
    { id: null, hostname: 'SEM-ID', location: 'Assembleia' },
  ];

  it('envia so as maquinas da loja (location normalizada) com id e hostname', async () => {
    db.getAllMachines.mockResolvedValue(machines);
    global.fetch
      .mockResolvedValueOnce(jsonResponse(200, { count: 2, changed: false }))
      .mockResolvedValueOnce(jsonResponse(200, { site: 'assembleia', matched: 2, moved: 0, unknown: 0, rejected: [] }));
    const r = await sync.pushStore('assembleia');

    const [url, opts] = global.fetch.mock.calls[1];
    expect(url).toBe('https://central.test/api/sites/assembleia/machines');
    expect(opts.method).toBe('PUT');
    expect(opts.headers.Authorization).toBe('Bearer ipbt_test');
    expect(JSON.parse(opts.body)).toEqual({ machines: [
      { externalId: 'u1', hostname: 'BOH-ASS' },
      { externalId: 'u2', hostname: 'CAIXA-ASS' },
      { externalId: 'u5', hostname: 'x' }, // caixa nao importa mais
    ] });
    expect(r.roster).toEqual({ ok: true, matched: 2, moved: 0, unknown: 0, rejected: 0 });
  });

  it('loja sem maquinas manda lista vazia', async () => {
    db.getAllMachines.mockResolvedValue(machines);
    await sync.pushStore('citta');
    expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({ machines: [] });
  });

});

describe('pushStore -- roster, nomes de loja normalizados', () => {
  const machines = [
    { id: 'a1', hostname: 'ASS-1', location: 'Assembléia' },
    { id: 'c1', hostname: 'CIT-1', location: 'Cittá' },
    { id: 'g1', hostname: 'GAV-1', location: ' gávea ' },
    { id: 'm1', hostname: 'MANUT', location: 'Manutenção' },
    { id: 'n1', hostname: 'NIT-1', location: 'Niterói Plaza' },
  ];
  const sentTo = async (key) => {
    db.getAllMachines.mockResolvedValue(machines);
    global.fetch.mockClear();
    await sync.pushStore(key);
    return JSON.parse(global.fetch.mock.calls[1][1].body).machines.map((m) => m.externalId);
  };

  it('Assembléia -> assembleia, Cittá -> citta, " gávea " -> gavea', async () => {
    expect(await sentTo('assembleia')).toEqual(['a1']);
    expect(await sentTo('citta')).toEqual(['c1']);
    expect(await sentTo('gavea')).toEqual(['g1']);
  });

  it('Manutencao nao casa com loja nenhuma; outra loja nao recebe maquina alheia', async () => {
    const all = [];
    for (const store of ['assembleia', 'citta', 'gavea', 'tijuca', 'barra_shopping']) all.push(...await sentTo(store));
    expect(all).not.toContain('m1');
    expect(await sentTo('tijuca')).toEqual([]);
  });

  it('normalizeStoreName: sem acento, minusculo, trim', () => {
    expect(sync.normalizeStoreName('  Città ')).toBe('citta');
    expect(sync.normalizeStoreName(null)).toBe('');
  });
});

describe('pushStore -- roster, falhas', () => {
  it('lista negra recusada (HTTP 500): roster ainda enviado e reportado', async () => {
    global.fetch.mockImplementation(async (url) => (String(url).endsWith('/machines')
      ? jsonResponse(200, { matched: 5, moved: 0, unknown: 1 })
      : jsonResponse(500, {})));
    const r = await sync.pushStore('assembleia');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('HTTP 500');
    expect(r.roster).toEqual({ ok: true, matched: 5, moved: 0, unknown: 1, rejected: 0 });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('getBlockedIps lancando: roster ainda enviado e reportado', async () => {
    db.getBlockedIps.mockRejectedValue(new Error('banco fora'));
    db.getAllMachines.mockResolvedValue([{ id: 'u1', hostname: 'BOH-ASS', location: 'Assembleia' }]);
    const r = await sync.pushStore('assembleia');
    expect(r).toMatchObject({ ok: false, error: 'banco fora' });
    expect(r.roster.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ machines: [{ externalId: 'u1', hostname: 'BOH-ASS' }] });
  });

});

describe('pushStore -- roster, falhas do roster', () => {
  it('central fora do ar so no roster: lista negra continua ok', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(200, { count: 2, changed: true }))
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    const r = await sync.pushStore('assembleia');
    expect(r.ok).toBe(true);
    expect(r.roster).toEqual({ ok: false, error: 'ECONNRESET' });
  });

  it('roster recusado (404) vira roster.ok false com o status', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(200, { count: 2, changed: true }))
      .mockResolvedValueOnce(jsonResponse(404, { error: 'site' }));
    const r = await sync.pushStore('assembleia');
    expect(r.ok).toBe(true);
    expect(r.roster.ok).toBe(false);
    expect(r.roster.error).toContain('HTTP 404');
  });

  it('getAllMachines lancando: roster ok false, lista negra segue', async () => {
    db.getAllMachines.mockRejectedValue(new Error('db caiu'));
    const r = await sync.pushStore('assembleia');
    expect(r.ok).toBe(true);
    expect(r.roster).toEqual({ ok: false, error: 'db caiu' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('falha do roster vira aviso no log', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(200, { count: 2, changed: false }))
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    await Promise.all(sync.notifyStoresChanged(['assembleia']));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lista de maquinas'));
  });

  it('flag desligada: notify nao envia nada (nem roster)', async () => {
    process.env.FEATURE_IPBAN_SAAS_SYNC = 'false';
    sync.notifyStoresChanged(['assembleia']);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.getAllMachines).not.toHaveBeenCalled();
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
    expect(global.fetch).toHaveBeenCalledTimes(4); // 2 lojas x (lista negra + roster)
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

  it('maquinas recusadas no roster viram aviso com a loja e a contagem', async () => {
    global.fetch.mockImplementation(async (url) => (String(url).endsWith('/machines')
      ? jsonResponse(200, { site: 'tijuca', matched: 1, moved: 0, unknown: 0, rejected: 2 })
      : jsonResponse(200, { count: 1, changed: false })));
    const [r] = await Promise.all(sync.notifyStoresChanged(['tijuca']));
    expect(r.roster.rejected).toBe(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/loja tijuca: central recusou 2 maquina/));
  });

  it('roster sem recusa nao gera aviso', async () => {
    global.fetch.mockImplementation(async (url) => (String(url).endsWith('/machines')
      ? jsonResponse(200, { site: 'tijuca', matched: 1, moved: 0, unknown: 0, rejected: 0 })
      : jsonResponse(200, { count: 1, changed: false })));
    await Promise.all(sync.notifyStoresChanged(['tijuca']));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('falha do central vira aviso no log', async () => {
    global.fetch.mockRejectedValue(new Error('ECONNREFUSED'));
    await Promise.all(sync.notifyStoresChanged(['tijuca']));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });
});

describe('resyncAll -- roster recusado', () => {
  it('reenvio avisa maquinas recusadas no roster por loja', async () => {
    global.fetch.mockImplementation(async (url) => (String(url).endsWith('/rio_sul/machines')
      ? jsonResponse(200, { matched: 0, moved: 0, unknown: 0, rejected: 3 })
      : jsonResponse(200, { count: 2, changed: false, matched: 0, moved: 0, unknown: 0, rejected: 0 })));
    await sync.resyncAll();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/loja rio_sul: central recusou 3 maquina/));
  });
});

describe('resyncAll', () => {
  it('lider: envia todas as 10 lojas e resume falhas num aviso so', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(500, {}))
      .mockResolvedValue(jsonResponse(200, { count: 2, changed: false }));
    const results = await sync.resyncAll();
    expect(results).toHaveLength(10);
    expect(global.fetch).toHaveBeenCalledTimes(20); // 10 listas negras + 10 rosters (roster sai mesmo com a lista negra falha)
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
