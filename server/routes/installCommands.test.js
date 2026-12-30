'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({
  getInstallCommands: jest.fn(),
  saveInstallCommand: jest.fn(),
}));

const db = require('../db-pg');
const router = require('./installCommands');

const ADMIN_SECRET = 'segredo-de-teste';
const ORIGINAL_SECRET = process.env.ADMIN_SECRET;
const SAVED_AT = '2026-12-30T12:00:00.000Z';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/install-commands', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return app;
}

const get = () => request(makeApp()).get('/api/install-commands').set('X-Admin-Secret', ADMIN_SECRET);
const put = (key, body) => request(makeApp()).put(`/api/install-commands/${key}`).set('X-Admin-Secret', ADMIN_SECRET).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ADMIN_SECRET = ADMIN_SECRET;
  db.getInstallCommands.mockResolvedValue([]);
  db.saveInstallCommand.mockImplementation(async (key, command) => ({ key, command, updated_at: SAVED_AT }));
});

afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.ADMIN_SECRET;
  else process.env.ADMIN_SECRET = ORIGINAL_SECRET;
});

describe('autenticação', () => {
  it.each([undefined, 'errado'])('401 sem tocar no banco quando o segredo é %s', async (secret) => {
    const headers = secret ? { 'X-Admin-Secret': secret } : {};
    const read  = await request(makeApp()).get('/api/install-commands').set(headers);
    const write = await request(makeApp()).put('/api/install-commands/agent').set(headers).send({ command: 'x' });

    expect([read.status, write.status]).toEqual([401, 401]);
    expect(db.getInstallCommands).not.toHaveBeenCalled();
    expect(db.saveInstallCommand).not.toHaveBeenCalled();
  });
});

describe('GET /api/install-commands', () => {
  it('devolve as duas chaves, com null no que ainda não foi cadastrado', async () => {
    db.getInstallCommands.mockResolvedValue([{ key: 'agent', command: 'comando-a', updated_at: SAVED_AT }]);
    const res = await get().expect(200);
    expect(res.body).toEqual([
      { key: 'agent',     command: 'comando-a', updatedAt: SAVED_AT },
      { key: 'dashboard', command: null,        updatedAt: null },
    ]);
  });

  it('banco fora do ar vira 500, sem derrubar o processo', async () => {
    db.getInstallCommands.mockRejectedValue(new Error('banco fora'));
    await get().expect(500);
  });
});

describe('PUT /api/install-commands/:key', () => {
  it('salva sem os espaços das pontas e devolve o que ficou gravado', async () => {
    const res = await put('dashboard', { command: '  linha 1\nlinha 2 \n' }).expect(200);
    expect(db.saveInstallCommand).toHaveBeenCalledWith('dashboard', 'linha 1\nlinha 2');
    expect(res.body).toEqual({ key: 'dashboard', command: 'linha 1\nlinha 2', updatedAt: SAVED_AT });
  });

  it.each([
    ['vazio',         { command: '' }],
    ['só espaços',    { command: '  \n ' }],
    ['ausente',       {}],
    ['não é texto',   { command: { a: 1 } }],
    ['longo demais',  { command: 'x'.repeat(4001) }],
  ])('400 quando o comando é %s', async (_nome, body) => {
    await put('agent', body).expect(400);
    expect(db.saveInstallCommand).not.toHaveBeenCalled();
  });

  it('aceita exatamente o tamanho máximo', async () => {
    await put('agent', { command: 'x'.repeat(4000) }).expect(200);
  });

  it.each(['outro', '__proto__', 'constructor'])('404 para a chave %s', async (key) => {
    await put(key, { command: 'x' }).expect(404);
    expect(db.saveInstallCommand).not.toHaveBeenCalled();
  });
});
