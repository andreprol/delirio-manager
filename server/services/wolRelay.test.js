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
const { sameSubnet24, planWol, pickWolRelay, wakeMachine, isHomeNetwork, WolError } = require('./wolRelay');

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

describe('pickWolRelay: IPs correntes do ALVO (ip_interno velho)', () => {
  // Caso real 17/12/2026: GERENTE-GAV guardado 192.168.20.205, IP atual 192.168.15.208.
  const real = (ipsList) => JSON.stringify({ cpuPct: 3, ips: JSON.stringify(ipsList) });
  const relay = mk({ id: 'boh', location: 'Gavea', ip_interno: '192.168.15.253', last_metrics: real(['192.168.15.253']) });
  it('alvo com ip_interno velho usa o IP corrente da ultima metrica', () => {
    const t = mk({ id: 'ger', location: 'Gavea', status: 'offline', ip_interno: '192.168.20.205', last_metrics: real(['192.168.15.208']) });
    expect(pickWolRelay(t, [relay, t]).id).toBe('boh');
  });
  it('alvo sem last_metrics proprio pega o da lista (linha de getMachinesOfflineForWake/getMachineById)', () => {
    const listRow = mk({ id: 'ger', location: 'Gavea', status: 'offline', ip_interno: '192.168.20.205', last_metrics: real(['192.168.15.208']) });
    const bare = { ...listRow }; delete bare.last_metrics;
    expect(pickWolRelay(bare, [relay, listRow]).id).toBe('boh');
  });
  it('alvo com 2 placas (0.x e 10.x): qualquer uma na /24 do relay qualifica', () => {
    const r = mk({ id: 'pboh', location: 'Plaza', ip_interno: '192.168.10.253', last_metrics: real(['192.168.10.253']) });
    const t = mk({ id: 'nutri', location: 'Plaza', status: 'offline', ip_interno: '192.168.0.5', last_metrics: real(['192.168.0.5', '192.168.10.151']) });
    expect(pickWolRelay(t, [r, t]).id).toBe('pboh');
  });
  it('IP de VPN (100.64/10, Tailscale) nao conta como mesma rede', () => {
    const casa = mk({ id: 'pnando', ip_interno: '192.168.0.18', last_metrics: real(['100.120.161.57', '192.168.0.18']) });
    const t = mk({ id: 'esc', status: 'offline', ip_interno: '192.168.17.252', last_metrics: real(['100.120.161.9', '192.168.17.252']) });
    expect(pickWolRelay(t, [casa, t])).toBeNull();
  });
  it('IP link-local (169.254) nao conta como mesma rede', () => {
    const r = mk({ id: 'll', ip_interno: '192.168.0.9', last_metrics: real(['169.254.10.2', '192.168.0.9']) });
    const t = mk({ id: 'esc', status: 'offline', ip_interno: '192.168.17.214', last_metrics: real(['169.254.10.7', '192.168.17.214']) });
    expect(pickWolRelay(t, [r, t])).toBeNull();
  });
});

describe('pickWolRelay: so IP privado RFC1918 e LAN', () => {
  const real = (l) => JSON.stringify({ ips: JSON.stringify(l) });
  const pair = (a, b) => [
    mk({ id: 'r', ip_interno: '', last_metrics: real(a) }),
    mk({ id: 't', status: 'offline', ip_interno: '', last_metrics: real(b) }),
  ];
  it.each([['26.1.2.3'], ['25.4.5.6'], ['8.8.8.8']])('so %s em comum => null', (ip) => {
    const [r, t] = pair([ip], [ip]);
    expect(pickWolRelay(t, [r, t])).toBeNull();
  });
  it('10.x e 172.16/12 contam como LAN', () => {
    const [r, t] = pair(['10.8.0.5'], ['10.8.0.9']);
    expect(pickWolRelay(t, [r, t]).id).toBe('r');
    const [r2, t2] = pair(['172.20.1.5'], ['172.20.1.9']);
    expect(pickWolRelay(t2, [r2, t2]).id).toBe('r');
  });
  it('172.32.x nao e privado', () => {
    const [r, t] = pair(['172.32.1.5'], ['172.32.1.9']);
    expect(pickWolRelay(t, [r, t])).toBeNull();
  });
});

