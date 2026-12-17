'use strict';

/**
 * Integracao de self_service_links contra Postgres real (instancia dev).
 * Pula sem DATABASE_URL. Sem mock de `pg` -- os testes unitarios mockados
 * ficam em db-pg.selfservice.test.js.
 */

const crypto = require('crypto');

const hash = () => crypto.randomBytes(32).toString('hex');

const hasDb = !!process.env.DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;

if (!hasDb) {
  console.warn('[db-pg.selfservice.realdb.test] DATABASE_URL não setada -- suite pulada');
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
