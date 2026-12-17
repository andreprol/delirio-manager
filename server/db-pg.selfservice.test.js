'use strict';

/**
 * Testes de self_service_links (link pessoal da pagina "PC do Escritorio").
 *
 * Unit com `pg` mockado -- roda sempre (sem DATABASE_URL), confere SQL e
 * contrato de retorno das funcoes de db-pg.js. A integracao contra Postgres
 * real fica em db-pg.selfservice.realdb.test.js (jest.mock('pg') e hoisted
 * para o arquivo inteiro, entao nao pode conviver com o banco real).
 */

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
