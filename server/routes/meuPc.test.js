'use strict';

/* eslint-disable max-lines-per-function -- describes de teste de rota */

const express = require('express');
const request = require('supertest');

const ADMIN_SECRET = 'segredo-123';
process.env.ADMIN_SECRET = ADMIN_SECRET;

jest.mock('../db-pg', () => ({
  getActiveSelfServiceLinkByHash: jest.fn(),
  createSelfServiceLink: jest.fn(),
  listSelfServiceLinks: jest.fn(),
  revokeSelfServiceLink: jest.fn(),
  touchSelfServiceLink: jest.fn(),
  getMachineById: jest.fn(),
  createCommand: jest.fn(),
  addEvent: jest.fn(),
}));
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/wolRelay', () => {
  class WolError extends Error {
    constructor(code, message) { super(message || code); this.code = code; }
  }
  return { wakeMachine: jest.fn(), WolError };
});

let db;
let wakeMachine;
let WolError;

const MSG_INVALID = 'Link inválido. Peça um novo ao André.';
const TOKEN = 'tok-abc';
const LINK = { id: 7, label: 'Kione', machine_id: 'm-1' };

let app, logger;
beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
  db = require('../db-pg');
  logger = require('../services/logger');
  ({ wakeMachine, WolError } = require('../services/wolRelay'));
  const router = require('./meuPc');
  app = express();
  app.use(express.json());
  app.use('/api/meu-pc', router);
  db.getActiveSelfServiceLinkByHash.mockResolvedValue(LINK);
  db.getMachineById.mockResolvedValue({
    id: 'm-1', hostname: 'KIONE-PC', display_name: 'PC da Kione', status: 'offline', critica: 0, mac: 'aa',
  });
  db.createCommand.mockResolvedValue({ id: 1 });
  db.addEvent.mockResolvedValue();
  db.touchSelfServiceLink.mockResolvedValue();
  wakeMachine.mockResolvedValue({ commandId: 1, relayId: 'r' });
});

const auth = (r) => r.set('Authorization', `Bearer ${TOKEN}`);
const setStatus = (status, extra = {}) => db.getMachineById.mockResolvedValue({
  id: 'm-1', hostname: 'KIONE-PC', display_name: null, status, critica: 0, ...extra,
});

describe('autenticacao', () => {
  test('sem header => 401 texto exato', async () => {
    const res = await request(app).get('/api/meu-pc/status');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ erro: MSG_INVALID });
  });
  test('token desconhecido / revogado => 401', async () => {
    db.getActiveSelfServiceLinkByHash.mockResolvedValue(null);
    const res = await auth(request(app).get('/api/meu-pc/status'));
    expect(res.status).toBe(401);
    expect(res.body.erro).toBe(MSG_INVALID);
  });
  test('maquina apagada => 401', async () => {
    db.getMachineById.mockResolvedValue(null);
    const res = await auth(request(app).get('/api/meu-pc/status'));
    expect(res.status).toBe(401);
    expect(res.body.erro).toBe(MSG_INVALID);
  });
  test('busca pelo sha256 do token, nao pelo token', async () => {
    await auth(request(app).get('/api/meu-pc/status'));
    const arg = db.getActiveSelfServiceLinkByHash.mock.calls[0][0];
    expect(arg).toMatch(/^[0-9a-f]{64}$/);
    expect(arg).not.toBe(TOKEN);
  });
  test('11a tentativa invalida do mesmo IP => 429', async () => {
    db.getActiveSelfServiceLinkByHash.mockResolvedValue(null);
    for (let i = 0; i < 10; i++) {
      const r = await auth(request(app).get('/api/meu-pc/status'));
      expect(r.status).toBe(401);
    }
    const res = await auth(request(app).get('/api/meu-pc/status'));
    expect(res.status).toBe(429);
  });
  test('limite por IP real: forjar o primeiro item do XFF nao escapa', async () => {
    db.getActiveSelfServiceLinkByHash.mockResolvedValue(null);
    for (let i = 0; i < 10; i++) {
      await auth(request(app).get('/api/meu-pc/status')).set('X-Forwarded-For', `1.1.1.${i}, 9.9.9.9`);
    }
    const res = await auth(request(app).get('/api/meu-pc/status')).set('X-Forwarded-For', '5.5.5.5, 9.9.9.9');
    expect(res.status).toBe(429);
    // outro IP real nao e afetado
    const other = await auth(request(app).get('/api/meu-pc/status')).set('X-Forwarded-For', '1.1.1.1, 8.8.8.8');
    expect(other.status).toBe(401);
  });
});

