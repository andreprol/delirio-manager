'use strict';

/**
 * Integração de install_commands contra Postgres real (instância dev, com as
 * migrations aplicadas). Pula sem DATABASE_URL.
 */

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const KEY = 'teste-install-commands';

describeDb('db-pg install_commands (Postgres real)', () => {
  let db;
  const clean = () => db.getPool().query('DELETE FROM install_commands WHERE key = $1', [KEY]);
  const find  = async () => (await db.getInstallCommands()).filter((row) => row.key === KEY);

  beforeAll(() => { db = require('./db-pg'); });
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await db.closePool();
  });

  it('salvar de novo troca o texto e a data, sem duplicar a linha', async () => {
    const first = await db.saveInstallCommand(KEY, 'comando 1');
    const text  = 'irm "https://exemplo.test/x" | iex; $a=\'ç\'\nlinha 2';
    const second = await db.saveInstallCommand(KEY, text);

    expect(second).toMatchObject({ key: KEY, command: text });
    expect(second.updated_at.getTime()).toBeGreaterThanOrEqual(first.updated_at.getTime());
    expect(await find()).toEqual([second]);
  });
});
