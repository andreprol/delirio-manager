'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../db-pg', () => ({}));
jest.mock('../services/websocket', () => ({ broadcast: jest.fn() }));
jest.mock('../services/wolRelay', () => {
  class WolError extends Error {
    constructor(code, message) {
      super(message || code);
      this.name = 'WolError';
      this.code = code;
    }
  }
  return { WolError, wakeMachine: jest.fn(), markWolTesting: jest.fn() };
});

const { WolError, wakeMachine } = require('../services/wolRelay');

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
    const res = await request(makeApp()).post('/api/machines/alvo-1/wol');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ commandId: 7, relayId: 'relay-1', targetId: 'alvo-1' });
    expect(wakeMachine).toHaveBeenCalledWith('alvo-1');
  });

  it.each([
    ['NO_RELAY', 'Nenhuma máquina online na mesma rede para retransmitir o sinal'],
    ['NO_MAC', 'MAC ainda não registrado — aguarde o próximo heartbeat'],
    ['NO_TARGET_IP', 'IP de rede local ainda não registrado'],
    ['ALREADY_ONLINE', 'Máquina já está online'],
  ])('409 para %s com a mensagem acordada', async (code, msg) => {
    wakeMachine.mockRejectedValue(new WolError(code, 'texto interno do servico'));
    const res = await request(makeApp()).post('/api/machines/alvo-1/wol');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: msg, code });
  });

  it('404 para NOT_FOUND', async () => {
    wakeMachine.mockRejectedValue(new WolError('NOT_FOUND', 'Maquina nao encontrada'));
    const res = await request(makeApp()).post('/api/machines/x/wol');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.body.error).toBeTruthy();
  });

  it('erro inesperado nao vira 409 (propaga como 500)', async () => {
    wakeMachine.mockRejectedValue(new Error('db caiu'));
    const res = await request(makeApp()).post('/api/machines/x/wol');
    expect(res.status).toBe(500);
  });
});
