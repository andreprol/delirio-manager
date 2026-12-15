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

// Script PHP que o bloqueio em lote manda ao pfSense (2a chamada; a 1a le o IP WAN).
async function phpDoLote() {
  portal.execPhp
    .mockResolvedValueOnce('187.102.149.158') // WAN ip
    .mockResolvedValueOnce('OK');
  await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1']);
  return portal.execPhp.mock.calls[1][1];
}

describe('regra de bloqueio enviada ao pfSense (incidente 15/12/2026: floating sem direction travava o pf)', () => {
  it('declara direction "in" e desliga reply-to (sem isso o pf recusa o ruleset inteiro)', async () => {
    const php = await phpDoLote();
    expect(php).toContain("'direction' => 'in'");
    expect(php).toContain("'disablereplyto' => 'yes'");
  });

  it('mantem floating + quick, no topo, preservando o tracker antigo', async () => {
    const php = await phpDoLote();
    expect(php).toContain("'floating' => 'yes'");
    expect(php).toContain("'quick' => 'yes'");
    expect(php).toContain("'type' => 'block'");
    expect(php).toContain('array_unshift($config[\'filter\'][\'rule\'], $myRule)');
    expect(php).toContain('$oldTracker');
  });

  it('desbloqueio nao recria a regra, mas conserta a antiga no lugar (direction/reply-to)', async () => {
    portal.execPhp.mockResolvedValueOnce(JSON.stringify(['1.1.1.1']));
    await blocklist.removeIpsFromStore('ec.delirio.com.br:50100', ['1.1.1.1']);
    const php = portal.execPhp.mock.calls[0][1];
    expect(php).not.toContain('$myRule');
    expect(php).not.toContain('array_unshift');
    expect(php).toContain("$dmR['direction'] = 'in'");
    expect(php).toContain('$dmRuleFixed');
  });
});

describe('reload do pf sincrono e conferido (incidente 15/12/2026: filter_configure() devolvia OK com o pf recusando)', () => {
  it('recarrega de forma sincrona e valida o ruleset com pfctl -nf (nunca filter_configure() em background)', async () => {
    const php = await phpDoLote();
    expect(php).toContain('filter_configure_sync()');
    expect(php).not.toMatch(/filter_configure\(\)/);
    expect(php).toContain('pfctl -nf');
  });

});

describe('falha do pf vira erro, nunca sucesso falso (incidente 15/12/2026)', () => {
  it('bloqueio: pfSense recusando as regras vira falha por IP, nao OK', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158')
      .mockResolvedValueOnce('###DM_RESULT###FAIL:pfSense recusou as regras: rules.debug:219: direction must be explicit');
    const res = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1']);
    expect(res[0].ok).toBe(false);
    expect(res[0].error).toMatch(/direction must be explicit/);
  });

  it('confere que a regra nova esta CARREGADA (pfctl -sr, <block_range> sem reply-to), nao so que o arquivo e valido', async () => {
    const php = await phpDoLote();
    expect(php).toContain('pfctl -sr');
    expect(php).toContain("strpos($dmL, '<block_range>')");
    expect(php).toContain("strpos($dmL, 'reply-to') === false");
  });

  it('desbloqueio confere o pf SEMPRE, fora do if de mudanca (2a tentativa apos FAIL nao vira sucesso falso)', async () => {
    portal.execPhp.mockResolvedValueOnce('###DM_RESULT###[]');
    await blocklist.removeIpsFromStore('ec.delirio.com.br:50100', ['1.1.1.1']);
    const php = portal.execPhp.mock.calls[0][1];
    expect(php).toMatch(/filter_configure_sync\(\);\s*\}[\s\S]*pfctl -nf/);
  });

  it('removeIp (wrapper) lanca erro quando o pf recusa, nao devolve ok', async () => {
    portal.execPhp.mockResolvedValueOnce('###DM_RESULT###FAIL:regra de bloqueio nao esta carregada no pf (pfctl -sr)');
    await expect(blocklist.removeIp('ec.delirio.com.br:50100', '1.1.1.1')).rejects.toThrow(/nao esta carregada/);
  });

  it('desbloqueio: pfSense recusando as regras vira falha por IP, nao "removido"', async () => {
    portal.execPhp.mockResolvedValueOnce('###DM_RESULT###FAIL:pfSense recusou as regras: x');
    const res = await blocklist.removeIpsFromStore('ec.delirio.com.br:50100', ['1.1.1.1', 'nao-ip']);
    expect(res[0]).toMatchObject({ ip: '1.1.1.1', ok: false });
    expect(res[0].error).toMatch(/recusou as regras/);
    expect(res[1]).toMatchObject({ ip: 'nao-ip', ok: false, statusCode: 400 });
  });
});