describe('planWol: placa principal e broadcast', () => {
  const real = (l) => JSON.stringify({ ips: JSON.stringify(l) });
  const target = mk({ id: 't', status: 'offline', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.10.151', '192.168.0.5']) });
  it('prefere relay na /24 da placa principal mesmo listado depois', () => {
    const home = mk({ id: 'home', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.0.9']) });
    const boh = mk({ id: 'boh', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.10.253']) });
    expect(planWol(target, [home, boh, target]).relay.id).toBe('boh');
  });
  it('empate de score mantem o primeiro da lista', () => {
    const a = mk({ id: 'a', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.10.1']) });
    const b = mk({ id: 'b', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.10.2']) });
    expect(planWol(target, [a, b, target]).relay.id).toBe('a');
  });
  it('primeiro IP cru do relay casa => broadcast null', () => {
    const boh = mk({ id: 'boh', location: 'Plaza', ip_interno: '', last_metrics: real(['192.168.10.253']) });
    expect(planWol(target, [boh, target])).toEqual({ relay: boh, broadcast: null });
  });
  it('placa casada nao e a primeira crua => broadcast da /24', () => {
    const t = mk({ id: 't', status: 'offline', ip_interno: '', last_metrics: real(['192.168.17.5']) });
    const r = mk({ id: 'r', ip_interno: '', last_metrics: real(['100.67.84.67', '192.168.17.252']) });
    expect(planWol(t, [r, t]).broadcast).toBe('192.168.17.255');
  });
  it('sem relay => null', () => {
    expect(planWol(target, [target])).toBeNull();
    expect(planWol(null, [])).toBeNull();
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

describe('wakeMachine: IP corrente do alvo', () => {
  const target = mk({ id: 'kione', status: 'offline', ip_interno: '' });
  const relay  = mk({ id: 'ESC-02', ip_interno: '192.168.17.20', mac: '11:22:33:44:55:66' });
  it('ip_interno invalido mas IP corrente na lista => nao e NO_TARGET_IP', async () => {
    jest.clearAllMocks();
    const listRow = { ...target, last_metrics: JSON.stringify({ ips: JSON.stringify(['192.168.17.214']) }) };
    db.getMachineById.mockResolvedValue(target);
    db.getAllMachines.mockResolvedValue([listRow, relay]);
    db.createCommand.mockResolvedValue('cmd-2');
    expect((await wakeMachine('kione')).relayId).toBe('ESC-02');
  });
});

describe('wakeMachine: broadcast', () => {
  it('inclui broadcast nos params quando o relay casa por placa secundaria', async () => {
    jest.clearAllMocks();
    const real = (l) => JSON.stringify({ ips: JSON.stringify(l) });
    const t = mk({ id: 'kione', status: 'offline', last_metrics: real(['192.168.17.214']) });
    const r = mk({ id: 'ESC-02', last_metrics: real(['100.67.84.67', '192.168.17.20']) });
    db.getMachineById.mockResolvedValue(t);
    db.getAllMachines.mockResolvedValue([t, r]);
    db.createCommand.mockResolvedValue('cmd-3');
    await wakeMachine('kione');
    expect(db.createCommand).toHaveBeenCalledWith('ESC-02', 'wol',
      { mac: t.mac, targetId: 'kione', broadcast: '192.168.17.255' });
  });
});

// PC na casa de alguem, mas no grupo do escritorio: marca machines.subnet = 'domestica'.
// Duas casas podem usar a mesma /24 de fabrica do roteador (192.168.0.x).
describe('rede domestica', () => {
  const casaA = (over) => mk({ id: 'casa-a', ip_interno: '192.168.0.18', ...over });
  const casaB = (over) => mk({ id: 'casa-b', ip_interno: '192.168.0.100', ...over });
  const off = { status: 'offline' };
  const marca = { subnet: 'domestica' };

  it('duas casas com a mesma /24: nenhuma e relay da outra', () => {
    expect(planWol(casaB({ ...off, ...marca }), [casaA(marca)])).toBeNull();
    expect(planWol(casaA({ ...off, ...marca }), [casaB(marca)])).toBeNull();
  });
  it('relay domestico nao liga PC sem marca na mesma /24', () => {
    expect(planWol(casaB(off), [casaA(marca)])).toBeNull();
  });
  it('alvo domestico nao recebe pacote de PC sem marca na mesma /24', () => {
    expect(planWol(casaB({ ...off, ...marca }), [casaA()])).toBeNull();
  });
  it('pula o domestico e usa o proximo relay valido', () => {
    const outro = mk({ id: 'esc', ip_interno: '192.168.0.50' });
    expect(planWol(casaB(off), [casaA(marca), outro]).relay.id).toBe('esc');
  });
  it('sem marca (vazio, nulo ou outro texto) o relay continua igual', () => {
    for (const subnet of ['', null, undefined, '192.168.0.0/24']) {
      expect(planWol(casaB({ ...off, subnet }), [casaA({ subnet })]).relay.id).toBe('casa-a');
    }
  });
  it('isHomeNetwork aceita variacao de caixa, espaco e acento', () => {
    for (const subnet of ['domestica', ' Domestica ', 'DOMÉSTICA']) expect(isHomeNetwork({ subnet })).toBe(true);
    for (const m of [{}, { subnet: null }, { subnet: 'loja' }, null]) expect(isHomeNetwork(m)).toBe(false);
  });
  it('wakeMachine em alvo domestico => HOME_NETWORK, sem criar comando nem marcar teste', async () => {
    jest.clearAllMocks();
    const alvo = casaB({ ...off, ...marca });
    db.getMachineById.mockResolvedValue(alvo);
    db.getAllMachines.mockResolvedValue([alvo, casaA()]);
    await expect(wakeMachine('casa-b')).rejects.toMatchObject({ code: 'HOME_NETWORK' });
    expect(db.createCommand).not.toHaveBeenCalled();
    expect(db.setWolStatus).not.toHaveBeenCalled();
  });
});
