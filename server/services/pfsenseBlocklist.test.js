'use strict';

jest.mock('./pfsensePortal', () => ({
  openSession: jest.fn(),
  execPhp:     jest.fn(),
}));

const portal = require('./pfsensePortal');
const blocklist = require('./pfsenseBlocklist');

const FAKE_SESSION = { base: 'https://loja.delirio.com.br:50100', cookies: ['x'], csrf: 'sid:1' };

beforeEach(() => {
  jest.clearAllMocks();
  portal.openSession.mockResolvedValue(FAKE_SESSION);
});

describe('validateIpForBlocking', () => {
  it('aceita IPv4 público válido', () => {
    expect(blocklist.validateIpForBlocking('194.165.16.166')).toBeNull();
  });

  it('rejeita IP malformado', () => {
    expect(blocklist.validateIpForBlocking('999.1.1.1')).toMatch(/inválido/);
    expect(blocklist.validateIpForBlocking('abc')).toMatch(/inválido/);
  });

  it('rejeita faixas privadas/reservadas (anti self-lockout de rede)', () => {
    expect(blocklist.validateIpForBlocking('192.168.17.1')).toMatch(/privado/);
    expect(blocklist.validateIpForBlocking('10.0.0.4')).toMatch(/privado/);
    expect(blocklist.validateIpForBlocking('172.20.1.1')).toMatch(/privado/);
    expect(blocklist.validateIpForBlocking('127.0.0.1')).toMatch(/privado/);
    expect(blocklist.validateIpForBlocking('100.70.0.1')).toMatch(/privado/); // CGNAT
    expect(blocklist.validateIpForBlocking('239.1.1.1')).toMatch(/privado/);  // multicast
    expect(blocklist.validateIpForBlocking('255.255.255.255')).toMatch(/privado/); // broadcast
  });
});

describe('isValidIpv4 — rejeita zero à esquerda (nunca normaliza)', () => {
  it('"010.0.0.1" é inválido, não vira "10.0.0.1" silenciosamente', () => {
    expect(blocklist.isValidIpv4('010.0.0.1')).toBe(false);
  });

  it('"0.0.0.0" (sem zero à esquerda real) é válido na forma', () => {
    expect(blocklist.isValidIpv4('0.0.0.0')).toBe(true);
  });
});

describe('addIp', () => {
  it('happy path — aplica no pfSense quando IP válido e diferente do WAN', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158') // get WAN ip
      .mockResolvedValueOnce('OK');             // phpAlias

    await expect(blocklist.addIp('ec.delirio.com.br:50100', '194.165.16.166')).resolves.toEqual({ ok: true });
    expect(portal.execPhp).toHaveBeenCalledTimes(2);
  });

  it('rejeita antes de chamar o pfSense quando IP é inválido', async () => {
    await expect(blocklist.addIp('ec.delirio.com.br:50100', 'not-an-ip')).rejects.toThrow(/inválido/);
    expect(portal.openSession).not.toHaveBeenCalled();
  });

  it('recusa bloquear o próprio IP WAN do pfSense (anti self-lockout)', async () => {
    portal.execPhp.mockResolvedValueOnce('187.102.149.158');
    await expect(blocklist.addIp('ec.delirio.com.br:50100', '187.102.149.158'))
      .rejects.toThrow(/próprio IP WAN/);
    // não deve ter tentado aplicar a regra depois de recusar
    expect(portal.execPhp).toHaveBeenCalledTimes(1);
  });

  it('propaga erro quando pfSense de uma loja está offline/timeout', async () => {
    portal.openSession.mockRejectedValue(new Error('Timeout ao conectar em tij.delirio.com.br'));
    await expect(blocklist.addIp('tij.delirio.com.br:50100', '194.165.16.166')).rejects.toThrow(/Timeout/);
  });

  it('falha-fechado: aborta se não conseguir confirmar o IP WAN (CRÍTICO -- nunca trata leitura vazia como "seguro")', async () => {
    portal.execPhp.mockResolvedValueOnce(''); // get_interface_ip('wan') veio vazio
    await expect(blocklist.addIp('ec.delirio.com.br:50100', '194.165.16.166'))
      .rejects.toThrow(/Não foi possível confirmar o IP WAN/);
    expect(portal.execPhp).toHaveBeenCalledTimes(1); // nunca chegou a tentar aplicar a regra
  });
});

describe('addIpsToStore — 1 sessão por loja pra N IPs', () => {
  it('abre UMA sessão só e aplica todos os IPs válidos', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158') // WAN ip (1x só pra loja inteira)
      .mockResolvedValueOnce('OK')              // ip 1
      .mockResolvedValueOnce('OK');              // ip 2

    const results = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);

    expect(portal.openSession).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ ip: '1.1.1.1', ok: true }, { ip: '2.2.2.2', ok: true }]);
  });

  it('IP inválido no meio da lista não aborta os outros -- resultado por IP', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158')
      .mockResolvedValueOnce('OK');

    const results = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1', 'xxx']);

    expect(results[0]).toEqual({ ip: '1.1.1.1', ok: true });
    expect(results[1].ok).toBe(false);
    expect(results[1].error).toMatch(/inválido/);
  });

  it('2 chamadas concorrentes na MESMA loja são serializadas (sem corrida no write_config)', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    portal.openSession.mockImplementation(async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      concurrent -= 1;
      return FAKE_SESSION;
    });
    portal.execPhp.mockResolvedValue('OK');
    // 1ª chamada simula get_interface_ip (vazio seria rejeitado) -- usa mockResolvedValue
    // genérico acima, então toda chamada de execPhp devolve 'OK', incluindo a leitura do WAN
    // (não é um IP de verdade, mas o teste só mede concorrência no openSession, não a lógica de IP).

    await Promise.all([
      blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1']),
      blocklist.addIpsToStore('ec.delirio.com.br:50100', ['2.2.2.2']),
    ]);

    expect(maxConcurrent).toBe(1); // nunca as duas sessões abertas ao mesmo tempo na mesma loja
  });
});

describe('removeIp', () => {
  it('happy path — remove e reporta sucesso', async () => {
    portal.execPhp.mockResolvedValueOnce('OK');
    await expect(blocklist.removeIp('ec.delirio.com.br:50100', '194.165.16.166'))
      .resolves.toEqual({ ok: true, removed: true });
  });

  it('idempotente — IP não bloqueado não gera erro, só removed:false', async () => {
    portal.execPhp.mockResolvedValueOnce('NOT_FOUND');
    await expect(blocklist.removeIp('ec.delirio.com.br:50100', '8.8.8.8'))
      .resolves.toEqual({ ok: true, removed: false });
  });

  it('rejeita IP invalido antes de abrir sessao', async () => {
    await expect(blocklist.removeIp('ec.delirio.com.br:50100', 'xxx')).rejects.toThrow(/inválido/);
    expect(portal.openSession).not.toHaveBeenCalled();
  });
});

describe('listIps', () => {
  it('devolve a lista de IPs do alias block_range', async () => {
    portal.execPhp.mockResolvedValueOnce(JSON.stringify(['1.1.1.1', '2.2.2.2']));
    await expect(blocklist.listIps('ec.delirio.com.br:50100')).resolves.toEqual(['1.1.1.1', '2.2.2.2']);
  });

  it('devolve lista vazia se o alias ainda não existe nessa loja', async () => {
    portal.execPhp.mockResolvedValueOnce('[]');
    await expect(blocklist.listIps('tij.delirio.com.br:50100')).resolves.toEqual([]);
  });
});