describe('addIpsToStore — 1 sessão por loja pra N IPs', () => {
  it('abre UMA sessão e faz UMA chamada EXECPHP só pro lote inteiro (não 1 write+reload por IP)', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158') // WAN ip (1x só pra loja inteira)
      .mockResolvedValueOnce('OK');              // 1 chamada só aplica os 2 IPs em lote

    const results = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);

    expect(portal.openSession).toHaveBeenCalledTimes(1);
    // WAN ip + 1 chamada em lote -- NÃO 1 chamada por IP (fix do incidente
    // 04/12/2026: write_config()+filter_configure() por IP estourava timeout
    // sob 10 lojas em paralelo).
    expect(portal.execPhp).toHaveBeenCalledTimes(2);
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

describe('addIpsToStore -- robustez do resultado em lote (incidente 04/12/2026)', () => {
  it('ruído do PHP (warning/notice) antes do marcador não derruba o lote (ALTO achado pelo code-reviewer)', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158')
      // pfSense sob carga pode imprimir warning/notice do PHP antes do echo
      // final -- comparar a resposta INTEIRA com 'OK' marcaria o lote inteiro
      // como falha mesmo com write_config()+filter_configure() já aplicados.
      .mockResolvedValueOnce('<br />\n<b>Warning</b>: some deprecated thing<br />\n###DM_RESULT###OK');

    const results = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);

    expect(results).toEqual([{ ip: '1.1.1.1', ok: true }, { ip: '2.2.2.2', ok: true }]);
  });

  it('falha na chamada em lote marca TODOS os IPs do lote como falha, mesma mensagem (MÉDIO achado pelo code-reviewer)', async () => {
    portal.execPhp
      .mockResolvedValueOnce('187.102.149.158')
      .mockResolvedValueOnce('###DM_RESULT###ERRO_INESPERADO');

    const results = await blocklist.addIpsToStore('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok === false)).toBe(true);
    expect(results[0].error).toBe(results[1].error);
    expect(results[0].error).toMatch(/ERRO_INESPERADO/);
  });
});

describe('removeIpsFromStore -- 1 sessão e 1 chamada EXECPHP pro lote inteiro', () => {
  it('remove varios IPs numa unica chamada, na ordem de entrada', async () => {
    portal.execPhp.mockResolvedValueOnce(JSON.stringify(['1.1.1.1', '2.2.2.2']));

    const results = await blocklist.removeIpsFromStore('ec.delirio.com.br:50100', ['1.1.1.1', '2.2.2.2']);

    expect(portal.openSession).toHaveBeenCalledTimes(1);
    expect(portal.execPhp).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { ip: '1.1.1.1', ok: true, removed: true },
      { ip: '2.2.2.2', ok: true, removed: true },
    ]);
  });

  it('IP que nao estava no alias vem removed:false, sem abortar os outros do lote', async () => {
    portal.execPhp.mockResolvedValueOnce(JSON.stringify(['1.1.1.1']));

    const results = await blocklist.removeIpsFromStore('ec.delirio.com.br:50100', ['1.1.1.1', '9.9.9.9']);

    expect(results).toEqual([
      { ip: '1.1.1.1', ok: true, removed: true },
      { ip: '9.9.9.9', ok: true, removed: false },
    ]);
  });
});

describe('removeIp', () => {
  it('happy path — remove e reporta sucesso', async () => {
    // phpRemoveIps devolve (em lote) o JSON dos IPs que de fato estavam no
    // alias e foram removidos -- não mais 'OK'/'NOT_FOUND' literal (fix do
    // incidente 04/12/2026: 1 write+reload pro lote, não 1 por IP).
    portal.execPhp.mockResolvedValueOnce(JSON.stringify(['194.165.16.166']));
    await expect(blocklist.removeIp('ec.delirio.com.br:50100', '194.165.16.166'))
      .resolves.toEqual({ ok: true, removed: true });
  });

  it('idempotente — IP não bloqueado não gera erro, só removed:false', async () => {
    portal.execPhp.mockResolvedValueOnce(JSON.stringify([]));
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

  it('resposta ilegivel (ruido de PHP) lanca erro em vez de virar lista vazia', async () => {
    portal.execPhp.mockResolvedValueOnce('Warning: something <br>');
    await expect(blocklist.listIps('tij.delirio.com.br:50100')).rejects.toThrow(/ilegivel/);
  });

  it('JSON que nao e lista lanca erro', async () => {
    portal.execPhp.mockResolvedValueOnce('{"erro":1}');
    await expect(blocklist.listIps('tij.delirio.com.br:50100')).rejects.toThrow(/inesperada/);
  });
});
