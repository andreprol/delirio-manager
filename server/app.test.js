'use strict';

/**
 * Testes de integração das rotas críticas do servidor.
 * Usa supertest contra o app Express sem bind de porta.
 * Todos os módulos externos (db, websocket, serviços) são mockados.
 */

const request = require('supertest');
const fs      = require('fs');

// ── Mocks de dependências externas ───────────────────────────────────────────
// jest.mock é hoisted automaticamente — não precisa preceder os requires

jest.mock('./db-pg', () => ({
  getMachineByToken:    jest.fn(),
  registerMachine:      jest.fn(),
  getAllMachines:        jest.fn(() => []),
  getMachineById:       jest.fn(),
  getIntegrationsStatus: jest.fn(() => ({ zamak: { syncing: false } })),
  getHourlyMetricsDiag: jest.fn(() => []),
  // /health usa getPool().query(...) direto (não as 142 funções wrapped) --
  // ver app.js. SQL de machines summary usa COUNT/SUM (vem como string do
  // driver pg de verdade, mas aqui simulamos como number mesmo — a rota já
  // faz Number() em cima, então funciona com qualquer um dos dois).
  getPool: jest.fn(() => ({
    query: jest.fn((sql) => {
      if (sql.includes('online')) return Promise.resolve({ rows: [{ total: 10, online: 7, offline: 3 }] });
      return Promise.resolve({ rows: [{ c: 5 }] });
    }),
  })),
  setMachineStatus:     jest.fn(),
  saveMetrics:          jest.fn(),
  updateMachine:        jest.fn(),
  setWolStatus:         jest.fn(),
  insertMetricsHourly:  jest.fn(),
  insertOfflineEvent:   jest.fn(),
  getPendingCommands:   jest.fn(() => []),
  createCommand:        jest.fn(),
  ackCommand:           jest.fn(),
  addEvent:             jest.fn(),
  getCommandById:       jest.fn(() => null),
  getCommandResult:     jest.fn(() => null),
  ncrGetByCommandId:    jest.fn(() => null),
  upsertNFCeRecords:    jest.fn(),
  updateMachineDRStatus: jest.fn(),
  insertDRBackup:       jest.fn(),
  getLatestDbSizeByTable: jest.fn(() => []),
  getDbSizeGrowth:        jest.fn(() => []),
}));

jest.mock('./services/websocket', () => ({
  initWebSocket: jest.fn(),
  broadcast:     jest.fn(),
}));

jest.mock('./services/alertEngine', () => ({
  start:                jest.fn(),
  stop:                 jest.fn(),
  clearOfflineCooldown: jest.fn(),
}));

jest.mock('./services/zamak', () => ({
  isSyncing:          jest.fn(() => false),
  scheduleDailySync:  jest.fn(),
}));

jest.mock('./services/insightEngine', () => ({
  start: jest.fn(),
  stop:  jest.fn(),
}));

jest.mock('./services/metricsEmailReport', () => ({
  scheduleDailyMetricsEmail: jest.fn(),
}));

jest.mock('./services/ncrMonitor', () => ({
  start:              jest.fn(),
  sendNcrResultEmail: jest.fn(),
}));

// blobSas carrega @azure/storage-blob de verdade (ESM em dependência transitiva
// — https-proxy-agent — que o Jest não transforma); mockado aqui como os outros
// serviços pra app.test.js não precisar da lib real só pra subir o app.
jest.mock('./services/blobSas', () => ({
  generateFileTransferUrls: jest.fn(),
  MAX_FILE_BYTES: 2 * 1024 * 1024 * 1024,
}));

// CLOCK_PROXY_* precisam estar definidas ANTES do require('./app') abaixo — rh.js lê
// process.env uma única vez, no load do módulo.
process.env.CLOCK_PROXY_TOKEN = 'test-clock-proxy-token';
process.env.CLOCK_PROXY_URL   = 'http://127.0.0.1:34521';
process.env.INTERNAL_API_KEY  = 'test-internal-key';

// Importa app depois dos mocks
const app = require('./app');
const db  = require('./db-pg');

// ── Helpers ───────────────────────────────────────────────────────────────────

