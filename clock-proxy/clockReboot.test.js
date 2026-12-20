'use strict';

const { parseShellyDevices, createRebootService, sanitizeTriggeredBy } = require('./clockReboot');
const { ClockQueue } = require('./clockQueue');

const IP = '192.168.15.151';
const DEV = { host: '192.168.15.200', realm: 'shelly1pmminig4-000000000000', ha1: '0'.repeat(64) };

// Fila falsa sequencial por IP (mesma semantica do ClockQueue.run).
function fakeQueue() {
  const tails = new Map();
  return {
    run(ip, fn) {
      const prev = tails.get(ip) || Promise.resolve();
      const p = prev.catch(() => {}).then(fn);
      tails.set(ip, p);
      return p;
    },
  };
}

// sleep padrao do teste resolve na hora: a espera pos-reinicio nao segura a fila.
function setup({ rpc, startAt = 1_000_000, queue = fakeQueue(), sleep = jest.fn().mockResolvedValue(), ...opts } = {}) {
  let t = startAt;
  const rpcMock = rpc || jest.fn().mockResolvedValue({ was_on: true });
  const clientFactory = jest.fn(() => ({ rpc: rpcMock }));
  const svc = createRebootService({ devices: { [IP]: DEV }, queue, clientFactory, now: () => t, sleep, ...opts });
  return { svc, rpcMock, clientFactory, sleep, advance: (ms) => { t += ms; } };
}

// Uma unhandled rejection derruba o clock-proxy (Node sai com codigo 1).
function trackUnhandled() {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return { seen, stop: () => process.removeListener('unhandledRejection', handler) };
}
const flush = () => new Promise((r) => setTimeout(r, 20));
const timeoutError = () => Object.assign(new Error('Switch.Set: sem resposta do Shelly x (timeout apos 8000ms)'), { timeout: true });

describe('parseShellyDevices', () => {
  it('vazio/ausente -> {}', () => {
    expect(parseShellyDevices('')).toEqual({});
    expect(parseShellyDevices(undefined)).toEqual({});
    expect(parseShellyDevices('   ')).toEqual({});
  });
  it('JSON valido', () => {
    expect(parseShellyDevices(JSON.stringify({ [IP]: DEV }))).toEqual({ [IP]: DEV });
  });
  it('JSON invalido -> lanca', () => {
    expect(() => parseShellyDevices('{nao e json')).toThrow(/JSON valido/);
  });
  it('entrada sem campo -> lanca citando o campo', () => {
    expect(() => parseShellyDevices(JSON.stringify({ [IP]: { host: 'x', realm: 'y' } }))).toThrow(/ha1/);
  });
  it('realm so com espacos -> lanca citando o IP do relogio', () => {
    expect(() => parseShellyDevices(JSON.stringify({ [IP]: { ...DEV, realm: '  ' } })))
      .toThrow(new RegExp(`${IP.replace(/\./g, '\\.')}.*realm`));
  });
  it.each(['shelly.local', '192.168.15', '192.168.15.300', '192.168.15.200:0', '192.168.15.200:99999', 'http://192.168.15.200'])(
    'host %p invalido -> lanca citando o IP do relogio', (host) => {
      expect(() => parseShellyDevices(JSON.stringify({ [IP]: { ...DEV, host } }))).toThrow(new RegExp(`${IP}.*host`));
    });
  it('host com porta e valido', () => {
    const dev = { ...DEV, host: '192.168.15.200:8080' };
    expect(parseShellyDevices(JSON.stringify({ [IP]: dev }))).toEqual({ [IP]: dev });
  });
  it.each(['abc', '0'.repeat(63), 'g'.repeat(64)])('ha1 %p invalido -> lanca citando o IP sem vazar o valor', (ha1) => {
    let msg;
    try { parseShellyDevices(JSON.stringify({ [IP]: { ...DEV, ha1 } })); } catch (err) { msg = err.message; }
    expect(msg).toMatch(new RegExp(`${IP}.*ha1`));
    expect(msg).not.toContain(ha1);
  });
  it('ha1 em maiusculas e valido', () => {
    const dev = { ...DEV, ha1: 'ABCDEF0123456789'.repeat(4) };
    expect(parseShellyDevices(JSON.stringify({ [IP]: dev }))).toEqual({ [IP]: dev });
  });
});

