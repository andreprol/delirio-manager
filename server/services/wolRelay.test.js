'use strict';

jest.mock('../db-pg', () => ({
  getMachineById: jest.fn(),
  getAllMachines: jest.fn(),
  createCommand:  jest.fn(),
  setWolStatus:   jest.fn(),
  addEvent:       jest.fn(),
}));
jest.mock('./websocket', () => ({ broadcast: jest.fn() }));

const db = require('../db-pg');
const { sameSubnet24, pickWolRelay, wakeMachine, WolError } = require('./wolRelay');

const mk = (over) => ({
  id: 'x', status: 'online', location: 'Escritorio', ip_interno: '192.168.17.20',
  mac: 'AA:BB:CC:DD:EE:FF', display_name: 'X', ...over,
});

describe('sameSubnet24', () => {
  it('mesma /24 => true', () => {
    expect(sameSubnet24('192.168.17.214', '192.168.17.5')).toBe(true);
  });
  it('/24 diferente => false', () => {
    expect(sameSubnet24('192.168.17.1', '192.168.1.1')).toBe(false);
  });
  it('vazio ou invalido => false', () => {
    expect(sameSubnet24('', '192.168.17.1')).toBe(false);
    expect(sameSubnet24('abc', '192.168.17.1')).toBe(false);
    expect(sameSubnet24(null, undefined)).toBe(false);
    expect(sameSubnet24('', '')).toBe(false);
  });
});

describe('pickWolRelay', () => {
  const target = mk({ id: 'kione', status: 'offline', ip_interno: '192.168.17.214' });

  it('ignora PC de casa (outra /24) e escolhe o da mesma rede', () => {
    const home = mk({ id: 'PNANDO-ESC', ip_interno: '192.168.0.10' });
    const esc2 = mk({ id: 'ESC-02', ip_interno: '192.168.17.20' });
    expect(pickWolRelay(target, [home, esc2, target]).id).toBe('ESC-02');
  });
  it('so PNANDO online => null', () => {
    const home = mk({ id: 'PNANDO-ESC', ip_interno: '192.168.0.10' });
    expect(pickWolRelay(target, [home, target])).toBeNull();
  });
  it('relay sem ip_interno e ignorado', () => {
    expect(pickWolRelay(target, [mk({ id: 'a', ip_interno: '' })])).toBeNull();
  });
  it('relay offline e ignorado', () => {
    expect(pickWolRelay(target, [mk({ id: 'a', status: 'offline' })])).toBeNull();
  });
  it('relay de outro grupo e ignorado', () => {
    expect(pickWolRelay(target, [mk({ id: 'a', location: 'Outro' })])).toBeNull();
  });
  it('nunca devolve o proprio alvo', () => {
    const selfOnline = mk({ id: 'kione', ip_interno: '192.168.17.214' });
    expect(pickWolRelay(selfOnline, [selfOnline])).toBeNull();
  });
});

describe('pickWolRelay: IPs correntes do relay (last_metrics)', () => {
  const target = mk({ id: 'kione', status: 'offline', ip_interno: '192.168.17.214' });
  const stale = (lm) => mk({ id: 'mov', ip_interno: '192.168.17.20', last_metrics: lm });
  it('ip_interno velho 17.x mas IPs correntes so 0.x => excluido (objeto)', () => {
    expect(pickWolRelay(target, [stale({ ips: ['192.168.0.9'] })])).toBeNull();
  });
  // Formato real de producao: json_build_object(..., 'ips', ips)::text, onde
  // metrics.ips e uma coluna TEXT com JSON => ips e uma string aninhada.
  const real = (ipsList) => JSON.stringify({ cpuPct: 3, ips: JSON.stringify(ipsList) });
  it('formato real (ips string aninhada) so 0.x => excluido', () => {
    expect(pickWolRelay(target, [stale(real(['192.168.0.9']))])).toBeNull();
  });
  it('formato real (ips string aninhada) com IP na /24 do alvo => escolhido', () => {
    expect(pickWolRelay(target, [stale(real(['192.168.0.9', '192.168.17.20']))]).id).toBe('mov');
  });
  it('formato real com ips aninhado malformado => cai pro ip_interno', () => {
    expect(pickWolRelay(target, [stale(JSON.stringify({ cpuPct: 3, ips: '[nao-json' }))]).id).toBe('mov');
  });
  it('qualquer IP corrente na /24 do alvo qualifica (mesmo com ip_interno velho)', () => {
    const r = mk({ id: 'ok', ip_interno: '192.168.0.5', last_metrics: { ips: ['10.0.0.1', '192.168.17.77', 'fe80::1'] } });
    expect(pickWolRelay(target, [r]).id).toBe('ok');
  });
  it('JSON malformado => cai pro ip_interno', () => {
    expect(pickWolRelay(target, [stale('{nao-json')]).id).toBe('mov');
  });
  it('last_metrics sem lista de ips => cai pro ip_interno', () => {
    expect(pickWolRelay(target, [stale({ cpuPct: 3 })]).id).toBe('mov');
    expect(pickWolRelay(target, [stale({ ips: [] })]).id).toBe('mov');
    expect(pickWolRelay(target, [stale({ ips: null })]).id).toBe('mov');
  });
});

describe('wakeMachine', () => {
  const target = mk({ id: 'kione', status: 'offline', ip_interno: '192.168.17.214' });
  const relay  = mk({ id: 'ESC-02', ip_interno: '192.168.17.20', mac: '11:22:33:44:55:66' });

  beforeEach(() => {
    jest.clearAllMocks();
    db.getMachineById.mockImplementation(async (id) => (id === 'kione' ? target : id === 'ESC-02' ? relay : undefined));
    db.getAllMachines.mockResolvedValue([target, relay]);
    db.createCommand.mockResolvedValue('cmd-1');
  });

  const codeOf = async (p) => { try { await p; } catch (e) { return e; } return null; };

  it('alvo inexistente => NOT_FOUND', async () => {
    const e = await codeOf(wakeMachine('nope'));
    expect(e).toBeInstanceOf(WolError);
    expect(e.code).toBe('NOT_FOUND');
  });
  it('alvo online => ALREADY_ONLINE', async () => {
    db.getMachineById.mockResolvedValue({ ...target, status: 'online' });
    expect((await codeOf(wakeMachine('kione'))).code).toBe('ALREADY_ONLINE');
  });
  it('sem mac => NO_MAC', async () => {
    db.getMachineById.mockResolvedValue({ ...target, mac: '' });
    expect((await codeOf(wakeMachine('kione'))).code).toBe('NO_MAC');
  });
  it('sem ip => NO_TARGET_IP', async () => {
    db.getMachineById.mockResolvedValue({ ...target, ip_interno: '' });
    expect((await codeOf(wakeMachine('kione'))).code).toBe('NO_TARGET_IP');
  });
  it('sem relay => NO_RELAY', async () => {
    db.getAllMachines.mockResolvedValue([target]);
    expect((await codeOf(wakeMachine('kione'))).code).toBe('NO_RELAY');
    expect(db.createCommand).not.toHaveBeenCalled();
  });
  it('feliz: cria comando no relay e marca testing', async () => {
    const r = await wakeMachine('kione');
    expect(r).toEqual({ commandId: 'cmd-1', relayId: 'ESC-02' });
    expect(db.createCommand).toHaveBeenCalledWith('ESC-02', 'wol', { mac: target.mac, targetId: 'kione' });
    expect(db.setWolStatus).toHaveBeenCalledWith('kione', 'testing', expect.any(String));
  });
});
