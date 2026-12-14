'use strict';

/**
 * Selo "IPBan OK/OFF" (agent >= 1.10.10): POST /api/heartbeat com o campo
 * `ipban` grava machines.ipban_status/ipban_detail; heartbeat sem o campo
 * (agent antigo) continua 200 e não toca nas colunas. Postgres real (mesmo
 * padrão describeDb de agent.rekey.test.js).
 */

const express = require('express');
const request = require('supertest');
const crypto  = require('crypto');

jest.mock('../services/leaderElection', () => ({ isLeader: () => true }));

const hasDb = !!process.env.DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;

if (!hasDb) {
  console.warn('[agent.ipban.test] DATABASE_URL não setada -- suite pulada (ver .env.postgres.example)');
}

// Estado compartilhado pelos 2 describes abaixo (helpers fora do describe pra
// manter cada bloco dentro do max-lines-per-function do ESLint).
let db, app;
const created = [];

async function newMachine() {
  const id = crypto.randomUUID();
  created.push(id);
  const { token } = await db.registerMachine({
    machineId: id, hostname: `IPBAN-TEST-${id.slice(0, 8)}`, agentVersion: '1.10.10',
  });
  return { id, token };
}

function heartbeat(m, extra) {
  return request(app)
    .post('/api/heartbeat')
    .set('Authorization', `Bearer ${m.token}`)
    .send({ machineId: m.id, token: m.token, agentVersion: '1.10.10', ...extra });
}

async function ipbanCols(id) {
  const { rows } = await db.getPool().query(
    'SELECT ipban_status, ipban_detail FROM machines WHERE id=$1', [id]
  );
  return rows[0];
}

if (hasDb) {
  beforeAll(() => {
    db = require('../db-pg');
    app = express();
    app.use(express.json());
    app.use('/api', require('./agent'));
  });

  afterEach(async () => {
    const pool = db.getPool();
    while (created.length) {
      const id = created.pop();
      await pool.query('DELETE FROM metrics WHERE machine_id=$1', [id]);
      await pool.query('DELETE FROM machines WHERE id=$1', [id]);
    }
  });

  afterAll(async () => {
    await db.closePool();
  });
}

describeDb('POST /api/heartbeat -- campo ipban grava o selo', () => {
  it('grava ok quando os dois serviços rodam', async () => {
    const m = await newMachine();
    const res = await heartbeat(m, { ipban: { ipban: 'running', companion: 'running' } });
    expect(res.status).toBe(200);
    expect(await ipbanCols(m.id)).toEqual({
      ipban_status: 'ok', ipban_detail: 'IPBan: running, Companion: running',
    });
  });

  it('grava off quando o Companion está parado', async () => {
    const m = await newMachine();
    const res = await heartbeat(m, { ipban: { ipban: 'running', companion: 'stopped' } });
    expect(res.status).toBe(200);
    expect((await ipbanCols(m.id)).ipban_status).toBe('off');
  });

  it('grava absent quando nada está instalado', async () => {
    const m = await newMachine();
    await heartbeat(m, { ipban: { ipban: 'absent', companion: 'absent' } });
    expect((await ipbanCols(m.id)).ipban_status).toBe('absent');
  });
});

describeDb('POST /api/heartbeat -- campo ipban: compatibilidade e erros', () => {
  it('heartbeat sem ipban (agent antigo) é 200 e deixa as colunas NULL', async () => {
    const m = await newMachine();
    const res = await heartbeat(m, {});
    expect(res.status).toBe(200);
    expect(await ipbanCols(m.id)).toEqual({ ipban_status: null, ipban_detail: null });
  });

  it('ipban inválido é ignorado: heartbeat 200, máquina online, nada gravado', async () => {
    const m = await newMachine();
    const res = await heartbeat(m, { ipban: { ipban: 'hacked', companion: 'running' } });
    expect(res.status).toBe(200);
    expect((await ipbanCols(m.id)).ipban_status).toBeNull();
  });

  it('falha ao gravar o ipban (ex.: migration ainda não rodou) não derruba o heartbeat', async () => {
    const m = await newMachine();
    const spy = jest.spyOn(db, 'updateMachine')
      .mockRejectedValueOnce(new Error('column "ipban_status" does not exist'));
    const res = await heartbeat(m, { ipban: { ipban: 'running', companion: 'running' } });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});
