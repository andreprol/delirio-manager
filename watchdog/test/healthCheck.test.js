'use strict';

const { checkHealth } = require('../src/healthCheck');

describe('checkHealth', () => {
  afterEach(() => jest.restoreAllMocks());

  test('retorna ok=true quando o endpoint responde 200 com db:true', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, db: true, leader: true }),
    });
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: true, ok: true, db: true, leader: true, status: 200 });
  });

  test('retorna reachable=true, ok=false quando o app responde mas db:false (degradado, nao morto)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ ok: false, db: false, error: 'timeout apos 2000ms' }),
    });
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: true, ok: false, db: false, leader: false, status: 503 });
  });

  test('retorna reachable=false quando a requisicao falha (timeout/conexao recusada)', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: false, ok: false, db: false, leader: false, status: null });
  });

  test('retorna reachable=false (nao degradado) quando o fetch resolve mas o body trava e o timeout aborta no meio da leitura do json', async () => {
    global.fetch = jest.fn().mockImplementation((_url, { signal }) =>
      Promise.resolve({
        ok: true,
        status: 200,
        // headers chegaram (fetch resolveu), mas o body nunca termina de chegar --
        // json() so rejeita quando o AbortController estoura o timeout.
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      })
    );
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 50 });
    expect(r).toEqual({ reachable: false, ok: false, db: false, leader: false, status: null });
  });
});
