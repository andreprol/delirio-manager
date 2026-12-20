'use strict';

const { parseShellyDevices, createRebootService } = require('./clockReboot');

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

function setup({ rpc, startAt = 1_000_000, queue = fakeQueue() } = {}) {
  let t = startAt;
  const rpcMock = rpc || jest.fn().mockResolvedValue({ was_on: true });
  const clientFactory = jest.fn(() => ({ rpc: rpcMock }));
  const svc = createRebootService({ devices: { [IP]: DEV }, queue, clientFactory, now: () => t });
  return { svc, rpcMock, clientFactory, advance: (ms) => { t += ms; } };
}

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
