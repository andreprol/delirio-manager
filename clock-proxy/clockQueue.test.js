'use strict';

const { ClockQueue } = require('./clockQueue');

// Captura unhandled rejections durante o teste. Uma rejeicao sem handler derruba
// o processo do clock-proxy (Node >= 15 sai com codigo 1), entao qualquer uma aqui
// e falha do teste.
function trackUnhandled() {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return {
    seen,
    stop: () => process.removeListener('unhandledRejection', handler),
  };
}

// Deixa o Node processar microtasks + a checagem de rejeicoes nao tratadas.
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('ClockQueue', () => {
  let tracker;
  beforeEach(() => { tracker = trackUnhandled(); });
  afterEach(() => tracker.stop());

  it('job que lanca rejeita para o chamador sem gerar unhandled rejection', async () => {
    const q = new ClockQueue({ cooldownMs: 0 });
    await expect(q.run('1.1.1.1', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await flush();
    expect(tracker.seen).toEqual([]);
    expect(q.pending('1.1.1.1')).toBe(0);
  });

  it('job seguinte roda mesmo depois de um job que lancou', async () => {
    const q = new ClockQueue({ cooldownMs: 0 });
    const a = q.run('1.1.1.1', async () => { throw new Error('boom'); });
    const b = q.run('1.1.1.1', async () => 'ok');
    await expect(a).rejects.toThrow('boom');
    await expect(b).resolves.toBe('ok');
    await flush();
    expect(tracker.seen).toEqual([]);
  });

  it('serializa por IP e conta pendentes', async () => {
    const q = new ClockQueue({ cooldownMs: 0 });
    const order = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const a = q.run('1.1.1.1', async () => { await gate; order.push('a'); });
    const b = q.run('1.1.1.1', async () => { order.push('b'); });
    expect(q.pending('1.1.1.1')).toBe(2);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
    expect(q.pending('1.1.1.1')).toBe(0);
  });
});
