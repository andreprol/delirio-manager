'use strict';

/**
 * Trava de segurança das rotas de LEITURA que devolvem saída/segredo de
 * comando (23/12/2026): GET /commands, /events, /aloha e /win-events
 * respondiam pela URL pública sem autenticação, e /commands devolvia o
 * `params` cru — com companionToken de sessão ao vivo e o corpo de scripts
 * run_powershell (às vezes uma URL assinada). Estes testes travam dois
 * comportamentos: exigir X-Admin-Secret e nunca devolver token/script.
 *
 * Desde 30/12/2026 trava também as rotas que ALTERAM a máquina.
 *
 * Sem Postgres: db-pg é mockado (mesmo padrão de healthz.test.js).
 */

jest.mock('../db-pg', () => ({
  getCommandHistory: jest.fn(),
  getEvents:         jest.fn(),
  getLastAlohaScan:  jest.fn(),
  getWinEvents:      jest.fn(),
  getMachineById:    jest.fn(),
  getMetrics:        jest.fn(),
  getAllMachines:    jest.fn(),
  createCommand:     jest.fn(),
  addEvent:          jest.fn(),
  updateMachine:     jest.fn(),
  deleteMachine:     jest.fn(),
}));
jest.mock('../services/wolRelay', () => ({
  WolError:       class WolError extends Error {},
  wakeMachine:    jest.fn(),
  markWolTesting: jest.fn(),
  isHomeNetwork:  () => false,
}));

const express = require('express');
const request = require('supertest');
const db      = require('../db-pg');
const { wakeMachine } = require('../services/wolRelay');

const SECRET = 'segredo-123'; // senha de teste da allowlist de tools/dados-sensiveis.cjs
const auth = { 'X-Admin-Secret': SECRET };

process.env.ADMIN_SECRET = SECRET;
const app = express();
app.use(express.json());
app.use('/api/machines', require('./machines'));
app.use('/api', require('./winEvents'));

beforeEach(() => jest.clearAllMocks());

describe.each([
  ['GET /commands',   '/api/machines/m1/commands'],
  ['GET /events',     '/api/machines/m1/events'],
  ['GET /aloha',      '/api/machines/m1/aloha'],
  ['GET /win-events', '/api/machines/m1/win-events'],
])('%s exige X-Admin-Secret', (_label, url) => {
  it('401 sem o cabeçalho', async () => {
    expect((await request(app).get(url)).status).toBe(401);
  });
  it('401 com segredo errado', async () => {
    expect((await request(app).get(url).set('X-Admin-Secret', 'errado')).status).toBe(401);
  });
});

// 30/12/2026: estas rotas aceitavam qualquer requisição da internet.
describe.each([
  ['reiniciar',   'post',   '/api/machines/m1/commands', { type: 'reboot' },       201, () => db.createCommand],
  ['desligar',    'post',   '/api/machines/m1/commands', { type: 'shutdown' },     201, () => db.createCommand],
  ['desinstalar', 'post',   '/api/machines/m1/commands', { type: 'uninstall' },    201, () => db.createCommand],
  ['ligar',       'post',   '/api/machines/m1/wol',      undefined,                201, () => wakeMachine],
  ['editar',      'put',    '/api/machines/m1',          { displayName: 'Caixa' }, 200, () => db.updateMachine],
  ['excluir',     'delete', '/api/machines/m1',          undefined,                200, () => db.deleteMachine],
])('%s exige X-Admin-Secret', (_label, method, url, body, okStatus, efeito) => {
  beforeEach(() => {
    db.getMachineById.mockResolvedValue({ id: 'm1', critica: 0 });
    db.createCommand.mockResolvedValue(1);
    wakeMachine.mockResolvedValue({ commandId: 1, relayId: 'r1' });
  });
  const send = (headers) => request(app)[method](url).set(headers).send(body);

  it.each([['sem senha', {}], ['senha errada', { 'X-Admin-Secret': 'errado' }]])('401 %s e nada acontece', async (_l, headers) => {
    expect((await send(headers)).status).toBe(401);
    expect(efeito()).not.toHaveBeenCalled();
    expect(db.getMachineById).not.toHaveBeenCalled();
  });
  it('com a senha certa funciona', async () => {
    expect((await send(auth)).status).toBe(okStatus);
    expect(efeito()).toHaveBeenCalledTimes(1);
  });
});

describe('respostas de leitura com senha', () => {
  it('GET /commands não devolve token nem corpo de script', async () => {
    db.getCommandHistory.mockResolvedValue([
      { id: 'c1', type: 'start-live-session', status: 'acked', result: 'OUTPUT-SECRETO',
        params: JSON.stringify({ sessionId: 's1', mode: 'normal', companionToken: 'TOKEN-SECRETO', dashboardToken: 'DASH-SECRETO' }) },
      { id: 'c2', type: 'run_powershell', status: 'acked',
        params: JSON.stringify({ script: 'Invoke-WebRequest "https://blob?sig=ASSINATURA-SECRETA"' }) },
      { id: 'c3', type: 'dr-setup', status: 'acked',
        params: JSON.stringify({ sas_token: 'https://dtmanagerdr.blob.core.windows.net/deploy?sig=SAS-SECRETO' }) },
    ]);
    const res = await request(app).get('/api/machines/m1/commands').set(auth);
    expect(res.status).toBe(200);
    const corpo = JSON.stringify(res.body);
    expect(corpo).not.toContain('TOKEN-SECRETO');
    expect(corpo).not.toContain('DASH-SECRETO');
    expect(corpo).not.toContain('ASSINATURA-SECRETA');
    expect(corpo).not.toContain('SAS-SECRETO'); // sas_token do dr-setup
    expect(corpo).not.toContain('OUTPUT-SECRETO'); // coluna result nunca sai
    // o resto do comando continua visível para o admin
    expect(res.body[0].id).toBe('c1');
    expect(JSON.parse(res.body[0].params).sessionId).toBe('s1');
  });

  it('GET /events devolve 200', async () => {
    db.getEvents.mockResolvedValue([{ id: 1, type: 'command_ok', details: 'ok' }]);
    const res = await request(app).get('/api/machines/m1/events').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});