// Cada teste de heartbeat usa um machineId único para evitar interferência
// com o rate-limit (Map em módulo auth.js persiste entre testes no mesmo processo).
let machineCounter = 0;
function freshMachine(overrides = {}) {
  machineCounter++;
  return {
    id:           `machine-test-${machineCounter}`,
    status:       'online',
    hostname:     `PC-TEST-${machineCounter}`,
    mac:          '',
    ip_interno:   '',
    wol_status:   'unknown',
    agent_version: '',
    motherboard:  '',
    os_version:   '',
    dr_last_ok:   null,
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /health
// ─────────────────────────────────────────────────────────────────────────────
// Achado real em produção (12/11/2026): dashboard/src/api.js manda
// X-Admin-Secret (Acesso Remoto/watchlist) e X-Internal-Key de origens de
// browser (ex: dev mode do Dashboard, localhost:5173) -- sem esses 2
// headers na allow-list, o preflight CORS recusa a requisição real ANTES
// dela sair, e o cliente só via "Failed to fetch", sem nenhum detalhe do
// motivo verdadeiro (só aparecia no Console do DevTools).
describe('CORS — Access-Control-Allow-Headers', () => {
  it('inclui X-Admin-Secret e X-Internal-Key, além dos headers já existentes', async () => {
    const res = await request(app).options('/health').expect(200);
    const allowed = res.headers['access-control-allow-headers'].split(',').map((h) => h.trim().toLowerCase());
    expect(allowed).toEqual(expect.arrayContaining([
      'content-type', 'authorization', 'x-agent-version', 'x-admin-secret', 'x-internal-key',
    ]));
  });
});

describe('GET /health', () => {
  it('retorna 200 com campos obrigatórios', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body).toMatchObject({
      status:      'ok',
      version:     expect.any(String),
      uptime:      expect.any(Number),
      uptimeHuman: expect.any(String),
      timestamp:   expect.any(String),
    });
  });

  it('retorna breakdown de machines (total/online/offline)', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body.machines).toEqual({ total: 10, online: 7, offline: 3 });
  });

  it('retorna alertRulesEnabled e pendingCommands numéricos', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body.alertRulesEnabled).toBe(5);
    expect(res.body.pendingCommands).toBe(5);
  });

  it('retorna memory com heapUsedMB e rssMB', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body.memory).toMatchObject({
      heapUsedMB: expect.any(Number),
      rssMB:      expect.any(Number),
    });
  });

  it('uptimeHuman formata segundos como string legível', async () => {
    const res = await request(app).get('/health').expect(200);
    // formato: Xm | Xh Ym | Xd Yh Zm
    expect(res.body.uptimeHuman).toMatch(/^(\d+d \d+h \d+m|\d+h \d+m|\d+m)$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/status/integrations
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/status/integrations', () => {
  it('inclui msGraph.configured como booleano, sem vazar segredo', async () => {
    const res = await request(app).get('/api/status/integrations').expect(200);
    expect(res.body.msGraph).toHaveProperty('configured');
    expect(typeof res.body.msGraph.configured).toBe('boolean');
    expect(JSON.stringify(res.body)).not.toMatch(/clientSecret|refreshToken/i);
  });

  it('inclui whatsapp.configured como booleano, sem vazar o token', async () => {
    const res = await request(app).get('/api/status/integrations').expect(200);
    expect(res.body.whatsapp).toHaveProperty('configured');
    expect(typeof res.body.whatsapp.configured).toBe('boolean');
    expect(JSON.stringify(res.body)).not.toMatch(/accessToken/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/register
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/register', () => {
  beforeEach(() => {
    // ALTO 2 (revisão final de branch, 27/11/2026): registerMachine agora
    // devolve { token, machineId } em vez de só `token` -- ver
    // routes/agent.js (destructuring de machineId: effectiveMachineId).
    db.registerMachine.mockReturnValue({ token: 'tok-abc123', machineId: 'mach-001' });
  });

  it('201 + token quando payload válido', async () => {
    const res = await request(app)
      .post('/api/register')
      .send({ machineId: 'mach-001', hostname: 'PC-BOH', version: '1.5.18' })
      .expect(201);

    expect(res.body).toEqual({ token: 'tok-abc123', machineId: 'mach-001' });
    expect(db.registerMachine).toHaveBeenCalledWith({
      machineId:    'mach-001',
      hostname:     'PC-BOH',
      agentVersion: '1.5.18',
    });
  });

  it('400 quando machineId ausente', async () => {
    const res = await request(app)
      .post('/api/register')
      .send({ hostname: 'PC-BOH' })
      .expect(400);
    expect(res.body.error).toMatch(/machineId/);
  });

  it('400 quando hostname ausente', async () => {
    const res = await request(app)
      .post('/api/register')
      .send({ machineId: 'mach-001' })
      .expect(400);
    expect(res.body.error).toMatch(/hostname/);
  });

  it('500 quando db.registerMachine lança exceção', async () => {
    db.registerMachine.mockImplementationOnce(() => { throw new Error('DB locked'); });
    await request(app)
      .post('/api/register')
      .send({ machineId: 'mach-001', hostname: 'PC-BOH' })
      .expect(500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/heartbeat — middleware auth
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/heartbeat — autenticação', () => {
  it('401 quando Authorization header ausente', async () => {
    const res = await request(app).post('/api/heartbeat').send({}).expect(401);
    expect(res.body.error).toMatch(/ausente/i);
  });

  it('401 quando token inválido', async () => {
    db.getMachineByToken.mockReturnValue(null);
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', 'Bearer tok-invalido')
      .send({})
      .expect(401);
    expect(res.body.error).toMatch(/invalido/i);
  });

  it('401 quando header malformado (sem Bearer)', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', 'Basic abc123')
      .send({})
      .expect(401);
    expect(res.body.error).toMatch(/ausente|invalido/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/heartbeat — rate limit
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/heartbeat — rate limit', () => {
  it('429 na segunda requisição em menos de 5s para a mesma máquina', async () => {
    const machine = freshMachine();
    const token   = `tok-rate-${machine.id}`;
    db.getMachineByToken.mockImplementation(t => t === token ? machine : null);

    await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(200);

    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(429);
    expect(res.body.error).toMatch(/rate limit/i);
  });

  it('200 para máquinas diferentes com o mesmo token pattern', async () => {
    const m1 = freshMachine();
    const m2 = freshMachine();
    db.getMachineByToken
      .mockImplementationOnce(() => m1)
      .mockImplementationOnce(() => m2);

    await request(app)
      .post('/api/heartbeat')
      .set('Authorization', 'Bearer tok-m1')
      .send({})
      .expect(200);

    await request(app)
      .post('/api/heartbeat')
      .set('Authorization', 'Bearer tok-m2')
      .send({})
      .expect(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/heartbeat — validação de payload
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/heartbeat — validação de payload', () => {
  let token;

  beforeEach(() => {
    const machine = freshMachine();
    token = `tok-hb-${machine.id}`;
    db.getMachineByToken.mockImplementation(t => t === token ? machine : null);
  });

  it('200 com payload mínimo (body vazio)', async () => {
    await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
  });

  it('200 com payload completo', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        agentVersion: '1.5.18',
        hostname:     'PC-BOH',
        metrics: { cpu_pct: 45, ram_pct: 60, disk_pct: 33, temp_c: 55, mac: 'AA:BB:CC:DD:EE:FF', ips: ['192.168.1.10'] },
      })
      .expect(200);
    expect(res.body.ok).toBe(true);
    // Sem public/version.json no ambiente de teste: o servidor nao anuncia
    // versao nenhuma (antes do fix de 18/12/2026 anunciava '1.0.0').
    expect(res.body.latestVersion).toBeUndefined();
  });

  it('400 com cpu_pct acima de 100', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({ metrics: { cpu_pct: 150 } })
      .expect(400);
    expect(res.body.details).toEqual(
      expect.arrayContaining([expect.stringMatching(/cpu_pct/)])
    );
  });

  it('400 com ram_pct negativo', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({ metrics: { ram_pct: -5 } })
      .expect(400);
    expect(res.body.details).toEqual(
      expect.arrayContaining([expect.stringMatching(/ram_pct/)])
    );
  });

  it('400 com MAC inválido', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({ metrics: { mac: 'nao-e-mac' } })
      .expect(400);
    expect(res.body.details).toEqual(
      expect.arrayContaining([expect.stringMatching(/mac/)])
    );
  });

  it('400 com múltiplos campos inválidos simultaneamente', async () => {
    const res = await request(app)
      .post('/api/heartbeat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        agentVersion: 'A'.repeat(100),
        metrics: { cpu_pct: 999, ram_pct: -1 },
      })
      .expect(400);
    expect(res.body.details.length).toBeGreaterThanOrEqual(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/update/version
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/update/version', () => {
  // Antes de 18/12/2026 devolvia 200 com o fallback { version: '1.0.0', sha256: '' }
  // -- exatamente o que alimentou o loop de download de 06-14/12. Agora 503.
  it('503 quando version.json ausente (sem fallback 1.0.0)', async () => {
    const res = await request(app).get('/api/update/version').expect(503);
    expect(res.body.version).toBeUndefined();
    expect(res.body.error).toMatch(/version\.json/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/update/publish
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/update/publish', () => {
  const ADMIN_SECRET = 'test-admin-secret-xyz';
  let writeFileSpy;
  let mkdirSpy;
  let readFileSpy;

  beforeEach(() => {
    writeFileSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    mkdirSpy     = jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {});
    // adminAuth lê config.json -- mesmo padrão de 'POST /api/machines/:id/run' abaixo.
    readFileSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) {
        return JSON.stringify({ adminSecret: ADMIN_SECRET });
      }
      return jest.requireActual('fs').readFileSync(p, enc);
    });
  });

  afterEach(() => {
    writeFileSpy.mockRestore();
    mkdirSpy.mockRestore();
    readFileSpy.mockRestore();
  });

  // Fix da RCE de 17/11/2026 -- /publish não tinha autenticação nenhuma
  // (qualquer requisição na URL pública publicava um .exe arbitrário, que o
  // /broadcast em seguida distribuía pras ~130 máquinas de loja).
  it('401 sem X-Admin-Secret', async () => {
    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Agent-Version', '1.5.19')
      .send(Buffer.alloc(2 * 1024 * 1024, 0x4D))
      .expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('400 quando X-Agent-Version header ausente', async () => {
    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send(Buffer.alloc(2 * 1024 * 1024, 0x4D))
      .expect(400);
    expect(res.body.error).toMatch(/X-Agent-Version/);
  });

  it('400 quando X-Agent-Version fora de X.Y.Z (nao toca no disco)', async () => {
    const buf = Buffer.alloc(2 * 1024 * 1024, 0x00);
    buf[0] = 0x4D; buf[1] = 0x5A;
    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .set('X-Agent-Version', '1.10')
      .send(buf)
      .expect(400);
    expect(res.body.error).toMatch(/X-Agent-Version invalido/);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('400 quando binário menor que 1 MB', async () => {
    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .set('X-Agent-Version', '1.5.19')
      .send(Buffer.alloc(512 * 1024, 0x4D))
      .expect(400);
    expect(res.body.error).toMatch(/pequeno/);
  });

  it('400 quando magic bytes não são MZ (0x4D 0x5A)', async () => {
    const buf = Buffer.alloc(2 * 1024 * 1024, 0x00);
    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .set('X-Agent-Version', '1.5.19')
      .send(buf)
      .expect(400);
    expect(res.body.error).toMatch(/magic bytes/i);
  });

  it('200 com sha256 quando binário válido (MZ + tamanho OK)', async () => {
    const buf = Buffer.alloc(2 * 1024 * 1024, 0x00);
    buf[0] = 0x4D; // M
    buf[1] = 0x5A; // Z

    const res = await request(app)
      .post('/api/update/publish')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .set('X-Agent-Version', '1.5.19')
      .send(buf)
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.version).toBe('1.5.19');
    expect(res.body.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(writeFileSpy).toHaveBeenCalledTimes(2); // agent exe + version.json
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// version.json: BOM, arquivo invalido e anuncio de update (incidente 06-14/12/2026)
// ─────────────────────────────────────────────────────────────────────────────
// Incidente real: release-auto.ps1 rodado no PowerShell 5.1 gravou version.json
// com BOM UTF-8, JSON.parse falhava e readVersionInfo caia no fallback
// { version: '1.0.0', sha256: '' } -- ~119 agents baixavam o exe a cada 30 s
// por 8 dias (~R$ 20,9 mil de egress Azure). Estes testes travam: BOM aceito,
// arquivo invalido => nenhum update anunciado, broadcast recusado.
// eslint-disable-next-line max-lines-per-function -- describe de teste de rota
describe('version.json: BOM, invalido e anuncio de update', () => {
  const ADMIN_SECRET = 'test-admin-secret-xyz';
  const VALID_SHA = 'a'.repeat(64);
  let versionContent; // string devolvida pra version.json; undefined => ENOENT
  let readFileSpy;
  let errorSpy;
  let token;

  beforeEach(() => {
    versionContent = undefined;
    readFileSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) {
        return JSON.stringify({ adminSecret: ADMIN_SECRET });
      }
      if (typeof p === 'string' && p.endsWith('version.json')) {
        if (versionContent === undefined) {
          const err = new Error('ENOENT: no such file');
          err.code = 'ENOENT';
          throw err;
        }
        return versionContent;
      }
      return jest.requireActual('fs').readFileSync(p, enc);
    });
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const machine = freshMachine();
    token = `tok-ver-${machine.id}`;
    db.getMachineByToken.mockImplementation(t => t === token ? machine : null);
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    errorSpy.mockRestore();
    jest.clearAllMocks();
  });

  const heartbeat = () => request(app)
    .post('/api/heartbeat')
    .set('Authorization', `Bearer ${token}`)
    .send({})
    .expect(200);

  it('anuncia versao e sha256 com version.json valido', async () => {
    versionContent = JSON.stringify({ version: '1.10.11', sha256: VALID_SHA });
    const res = await heartbeat();
    expect(res.body.latestVersion).toBe('1.10.11');
    expect(res.body.updateInfo).toEqual({ sha256: VALID_SHA });
  });

  it('aceita version.json com BOM UTF-8 (PowerShell 5.1)', async () => {
    versionContent = '\uFEFF' + JSON.stringify({ version: '1.10.11', sha256: VALID_SHA });
    const res = await heartbeat();
    expect(res.body.latestVersion).toBe('1.10.11');
    expect(res.body.updateInfo.sha256).toBe(VALID_SHA);
  });

  it.each([
    ['arquivo ausente', undefined],
    ['JSON invalido', '{ nao e json'],
    ['version fora de X.Y.Z', JSON.stringify({ version: '1.0', sha256: 'a'.repeat(64) })],
    ['version ausente', JSON.stringify({ sha256: 'a'.repeat(64) })],
    ['sha256 vazio', JSON.stringify({ version: '1.10.11', sha256: '' })],
    ['sha256 curto', JSON.stringify({ version: '1.10.11', sha256: 'abc' })],
    ['JSON null', 'null'],
  ])('%s: heartbeat nao anuncia update nenhum (nunca 1.0.0)', async (_nome, content) => {
    versionContent = content;
    const res = await heartbeat();
    expect(res.body.ok).toBe(true);
    expect(res.body.latestVersion).toBeUndefined();
    expect(res.body.updateInfo).toBeUndefined();
  });

  it('GET /api/update/version: 503 com version.json invalido', async () => {
    versionContent = JSON.stringify({ version: '1.10.11', sha256: '' });
    const res = await request(app).get('/api/update/version').expect(503);
    expect(res.body.error).toMatch(/version\.json/);
    expect(res.body.version).toBeUndefined();
  });

  it('GET /api/update/version: 200 com version.json valido com BOM', async () => {
    versionContent = '\uFEFF' + JSON.stringify({ version: '1.10.11', sha256: VALID_SHA });
    const res = await request(app).get('/api/update/version').expect(200);
    expect(res.body.version).toBe('1.10.11');
  });

  it('POST /broadcast: 409 e nenhum comando criado com version.json invalido', async () => {
    versionContent = '{ quebrado';
    const res = await request(app)
      .post('/api/update/broadcast')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({})
      .expect(409);
    expect(res.body.error).toMatch(/version\.json/);
    expect(db.createCommand).not.toHaveBeenCalled();
  });

  it('POST /broadcast: 400 quando targetVersion difere da versao publicada', async () => {
    versionContent = JSON.stringify({ version: '1.10.11', sha256: VALID_SHA });
    const res = await request(app)
      .post('/api/update/broadcast')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({ targetVersion: '1.0.0' })
      .expect(400);
    expect(res.body.error).toMatch(/targetVersion/);
    expect(db.createCommand).not.toHaveBeenCalled();
  });

  it('POST /machine/:id: 409 e nenhum comando criado com version.json invalido', async () => {
    db.getMachineById.mockReturnValueOnce({ id: 'machine-abc' });
    const res = await request(app)
      .post('/api/update/machine/machine-abc')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({})
      .expect(409);
    expect(res.body.error).toMatch(/version\.json/);
    expect(db.createCommand).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/update/broadcast e POST /api/update/machine/:id
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/update/broadcast e /api/update/machine/:id', () => {
  const ADMIN_SECRET = 'test-admin-secret-xyz';
  let readFileSpy;

  beforeEach(() => {
    readFileSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) {
        return JSON.stringify({ adminSecret: ADMIN_SECRET });
      }
      return jest.requireActual('fs').readFileSync(p, enc);
    });
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('401 em /broadcast sem X-Admin-Secret', async () => {
    const res = await request(app).post('/api/update/broadcast').send({}).expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('401 em /machine/:id sem X-Admin-Secret', async () => {
    const res = await request(app).post('/api/update/machine/machine-abc').send({}).expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('200 em /machine/:id com X-Admin-Secret correto', async () => {
    readFileSpy.mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) return JSON.stringify({ adminSecret: ADMIN_SECRET });
      if (typeof p === 'string' && p.endsWith('version.json')) return JSON.stringify({ version: '1.10.11', sha256: 'b'.repeat(64) });
      return jest.requireActual('fs').readFileSync(p, enc);
    });
    db.getMachineById.mockReturnValueOnce({ id: 'machine-abc' });
    db.createCommand.mockReturnValueOnce('cmd-test-id');
    const res = await request(app)
      .post('/api/update/machine/machine-abc')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({})
      .expect(200);
    expect(res.body.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/machines/:id/run
// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/machines/:id/run', () => {
  const ADMIN_SECRET = 'test-admin-secret-xyz';
  let readFileSpy;

  beforeEach(() => {
    readFileSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) {
        return JSON.stringify({ adminSecret: ADMIN_SECRET });
      }
      // outros readFileSync passam normalmente
      return jest.requireActual('fs').readFileSync(p, enc);
    });
    db.createCommand.mockReturnValue('cmd-test-id');
    db.getCommandResult.mockReturnValue({ id: 'cmd-test-id', status: 'pending', result: null, acked_at: null });
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('401 sem X-Admin-Secret', async () => {
    const res = await request(app)
      .post('/api/machines/machine-abc/run')
      .send({ script: 'Write-Output ok' })
      .expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('401 com X-Admin-Secret errado', async () => {
    const res = await request(app)
      .post('/api/machines/machine-abc/run')
      .set('X-Admin-Secret', 'wrong-secret')
      .send({ script: 'Write-Output ok' })
      .expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('404 para machineId desconhecido', async () => {
    db.getMachineById.mockReturnValueOnce(null);
    const res = await request(app)
      .post('/api/machines/nao-existe/run')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({ script: 'Write-Output ok' })
      .expect(404);
    expect(res.body.error).toMatch(/nao encontrada/i);
  });

  it('400 para script vazio', async () => {
    db.getMachineById.mockReturnValueOnce(freshMachine());
    const res = await request(app)
      .post('/api/machines/machine-abc/run')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({ script: '   ' })
      .expect(400);
    expect(res.body.error).toMatch(/script/i);
  });

  it('400 para script ausente', async () => {
    db.getMachineById.mockReturnValueOnce(freshMachine());
    const res = await request(app)
      .post('/api/machines/machine-abc/run')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({})
      .expect(400);
    expect(res.body.error).toMatch(/script/i);
  });

  it('200 quando maquina responde com acked', async () => {
    db.getMachineById.mockReturnValueOnce(freshMachine());
    // Primeira chamada pending, segunda acked
    db.getCommandResult
      .mockReturnValueOnce({ id: 'cmd-test-id', status: 'pending', result: null })
      .mockReturnValueOnce({ id: 'cmd-test-id', status: 'acked', result: 'output-ok', acked_at: new Date().toISOString() });

    jest.useFakeTimers();
    const resPromise = request(app)
      .post('/api/machines/machine-abc/run')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({ script: 'Write-Output ok' });
    // Avanca 1s para cobrir 2 ciclos de 500ms
    await jest.advanceTimersByTimeAsync(1000);
    jest.useRealTimers();

    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.output).toBe('output-ok');
    expect(res.body.commandId).toBe('cmd-test-id');
  });

  it('500 quando maquina retorna failed', async () => {
    db.getMachineById.mockReturnValueOnce(freshMachine());
    db.getCommandResult.mockReturnValue({ id: 'cmd-test-id', status: 'failed', result: 'erro powershell' });

    jest.useFakeTimers();
    const resPromise = request(app)
      .post('/api/machines/machine-abc/run')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .send({ script: 'exit 1' });
    await jest.advanceTimersByTimeAsync(600);
    jest.useRealTimers();

    const res = await resPromise;
    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.output).toBe('erro powershell');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/admin/db-size
// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/admin/db-size', () => {
  const ADMIN_SECRET = 'test-admin-secret-xyz';
  let readFileSpy;

  beforeEach(() => {
    readFileSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (typeof p === 'string' && p.endsWith('config.json')) {
        return JSON.stringify({ adminSecret: ADMIN_SECRET });
      }
      return jest.requireActual('fs').readFileSync(p, enc);
    });
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('401 sem X-Admin-Secret', async () => {
    const res = await request(app).get('/api/admin/db-size').expect(401);
    expect(res.body.error).toMatch(/X-Admin-Secret/i);
  });

  it('200 com X-Admin-Secret correto, marca alertable corretamente', async () => {
    db.getLatestDbSizeByTable.mockResolvedValueOnce([
      { table_name: 'ncr_monitor_emails', bytes_total: 600 * 1024 * 1024, row_count: 1000, snapshot_at: '2026-11-17T00:00:00Z' },
    ]);
    db.getDbSizeGrowth.mockResolvedValueOnce([
      { table_name: 'ncr_monitor_emails', bytesNow: 600 * 1024 * 1024, bytesBefore: 500 * 1024 * 1024, growthBytes: 100 * 1024 * 1024, growthPct: 20, rowsNow: 1000, rowsBefore: 900 },
    ]);

    const res = await request(app)
      .get('/api/admin/db-size')
      .set('X-Admin-Secret', ADMIN_SECRET)
      .expect(200);

    expect(res.body.current[0].table_name).toBe('ncr_monitor_emails');
    expect(res.body.growth[0].alertable).toBe(true); // bytesNow > LARGE_TABLE_BYTES_THRESHOLD (500MB)
    expect(res.body.thresholds.largeTableBytes).toBe(500 * 1024 * 1024);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rotas inexistentes
// ─────────────────────────────────────────────────────────────────────────────
describe('404', () => {
  it('retorna 404 JSON para rota desconhecida', async () => {
    const res = await request(app).get('/api/nao-existe').expect(404);
    expect(res.body.error).toMatch(/nao encontrada/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/rh/clock/:ip/mark-new
// ─────────────────────────────────────────────────────────────────────────────
// Sobe um clock-proxy fake real (não mock de módulo) na porta fixa acima —
// CLOCK_PROXY_URL já foi resolvida no require('./app') do topo do arquivo.
describe('POST /api/rh/clock/:ip/mark-new', () => {
  const http = require('http');
  let fakeClockProxy;

  beforeAll((done) => {
    fakeClockProxy = http.createServer((req, res) => {
      if (req.url === '/clock/192.168.14.151/mark-new') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ip: '192.168.14.151' }));
      }
      if (req.url === '/clock/192.168.99.99/mark-new') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'IP 192.168.99.99 nao esta em CLOCK_IPS' }));
      }
      res.writeHead(404);
      res.end();
    });
    fakeClockProxy.listen(34521, done);
  });

  afterAll((done) => { fakeClockProxy.close(done); });

  it('proxeia a marcação e retorna ok:true', async () => {
    const res = await request(app).post('/api/rh/clock/192.168.14.151/mark-new').set('x-internal-key', 'test-internal-key');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ip: '192.168.14.151' });
  });

  it('repassa erro 400 do clock-proxy com o status e mensagem originais', async () => {
    const res = await request(app).post('/api/rh/clock/192.168.99.99/mark-new').set('x-internal-key', 'test-internal-key');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('IP 192.168.99.99 nao esta em CLOCK_IPS');
  });

  it('rejeita IP mal formado com 400 sem chamar o clock-proxy', async () => {
    const res = await request(app).post('/api/rh/clock/192.168.1.1%2F..%2Fadmin/mark-new').set('x-internal-key', 'test-internal-key');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('IP invalido');
  });
});

describe('GET /api/install-commands', () => {
  it('está montada e exige X-Admin-Secret', async () => {
    await request(app).get('/api/install-commands').expect(401);
  });
});

describe('GET /downloads/dashboard', () => {
  afterEach(() => jest.dontMock('./services/dashboardInstaller'));

  it('pergunta qual é o instalador atual da pasta de updates; 404 se não houver', async () => {
    const findDashboardInstaller = jest.fn(() => null);
    jest.resetModules();
    jest.doMock('./services/dashboardInstaller', () => ({ findDashboardInstaller }));
    const res = await require('supertest')(require('./app')).get('/downloads/dashboard');
    expect(res.status).toBe(404);
    expect(findDashboardInstaller).toHaveBeenCalledWith(expect.stringMatching(/dashboard-updates$/));
  });
});

describe('feature flag FEATURE_LIVE_ACCESS', () => {
  const ORIGINAL = process.env.FEATURE_LIVE_ACCESS;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.FEATURE_LIVE_ACCESS;
    else process.env.FEATURE_LIVE_ACCESS = ORIGINAL;
  });

  it('404 em /api/live/* quando a flag está desligada', async () => {
    delete process.env.FEATURE_LIVE_ACCESS;
    jest.resetModules();
    const request = require('supertest');
    const app = require('./app');
    const res = await request(app).post('/api/live/m1/start').send({ mode: 'shadow' });
    expect(res.status).toBe(404);
  });

  it('rota existe quando a flag está ligada (não 404)', async () => {
    process.env.FEATURE_LIVE_ACCESS = 'true';
    jest.resetModules();
    const request = require('supertest');
    const app = require('./app');
    const res = await request(app).post('/api/live/m1/start').send({ mode: 'shadow' });
    expect(res.status).not.toBe(404);
  });
});

describe('feature flag FEATURE_MEU_PC — pagina /meu-pc/', () => {
  const ORIGINAL = process.env.FEATURE_MEU_PC;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.FEATURE_MEU_PC;
    else process.env.FEATURE_MEU_PC = ORIGINAL;
  });

  it('404 em /meu-pc/ quando a flag esta desligada', async () => {
    delete process.env.FEATURE_MEU_PC;
    jest.resetModules();
    const request = require('supertest');
    const app = require('./app');
    const res = await request(app).get('/meu-pc/');
    expect(res.status).toBe(404);
  });

  it('serve o HTML em /meu-pc/ quando a flag esta ligada', async () => {
    process.env.FEATURE_MEU_PC = 'true';
    jest.resetModules();
    const request = require('supertest');
    const app = require('./app');
    const res = await request(app).get('/meu-pc/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toContain('Seu PC do Escritório');
  });
});
