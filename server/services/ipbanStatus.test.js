'use strict';

jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('./logger');
const {
  validateIpbanObject, computeIpbanStatus, collectIpbanUpdates, updateIpbanStatus,
} = require('./ipbanStatus');

describe('ipbanStatus -- validação e resumo', () => {
  it('aceita objeto válido', () => {
    expect(validateIpbanObject({ ipban: 'running', companion: 'stopped' })).toEqual([]);
  });

  it.each([
    ['string', 'running'],
    ['null', null],
    ['array', ['running', 'running']],
    ['estado fora da lista', { ipban: 'paused', companion: 'running' }],
    ['campo faltando', { ipban: 'running' }],
    ['injeção no estado', { ipban: "running'; DROP TABLE machines;--", companion: 'running' }],
  ])('rejeita ipban inválido: %s', (_label, ipban) => {
    expect(validateIpbanObject(ipban).length).toBeGreaterThan(0);
  });

  it.each([
    ['running', 'running', 'ok'],
    ['absent', 'absent', 'absent'],
    ['stopped', 'running', 'off'],
    ['running', 'stopped', 'off'],
    ['running', 'absent', 'off'],
    ['absent', 'running', 'off'],
    ['stopped', 'stopped', 'off'],
  ])('ipban=%s companion=%s vira %s', (ipban, companion, want) => {
    expect(computeIpbanStatus({ ipban, companion })).toBe(want);
  });
});

describe('ipbanStatus -- o que gravar', () => {
  const running = { ipban: 'running', companion: 'running' };

  it('grava só quando mudou', () => {
    expect(collectIpbanUpdates({ ipban_status: null }, running)).toEqual({
      ipban_status: 'ok', ipban_detail: 'IPBan: running, Companion: running',
    });
    expect(collectIpbanUpdates(
      { ipban_status: 'ok', ipban_detail: 'IPBan: running, Companion: running' }, running
    )).toEqual({});
  });

  it('não grava nada sem o campo (agent antigo) ou com campo inválido', () => {
    expect(collectIpbanUpdates({ ipban_status: 'ok' }, undefined)).toEqual({});
    expect(collectIpbanUpdates({ ipban_status: 'ok' }, { ipban: 'x', companion: 'y' })).toEqual({});
  });
});

describe('ipbanStatus -- updateIpbanStatus nunca derruba o heartbeat', () => {
  const machine = { id: 'm1', hostname: 'PC', ipban_status: null, ipban_detail: null };
  beforeEach(() => jest.clearAllMocks());

  it('grava e devolve o que gravou', async () => {
    const db = { updateMachine: jest.fn().mockResolvedValue() };
    const upd = await updateIpbanStatus(db, machine, { ipban: 'running', companion: 'stopped' });
    expect(upd.ipban_status).toBe('off');
    expect(db.updateMachine).toHaveBeenCalledWith('m1', upd);
  });

  it('erro do banco (ex.: coluna ainda não existe) é engolido e logado', async () => {
    const db = { updateMachine: jest.fn().mockRejectedValue(new Error('column "ipban_status" does not exist')) };
    await expect(updateIpbanStatus(db, machine, { ipban: 'running', companion: 'running' })).resolves.toEqual({});
    expect(logger.error).toHaveBeenCalled();
  });

  it('campo inválido é ignorado com aviso, sem gravar', async () => {
    const db = { updateMachine: jest.fn() };
    await expect(updateIpbanStatus(db, machine, { ipban: 'unknown', companion: 'running' })).resolves.toEqual({});
    expect(db.updateMachine).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });
});
