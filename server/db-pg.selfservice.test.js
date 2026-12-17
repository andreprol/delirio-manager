'use strict';

/**
 * Testes de self_service_links (link pessoal da pagina "PC do Escritorio").
 *
 * Duas partes:
 *  1. Unit com `pg` mockado -- roda sempre (sem DATABASE_URL), confere SQL e
 *     contrato de retorno das funcoes de db-pg.js.
 *  2. Integracao contra Postgres real (describeDb) -- pula sem DATABASE_URL,
 *     mesmo padrao de db-pg.machines.test.js.
 */

const crypto = require('crypto');

function setupMockedDb(ctx) {
  beforeEach(() => {
    jest.resetModules();
    ctx.query = jest.fn();
    const { query } = ctx;
    jest.doMock('pg', () => ({
      Pool: jest.fn(() => ({ query, on: jest.fn(), end: jest.fn() })),
    }));
    ctx.db = require('./db-pg');
  });
  afterEach(() => { jest.dontMock('pg'); });
}

describe('db-pg self_service_links (pg mockado): escrita', () => {
  const ctx = {};
  setupMockedDb(ctx);

  it('createSelfServiceLink insere e devolve { id } numerico', async () => {
    const { db, query } = ctx;
    query.mockResolvedValue({ rows: [{ id: '7' }] });
    const out = await db.createSelfServiceLink({ label: 'Kione', machineId: 'm1', tokenHash: 'abc' });
    expect(out).toEqual({ id: 7 });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO self_service_links/);
    expect(params).toEqual(['Kione', 'm1', 'abc']);
  });

  it('revokeSelfServiceLink devolve true so se revogou de fato (idempotente: ja revogado = false)', async () => {
    const { db, query } = ctx;
    query.mockResolvedValueOnce({ rowCount: 1 });
    expect(await db.revokeSelfServiceLink(3)).toBe(true);
    expect(query.mock.calls[0][0]).toMatch(/revoked_at IS NULL/);
    query.mockResolvedValueOnce({ rowCount: 0 });
    expect(await db.revokeSelfServiceLink(3)).toBe(false);
  });

  it('touchSelfServiceLink atualiza last_used_at', async () => {
    const { db, query } = ctx;
    query.mockResolvedValue({ rowCount: 1 });
    await expect(db.touchSelfServiceLink(3)).resolves.toBeUndefined();
    expect(query.mock.calls[0][0]).toMatch(/last_used_at\s*=\s*now\(\)/);
    expect(query.mock.calls[0][1]).toEqual([3]);
  });
});

describe('db-pg self_service_links (pg mockado): leitura', () => {
  const ctx = {};
  setupMockedDb(ctx);

  it('getActiveSelfServiceLinkByHash filtra revoked_at IS NULL e devolve null se nao achar', async () => {
    const { db, query } = ctx;
    query.mockResolvedValue({ rows: [] });
    expect(await db.getActiveSelfServiceLinkByHash('h')).toBeNull();
    expect(query.mock.calls[0][0]).toMatch(/revoked_at IS NULL/);
    expect(query.mock.calls[0][1]).toEqual(['h']);

    query.mockResolvedValue({ rows: [{ id: 1, machine_id: 'm1' }] });
    expect(await db.getActiveSelfServiceLinkByHash('h')).toEqual({ id: 1, machine_id: 'm1' });
  });

  it('listSelfServiceLinks nao seleciona token_hash', async () => {
    const { db, query } = ctx;
    query.mockResolvedValue({ rows: [] });
    await db.listSelfServiceLinks();
    expect(query.mock.calls[0][0]).not.toMatch(/token_hash/);
    expect(query.mock.calls[0][0]).not.toMatch(/SELECT \*/);
  });

  it('self_service_links NAO esta em MACHINE_CHILD_TABLES_NO_FK (lista de "apagar no dedup")', () => {
    expect(ctx.db.MACHINE_CHILD_TABLES_NO_FK).not.toContain('self_service_links');
  });
});

const hash = () => crypto.randomBytes(32).toString('hex');

const hasDb = !!process.env.DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;

if (!hasDb) {
  console.warn('[db-pg.selfservice.test] DATABASE_URL não setada -- parte de integracao pulada');
}

describeDb('db-pg self_service_links (Postgres real)', () => {
  let db;
  const createdIds = [];

  beforeAll(() => { db = require('./db-pg'); });
  afterEach(async () => {
    while (createdIds.length) {
      await db.getPool().query('DELETE FROM self_service_links WHERE id=$1', [createdIds.pop()]);
    }
  });

  afterAll(async () => { await db.closePool(); });
  async function mk(label, tokenHash = hash()) {
    const { id } = await db.createSelfServiceLink({ label, machineId: 'm-test', tokenHash });
    createdIds.push(id);
    return { id, tokenHash };
  }

  it('criar -> buscar por hash devolve o link', async () => {
    const { id, tokenHash } = await mk('Kione');
    const row = await db.getActiveSelfServiceLinkByHash(tokenHash);
    expect(row).toMatchObject({ id, label: 'Kione', machine_id: 'm-test', revoked_at: null });
  });

  it('revogar -> busca por hash devolve null', async () => {
    const { id, tokenHash } = await mk('X');
    expect(await db.revokeSelfServiceLink(id)).toBe(true);
    expect(await db.getActiveSelfServiceLinkByHash(tokenHash)).toBeNull();
    expect(await db.revokeSelfServiceLink(id)).toBe(false);
  });

  it('listar nao traz token_hash e touch preenche last_used_at', async () => {
    const { id } = await mk('L');
    await db.touchSelfServiceLink(id);
    const rows = await db.listSelfServiceLinks();
    const mine = rows.find(r => r.id === id);
    expect(mine).toMatchObject({ id: expect.any(Number) });
    expect(mine).not.toHaveProperty('token_hash');
    expect(mine.last_used_at).not.toBeNull();
  });

  it('token_hash e UNIQUE', async () => {
    const { tokenHash } = await mk('A');
    await expect(db.createSelfServiceLink({ label: 'B', machineId: 'm-test', tokenHash })).rejects.toThrow();
  });
});
