'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({
  getMachineById: jest.fn(),
  createCommand:  jest.fn(),
  addEvent:       jest.fn(),
}));
jest.mock('../services/websocket', () => ({ broadcast: jest.fn() }));
jest.mock('../services/wolRelay', () => {
  class WolError extends Error {
    constructor(code, message) {
      super(message || code);
      this.name = 'WolError';
      this.code = code;
    }
  }
  return {
    WolError,
    wakeMachine:    jest.fn(),
    markWolTesting: jest.fn(),
    isHomeNetwork:  (m) => m?.subnet === 'domestica',
  };
});

const db = require('../db-pg');
const { WolError, wakeMachine, markWolTesting } = require('../services/wolRelay');

const SECRET = 'segredo-123'; // senha de teste da allowlist de tools/dados-sensiveis.cjs
process.env.ADMIN_SECRET = SECRET;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/machines', require('./machines'));
  return app;
}

describe('POST /api/machines/:id/wol', () => {
  beforeEach(() => jest.clearAllMocks());

  it('201 com commandId, relayId e targetId', async () => {
    wakeMachine.mockResolvedValue({ commandId: 7, relayId: 'relay-1' });
    const res = await request(makeApp()).post('/api/machines/alvo-1/wol').set('X-Admin-Secret', SECRET);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ commandId: 7, relayId: 'relay-1', targetId: 'alvo-1' });
    expect(wakeMachine).toHaveBeenCalledWith('alvo-1');
  });

  it.each([
    ['NO_RELAY', 'Nenhuma máquina online na mesma rede para retransmitir o sinal'],
    ['NO_MAC', 'MAC ainda não registrado — aguarde o próximo heartbeat'],
    ['NO_TARGET_IP', 'IP de rede local ainda não registrado'],
    ['ALREADY_ONLINE', 'Máquina já está online'],
    ['HOME_NETWORK', 'Máquina em rede doméstica: não dá para usar Wake-on-LAN'],
  ])('409 para %s com a mensagem acordada', async (code, msg) => {
    wakeMachine.mockRejectedValue(new WolError(code, 'texto interno do servico'));
    const res = await request(makeApp()).post('/api/machines/alvo-1/wol').set('X-Admin-Secret', SECRET);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: msg, code });
  });

  it('404 para NOT_FOUND', async () => {
    wakeMachine.mockRejectedValue(new WolError('NOT_FOUND', 'Maquina nao encontrada'));
    const res = await request(makeApp()).post('/api/machines/x/wol').set('X-Admin-Secret', SECRET);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.body.error).toBeTruthy();
  });

  it('erro inesperado nao vira 409 (propaga como 500)', async () => {
    wakeMachine.mockRejectedValue(new Error('db caiu'));
    const res = await request(makeApp()).post('/api/machines/x/wol').set('X-Admin-Secret', SECRET);
    expect(res.status).toBe(500);
  });
});

// Dashboard anterior a 1.0.143 escolhe o relay sozinho (so pelo grupo) e manda
// o 'wol' direto por esta rota, sem passar pelo planWol.
describe('POST /api/machines/:id/commands com type wol', () => {
  const body = { type: 'wol', params: { mac: 'AA:BB:CC:DD:EE:FF', targetId: 'alvo-1' } };
  const post = (payload) => request(makeApp()).post('/api/machines/relay-1/commands').set('X-Admin-Secret', SECRET).send(payload);

  beforeEach(() => {
    jest.clearAllMocks();
    db.createCommand.mockResolvedValue(9);
  });

  it('PC em rede domestica => 409 HOME_NETWORK e nada e enviado', async () => {
    db.getMachineById.mockResolvedValue({ id: 'relay-1', subnet: 'domestica' });
    const res = await post(body);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('HOME_NETWORK');
    expect(db.createCommand).not.toHaveBeenCalled();
    expect(markWolTesting).not.toHaveBeenCalled();
  });
  it('alvo em rede domestica => 409, mesmo com relay do escritorio', async () => {
    db.getMachineById.mockImplementation(async (id) => ({ id, subnet: id === 'alvo-1' ? 'domestica' : '' }));
    const res = await post(body);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('HOME_NETWORK');
    expect(db.createCommand).not.toHaveBeenCalled();
    expect(markWolTesting).not.toHaveBeenCalled();
  });
  it('wol sem targetId ou com alvo desconhecido nao quebra', async () => {
    db.getMachineById.mockImplementation(async (id) => (id === 'relay-1' ? { id, subnet: '' } : undefined));
    expect((await post({ type: 'wol' })).status).toBe(201);
    expect((await post(body)).status).toBe(201);
  });
  it('PC sem a marca continua enviando', async () => {
    db.getMachineById.mockResolvedValue({ id: 'relay-1', subnet: '' });
    expect((await post(body)).status).toBe(201);
    expect(db.createCommand).toHaveBeenCalledWith('relay-1', 'wol', body.params);
  });
  it('a marca so bloqueia wol: reiniciar continua funcionando', async () => {
    db.getMachineById.mockResolvedValue({ id: 'relay-1', subnet: 'domestica' });
    expect((await post({ type: 'reboot' })).status).toBe(201);
  });
});