describe('createRebootService', () => {
  it('isAvailable reflete os devices', () => {
    const { svc } = setup();
    expect(svc.isAvailable(IP)).toBe(true);
    expect(svc.isAvailable('10.0.0.1')).toBe(false);
  });

  it('happy path chama Switch.Set com os params certos', async () => {
    const { svc, rpcMock, clientFactory } = setup();
    const r = await svc.reboot(IP, 15);
    expect(clientFactory).toHaveBeenCalledWith(DEV);
    expect(rpcMock).toHaveBeenCalledWith('Switch.Set', { id: 0, on: false, toggle_after: 15 });
    expect(r).toEqual({ wasOn: true, offSeconds: 15, at: new Date(1_000_000).toISOString() });
  });

  it('IP sem device -> 404', async () => {
    const { svc, rpcMock } = setup();
    await expect(svc.reboot('10.0.0.1', 10)).rejects.toMatchObject({ statusCode: 404 });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([4, 61, 'abc', 10.5, null])('offSeconds %p -> 400', async (v) => {
    const { svc, rpcMock } = setup();
    await expect(svc.reboot(IP, v)).rejects.toMatchObject({ statusCode: 400 });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('segundo reboot antes de 5 min -> 429 com retryAfterSec; depois de 5 min -> ok', async () => {
    const { svc, rpcMock, advance } = setup();
    await svc.reboot(IP, 10);
    advance(100_000);
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 429, retryAfterSec: 200 });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    advance(200_000);
    await expect(svc.reboot(IP, 10)).resolves.toMatchObject({ offSeconds: 10 });
    expect(rpcMock).toHaveBeenCalledTimes(2);
  });

  it('falha do Shelly -> 502 com detail e NAO registra cooldown', async () => {
    const rpc = jest.fn().mockRejectedValueOnce(new Error('sem resposta')).mockResolvedValue({ was_on: false });
    const { svc } = setup({ rpc });
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 502, detail: 'sem resposta' });
    await expect(svc.reboot(IP, 10)).resolves.toMatchObject({ wasOn: false });
  });

  it('reboot espera a operacao anterior da fila terminar', async () => {
    const queue = fakeQueue();
    const { svc, rpcMock } = setup({ queue });
    const order = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const busy = queue.run(IP, async () => { await gate; order.push('leitura'); });
    rpcMock.mockImplementation(async () => { order.push('corte'); return { was_on: true }; });
    const p = svc.reboot(IP, 10);
    await new Promise((r) => setImmediate(r));
    expect(rpcMock).not.toHaveBeenCalled();
    release();
    await Promise.all([busy, p]);
    expect(order).toEqual(['leitura', 'corte']);
  });

  it('dois reboots simultaneos: so um corta, o outro recebe 429', async () => {
    const { svc, rpcMock } = setup();
    const res = await Promise.allSettled([svc.reboot(IP, 10), svc.reboot(IP, 10)]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(res.find((x) => x.status === 'rejected').reason.statusCode).toBe(429);
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe('createRebootService — espera limitada na fila (409)', () => {
  it('fila ocupada alem de queueWaitMs -> 409 e Switch.Set nunca e chamado', async () => {
    const queue = fakeQueue();
    const { svc, rpcMock } = setup({ queue, queueWaitMs: 30 });
    let release;
    const gate = new Promise((r) => { release = r; });
    const busy = queue.run(IP, () => gate); // scan longo segurando a fila
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({
      statusCode: 409, message: 'Relogio ocupado com outra operacao, tente de novo em alguns minutos',
    });
    release();
    await busy;
    await flush(); // o job cancelado roda agora e tem que desistir sozinho
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('job que comeca dentro do limite nao e cancelado', async () => {
    const queue = fakeQueue();
    const { svc, rpcMock } = setup({ queue, queueWaitMs: 200 });
    let release;
    const gate = new Promise((r) => { release = r; });
    queue.run(IP, () => gate);
    const p = svc.reboot(IP, 10);
    setTimeout(release, 20);
    await expect(p).resolves.toMatchObject({ wasOn: true });
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe('createRebootService — espera o relogio voltar (fila presa apos o corte)', () => {
  it('apos o corte, a proxima operacao da fila espera offSeconds + bootWaitMs', async () => {
    const queue = fakeQueue();
    let releaseBoot;
    const sleep = jest.fn(() => new Promise((r) => { releaseBoot = r; }));
    const { svc } = setup({ queue, sleep, bootWaitMs: 1234 });
    await expect(svc.reboot(IP, 15)).resolves.toMatchObject({ offSeconds: 15 }); // nao segura a resposta
    const leitura = jest.fn();
    const p = queue.run(IP, leitura);
    await flush();
    expect(sleep).toHaveBeenCalledWith(15 * 1000 + 1234);
    expect(leitura).not.toHaveBeenCalled();
    releaseBoot();
    await p;
    expect(leitura).toHaveBeenCalledTimes(1);
  });

  it('2o clique com a fila presa na espera pos-corte -> 429 na hora (sem esperar a fila)', async () => {
    const queue = fakeQueue();
    const sleep = jest.fn(() => new Promise(() => {})); // relogio "nunca volta": fila presa
    const { svc, rpcMock, advance } = setup({ queue, sleep, queueWaitMs: 60000 });
    await svc.reboot(IP, 10);
    await flush();
    expect(sleep).toHaveBeenCalledTimes(1);
    advance(60_000);
    const t0 = Date.now();
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 429, retryAfterSec: 240 });
    expect(Date.now() - t0).toBeLessThan(1000); // nao esperou os 60 s da fila
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it('bootWaitMs padrao e 90 s', async () => {
    const { svc, sleep } = setup();
    await svc.reboot(IP, 10);
    await flush();
    expect(sleep).toHaveBeenCalledWith(10 * 1000 + 90000);
  });

  it('erro no job de espera nao vira unhandled rejection', async () => {
    const tracker = trackUnhandled();
    try {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const { svc } = setup({ sleep: jest.fn().mockRejectedValue(new Error('sleep quebrou')) });
      await svc.reboot(IP, 10);
      await flush();
      expect(tracker.seen).toEqual([]);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    } finally {
      tracker.stop();
    }
  });

  it('falha do Shelly (nao timeout) nao segura a fila', async () => {
    const rpc = jest.fn().mockRejectedValue(new Error('senha recusada'));
    const { svc, sleep } = setup({ rpc });
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 502 });
    await flush();
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('createRebootService — timeout do Shelly (resultado ambiguo)', () => {
  it('timeout -> 502 avisando que o corte pode ter ocorrido, e registra o cooldown', async () => {
    const rpc = jest.fn().mockRejectedValueOnce(timeoutError()).mockResolvedValue({ was_on: true });
    const { svc, sleep } = setup({ rpc });
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({
      statusCode: 502, detail: expect.stringMatching(/corte pode ter ocorrido/),
    });
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 429 });
    expect(rpc).toHaveBeenCalledTimes(1);
    await flush();
    expect(sleep).toHaveBeenCalledTimes(1); // segura a fila tambem
  });
});

describe('createRebootService com a ClockQueue REAL', () => {
  let tracker;
  beforeEach(() => { tracker = trackUnhandled(); });
  afterEach(() => tracker.stop());

  it('429 (cooldown) nao gera unhandled rejection', async () => {
    const { svc } = setup({ queue: new ClockQueue({ cooldownMs: 0 }) });
    await svc.reboot(IP, 10);
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 429 });
    await flush();
    expect(tracker.seen).toEqual([]);
  });

  it('502 (Shelly fora) nao gera unhandled rejection', async () => {
    const rpc = jest.fn().mockRejectedValue(new Error('sem resposta'));
    const { svc } = setup({ rpc, queue: new ClockQueue({ cooldownMs: 0 }) });
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 502 });
    await flush();
    expect(tracker.seen).toEqual([]);
  });

  it('409 (fila ocupada) nao gera unhandled rejection e nao corta', async () => {
    const queue = new ClockQueue({ cooldownMs: 0 });
    const { svc, rpcMock } = setup({ queue, queueWaitMs: 30 });
    let release;
    const gate = new Promise((r) => { release = r; });
    const busy = queue.run(IP, () => gate);
    await expect(svc.reboot(IP, 10)).rejects.toMatchObject({ statusCode: 409 });
    release();
    await busy;
    await flush();
    expect(rpcMock).not.toHaveBeenCalled();
    expect(tracker.seen).toEqual([]);
  });
});

describe('sanitizeTriggeredBy', () => {
  it('mantem nome/e-mail comuns', () => {
    expect(sanitizeTriggeredBy('dashboard')).toBe('dashboard');
    expect(sanitizeTriggeredBy('andre.p@delirio-tropical.com')).toBe('andre.p@delirio-tropical.com');
  });
  it('remove quebra de linha e caracteres de controle (log forjado)', () => {
    expect(sanitizeTriggeredBy('x\n[reboot] falso\r')).toBe('xreboot falso');
  });
  it('limita a 64 caracteres', () => {
    expect(sanitizeTriggeredBy('a'.repeat(100))).toHaveLength(64);
  });
  it.each([undefined, null, '', '\n\n', '<>'])('%p -> desconhecido', (v) => {
    expect(sanitizeTriggeredBy(v)).toBe('desconhecido');
  });
});