describe('GET /status', () => {
  test('devolve so nome e online', async () => {
    const res = await auth(request(app).get('/api/meu-pc/status'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ nome: 'PC da Kione', online: false });
  });
  test('sem display_name usa hostname; online true', async () => {
    setStatus('online');
    const res = await auth(request(app).get('/api/meu-pc/status'));
    expect(res.body).toEqual({ nome: 'KIONE-PC', online: true });
  });
});

describe('POST /ligar', () => {
  test('offline => 202, usa machine_id do link (ignora corpo), evento e touch', async () => {
    const res = await auth(request(app).post('/api/meu-pc/ligar')).send({ machineId: 'outra' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });
    expect(wakeMachine).toHaveBeenCalledWith('m-1');
    expect(db.addEvent).toHaveBeenCalledWith('m-1', 'self_service_ligar', 'Ligar pedido por Kione (PC do Escritório)');
    expect(db.touchSelfServiceLink).toHaveBeenCalledWith(7);
  });
  test('addEvent falha DEPOIS do WoL enfileirado => 202 mesmo assim (1 wake)', async () => {
    db.addEvent.mockRejectedValue(new Error('pg: caiu'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(202);
    expect(wakeMachine).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalled();
  });
  test('touchSelfServiceLink falha => 202', async () => {
    db.touchSelfServiceLink.mockRejectedValue(new Error('pg: caiu'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(202);
  });
  test('online => 409 e nao chama wake', async () => {
    setStatus('online');
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(409);
    expect(res.body.erro).toBe('O PC já está ligado.');
    expect(wakeMachine).not.toHaveBeenCalled();
  });
  test('NO_RELAY => 409 texto exato', async () => {
    wakeMachine.mockRejectedValue(new WolError('NO_RELAY'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(409);
    expect(res.body.erro).toBe('Nenhum computador do escritório está ligado pra acordar o seu. Chame o André.');
  });
  test('outro WolError => 409 generico', async () => {
    wakeMachine.mockRejectedValue(new WolError('NO_MAC'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(409);
    expect(res.body.erro).toBe('Não consegui ligar. Chame o André.');
  });
  test('2o ligar < 2 min => 429 e wake 1 vez so', async () => {
    await auth(request(app).post('/api/meu-pc/ligar'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(429);
    expect(res.body.erro).toBe('Aguarde um pouco antes de tentar de novo.');
    expect(wakeMachine).toHaveBeenCalledTimes(1);
  });
  test('409 de precondicao nao consome a janela', async () => {
    wakeMachine.mockRejectedValueOnce(new WolError('NO_RELAY'));
    await auth(request(app).post('/api/meu-pc/ligar'));
    const res = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(res.status).toBe(202);
  });
  test('erro inesperado depois de registrar a tentativa: 500 e retry cai na janela', async () => {
    wakeMachine.mockRejectedValueOnce(new Error('db caiu: segredo'));
    const r1 = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(r1.status).toBe(500);
    expect(JSON.stringify(r1.body)).not.toMatch(/segredo|stack/);
    const r2 = await auth(request(app).post('/api/meu-pc/ligar'));
    expect(r2.status).toBe(429);
  });
});

describe('POST /reiniciar', () => {
  test('online => 202 e createCommand reboot', async () => {
    setStatus('online');
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(202);
    expect(db.createCommand).toHaveBeenCalledWith('m-1', 'reboot', {});
    expect(db.addEvent).toHaveBeenCalledWith('m-1', 'self_service_reiniciar', 'Reinício pedido por Kione (PC do Escritório)');
  });
  test('addEvent falha DEPOIS do comando enfileirado => 202 mesmo assim (1 comando)', async () => {
    setStatus('online');
    db.addEvent.mockRejectedValue(new Error('pg: caiu'));
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(202);
    expect(db.createCommand).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalled();
  });
  test('offline => 409', async () => {
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(409);
    expect(res.body.erro).toBe('O PC está desligado. Use Ligar.');
    expect(db.createCommand).not.toHaveBeenCalled();
  });
  test('critica => 409 sem createCommand', async () => {
    setStatus('online', { critica: 1 });
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(409);
    expect(res.body.erro).toBe('Este PC não pode ser reiniciado por aqui. Chame o André.');
    expect(db.createCommand).not.toHaveBeenCalled();
  });
  test('2o em < 10 min => 429', async () => {
    setStatus('online');
    await auth(request(app).post('/api/meu-pc/reiniciar'));
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(429);
    expect(db.createCommand).toHaveBeenCalledTimes(1);
  });
  test('erro do banco => 500 sem stack', async () => {
    setStatus('online');
    db.createCommand.mockRejectedValue(new Error('pg: senha=xyz'));
    const res = await auth(request(app).post('/api/meu-pc/reiniciar'));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/xyz|stack|pg:/);
  });
});

describe('admin', () => {
  const adm = (r) => r.set('X-Admin-Secret', ADMIN_SECRET);
  test('sem secret => 401', async () => {
    const res = await request(app).get('/api/meu-pc/admin/links');
    expect(res.status).toBe(401);
  });
  test('cria link: url com token, grava so o hash', async () => {
    db.createSelfServiceLink.mockResolvedValue({ id: 3 });
    const res = await adm(request(app).post('/api/meu-pc/admin/links')).set('Host', 'dm.exemplo.com')
      .send({ label: 'Kione', machineId: 'm-1' });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe(3);
    expect(res.body.url).toMatch(/^https:\/\/dm\.exemplo\.com\/meu-pc\/#t=[A-Za-z0-9_-]{43}$/);
    const arg = db.createSelfServiceLink.mock.calls[0][0];
    expect(arg).toEqual({ label: 'Kione', machineId: 'm-1', tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(res.body.url).not.toContain(arg.tokenHash);
  });
  test('label longa e cortada em 80 chars', async () => {
    db.createSelfServiceLink.mockResolvedValue({ id: 4 });
    const res = await adm(request(app).post('/api/meu-pc/admin/links')).set('Host', 'dm.exemplo.com')
      .send({ label: 'x'.repeat(200), machineId: 'm-1' });
    expect(res.status).toBe(201);
    expect(db.createSelfServiceLink.mock.calls[0][0].label).toHaveLength(80);
  });
  test('hostname vazio => 500 {error} e nada criado', async () => {
    const hn = jest.spyOn(app.request, 'hostname', 'get').mockReturnValue('');
    try {
      const res = await adm(request(app).post('/api/meu-pc/admin/links')).send({ label: 'K', machineId: 'm-1' });
      expect(res.status).toBe(500);
      expect(res.body.error).toBeTruthy();
      expect(db.createSelfServiceLink).not.toHaveBeenCalled();
    } finally { hn.mockRestore(); }
  });
  test('maquina inexistente => 404; sem label => 400', async () => {
    db.getMachineById.mockResolvedValue(null);
    const r1 = await adm(request(app).post('/api/meu-pc/admin/links')).send({ label: 'K', machineId: 'x' });
    expect(r1.status).toBe(404);
    const r2 = await adm(request(app).post('/api/meu-pc/admin/links')).send({ machineId: 'm-1' });
    expect(r2.status).toBe(400);
    expect(db.createSelfServiceLink).not.toHaveBeenCalled();
  });
  test('lista e revoga', async () => {
    db.listSelfServiceLinks.mockResolvedValue([{ id: 1, label: 'K' }]);
    const l = await adm(request(app).get('/api/meu-pc/admin/links'));
    expect(l.status).toBe(200);
    expect(l.body).toEqual([{ id: 1, label: 'K' }]);
    db.revokeSelfServiceLink.mockResolvedValue(true);
    const d = await adm(request(app).delete('/api/meu-pc/admin/links/1'));
    expect(d.status).toBe(200);
    expect(db.revokeSelfServiceLink).toHaveBeenCalledWith(1);
    db.revokeSelfServiceLink.mockResolvedValue(false);
    const d2 = await adm(request(app).delete('/api/meu-pc/admin/links/9'));
    expect(d2.status).toBe(404);
  });
});
