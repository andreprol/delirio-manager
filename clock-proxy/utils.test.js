'use strict';

const { formatCpf, buildMasterCache, pad2, hexaDateStr, monthRangeStrs, dayRangeStrs, formatDateKey, parseDateKey, pontoFilename, looksLikeValidAfd, placeDailyAfdFile } = require('./utils');

// ── formatCpf ─────────────────────────────────────────────────────────────────

describe('formatCpf', () => {
  it('digits only → xxx.xxx.xxx-xx', () => {
    expect(formatCpf('12345678909')).toBe('123.456.789-09');
  });

  it('already formatted → unchanged', () => {
    expect(formatCpf('123.456.789-09')).toBe('123.456.789-09');
  });

  it('strips spaces, dots, dashes then formats', () => {
    expect(formatCpf('  123 456 789 09  ')).toBe('123.456.789-09');
  });

  it('truncates to 11 digits when extra digits provided', () => {
    expect(formatCpf('123456789099999')).toBe('123.456.789-09');
  });

  it('partial CPF (< 11 digits) → partial regex match (no format applied)', () => {
    // Regex requires exactly 3+3+3+2 = 11 digits to match
    expect(formatCpf('12345')).toBe('12345');
  });

  it('null → empty string', () => {
    expect(formatCpf(null)).toBe('');
  });

  it('undefined → empty string', () => {
    expect(formatCpf(undefined)).toBe('');
  });

  it('empty string → empty string', () => {
    expect(formatCpf('')).toBe('');
  });
});

// ── buildMasterCache ──────────────────────────────────────────────────────────

const IP1 = '192.168.14.151';
const IP2 = '192.168.15.151';
const IP3 = '192.168.12.151';

function makeEmp(cpf, opts = {}) {
  return { cpf, name: opts.name || `Func ${cpf}`, ref1: opts.ref1 || '001', ref2: opts.ref2 || '' };
}

function makeClock(ip, employees, success = true) {
  return { ip, success, employees: success ? employees : [], total: employees.length, message: success ? undefined : 'offline' };
}

describe('buildMasterCache', () => {
  it('resultado vazio → counters zerados', () => {
    const result = buildMasterCache([], [IP1]);
    expect(result.total).toBe(0);
    expect(result.divergent).toBe(0);
    expect(result.incomplete).toBe(0);
    expect(result.synchronized).toBe(0);
    expect(result.employees).toHaveLength(0);
  });

  it('allClockIps passado para o campo allClockIps', () => {
    const result = buildMasterCache([], [IP1, IP2]);
    expect(result.allClockIps).toEqual([IP1, IP2]);
  });

  it('allClockIps undefined → campo é []', () => {
    const result = buildMasterCache([], undefined);
    expect(result.allClockIps).toEqual([]);
  });

  it('relógio com success:false não conta como acessível nem como fonte de funcionários', () => {
    const clock = makeClock(IP1, [makeEmp('11111111111')], false);
    const result = buildMasterCache([clock], [IP1]);
    expect(result.total).toBe(0);
  });

  it('funcionário presente em único relógio → absentIn vazio, presentIn correto', () => {
    const result = buildMasterCache([makeClock(IP1, [makeEmp('11111111111')])], [IP1]);
    expect(result.total).toBe(1);
    expect(result.employees[0].presentIn).toEqual([IP1]);
    expect(result.employees[0].absentIn).toEqual([]);
  });

  it('funcionário presente em todos os relógios → absentIn vazio (synchronized)', () => {
    const emp = makeEmp('22222222222');
    const result = buildMasterCache([makeClock(IP1, [emp]), makeClock(IP2, [emp])], [IP1, IP2]);
    expect(result.divergent).toBe(0);
    expect(result.synchronized).toBe(1);
    expect(result.employees[0].absentIn).toHaveLength(0);
  });

  it('funcionário ausente em um relógio → absentIn correto, divergent = 1', () => {
    const emp = makeEmp('33333333333');
    const result = buildMasterCache([makeClock(IP1, [emp]), makeClock(IP2, [])], [IP1, IP2]);
    expect(result.divergent).toBe(1);
    expect(result.employees[0].absentIn).toContain(IP2);
    expect(result.employees[0].presentIn).toContain(IP1);
  });

  it('deduplicação: mesmo CPF em dois relógios → uma entrada', () => {
    const emp = makeEmp('44444444444');
    const result = buildMasterCache([makeClock(IP1, [emp]), makeClock(IP2, [emp])], [IP1, IP2]);
    expect(result.total).toBe(1);
    expect(result.employees[0].presentIn).toHaveLength(2);
  });

  it('ref2 mesclado: relógio A tem ref2, relógio B não → entrada mestre conserva ref2', () => {
    const empComRef2  = makeEmp('55555555555', { ref2: 'CARD001' });
    const empSemRef2  = makeEmp('55555555555', { ref2: '' });
    const result = buildMasterCache(
      [makeClock(IP1, [empComRef2]), makeClock(IP2, [empSemRef2])],
      [IP1, IP2],
    );
    expect(result.employees[0].ref2).toBe('CARD001');
  });

  it('ref1 mesclado: relógio A tem ref1, relógio B não → entrada mestre conserva ref1', () => {
    const empComRef1 = makeEmp('66666666666', { ref1: 'MAT123' });
    const empSemRef1 = { cpf: '66666666666', name: 'Func', ref1: '', ref2: '' };
    const result = buildMasterCache(
      [makeClock(IP1, [empComRef1]), makeClock(IP2, [empSemRef1])],
      [IP1, IP2],
    );
    expect(result.employees[0].ref1).toBe('MAT123');
  });

  it('funcionário sem ref2 → incompleteIn vazio mesmo presente em vários relógios', () => {
    const emp = makeEmp('77777777777', { ref2: '' });
    const result = buildMasterCache([makeClock(IP1, [emp]), makeClock(IP2, [emp])], [IP1, IP2]);
    expect(result.employees[0].incompleteIn).toHaveLength(0);
    expect(result.incomplete).toBe(0);
  });

  it('ref2 no mestre mas ausente em relógio onde funcionário está presente → incompleteIn', () => {
    // IP1: tem ref2; IP2: não tem ref2 (campo vazio no relógio)
    const empComRef2 = makeEmp('88888888888', { ref2: 'CARD002' });
    const empSemRef2 = makeEmp('88888888888', { ref2: '' });
    const result = buildMasterCache(
      [makeClock(IP1, [empComRef2]), makeClock(IP2, [empSemRef2])],
      [IP1, IP2],
    );
    expect(result.employees[0].incompleteIn).toContain(IP2);
    expect(result.incomplete).toBe(1);
  });

  it('relógio offline excluído de reachableIps → não afeta absentIn do funcionário', () => {
    const emp = makeEmp('99999999999');
    const online  = makeClock(IP1, [emp], true);
    const offline = makeClock(IP2, [],    false);
    const result  = buildMasterCache([online, offline], [IP1, IP2]);
    // IP2 offline → não aparece em reachableIps → não entra em absentIn
    expect(result.employees[0].absentIn).toHaveLength(0);
  });

  it('clocks no retorno reflete mapeamento correto de success e total', () => {
    const result = buildMasterCache(
      [makeClock(IP1, [makeEmp('10101010101')], true), makeClock(IP2, [], false)],
      [IP1, IP2],
    );
    const c1 = result.clocks.find(c => c.ip === IP1);
    const c2 = result.clocks.find(c => c.ip === IP2);
    expect(c1.success).toBe(true);
    expect(c2.success).toBe(false);
  });

  it('synchronized = total − divergent', () => {
    const emp1 = makeEmp('11223344556');
    const emp2 = makeEmp('22334455667');
    // emp1 nos dois, emp2 só no IP1 → divergent=1, total=2, synchronized=1
    const result = buildMasterCache(
      [makeClock(IP1, [emp1, emp2]), makeClock(IP2, [emp1])],
      [IP1, IP2],
    );
    expect(result.total).toBe(2);
    expect(result.divergent).toBe(1);
    expect(result.synchronized).toBe(1);
  });

  it('três relógios: funcionário em 2 de 3 → absentIn tem exatamente o IP ausente', () => {
    const emp = makeEmp('55566677788');
    const result = buildMasterCache(
      [makeClock(IP1, [emp]), makeClock(IP2, [emp]), makeClock(IP3, [])],
      [IP1, IP2, IP3],
    );
    expect(result.employees[0].absentIn).toEqual([IP3]);
  });

  it('timestamp presente no retorno', () => {
    const result = buildMasterCache([], []);
    expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

// ── pad2 ──────────────────────────────────────────────────────────────────────

describe('pad2', () => {
  it('número de 1 dígito → zero à esquerda', () => {
    expect(pad2(1)).toBe('01');
  });

  it('número de 2 dígitos → inalterado', () => {
    expect(pad2(12)).toBe('12');
  });

  it('zero → "00"', () => {
    expect(pad2(0)).toBe('00');
  });
});

// ── hexaDateStr ───────────────────────────────────────────────────────────────

describe('hexaDateStr', () => {
  it('formata no padrão DD/MM/AA HH:mm aceito pelo Henry Hexa', () => {
    expect(hexaDateStr(2026, 6, 1, 0, 0)).toBe('01/06/26 00:00');
  });

  it('usa só os 2 últimos dígitos do ano', () => {
    expect(hexaDateStr(2027, 1, 1, 0, 0)).toBe('01/01/27 00:00');
  });

  it('dia/mês/hora/minuto de 1 dígito recebem zero à esquerda', () => {
    expect(hexaDateStr(2026, 9, 5, 7, 3)).toBe('05/09/26 07:03');
  });
});

// ── monthRangeStrs ────────────────────────────────────────────────────────────

describe('monthRangeStrs', () => {
  it('mês comum (junho/2026) → início 01/06, fim 01/07', () => {
    expect(monthRangeStrs(2026, 6)).toEqual({ start: '01/06/26 00:00', end: '01/07/26 00:00' });
  });

  it('edge case dezembro → fim vira janeiro do ano seguinte', () => {
    expect(monthRangeStrs(2026, 12)).toEqual({ start: '01/12/26 00:00', end: '01/01/27 00:00' });
  });

  it('janeiro → fim vira fevereiro do mesmo ano', () => {
    expect(monthRangeStrs(2026, 1)).toEqual({ start: '01/01/26 00:00', end: '01/02/26 00:00' });
  });
});

// ── dayRangeStrs ──────────────────────────────────────────────────────────────

describe('dayRangeStrs', () => {
  it('dia comum → início 00:00 do dia, fim 00:00 do dia seguinte', () => {
    expect(dayRangeStrs(2026, 12, 1)).toEqual({ start: '01/12/26 00:00', end: '02/12/26 00:00' });
  });

  it('edge case fim de mês → fim vira dia 1 do mês seguinte', () => {
    expect(dayRangeStrs(2026, 11, 30)).toEqual({ start: '30/11/26 00:00', end: '01/12/26 00:00' });
  });

  it('edge case fim de ano (31/12) → fim vira 01/01 do ano seguinte', () => {
    expect(dayRangeStrs(2026, 12, 31)).toEqual({ start: '31/12/26 00:00', end: '01/01/27 00:00' });
  });

  it('edge case fevereiro em ano bissexto (2028, dia 29) → fim vira 01/03', () => {
    expect(dayRangeStrs(2028, 2, 29)).toEqual({ start: '29/02/28 00:00', end: '01/03/28 00:00' });
  });
});

// ── formatDateKey / parseDateKey ─────────────────────────────────────────────

describe('formatDateKey', () => {
  it('formata Date local em AAAA-MM-DD com zero à esquerda', () => {
    expect(formatDateKey(new Date(2026, 11, 2))).toBe('2026-12-02');
  });

  it('mês/dia de 1 dígito recebem zero à esquerda', () => {
    expect(formatDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});

describe('parseDateKey', () => {
  it('é o inverso de formatDateKey', () => {
    const key = '2026-12-02';
    const parsed = parseDateKey(key);
    expect(formatDateKey(parsed)).toBe(key);
  });

  it('monta Date local à meia-noite (não UTC)', () => {
    const parsed = parseDateKey('2026-12-02');
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(11);
    expect(parsed.getDate()).toBe(2);
    expect(parsed.getHours()).toBe(0);
  });
});

// ── pontoFilename ─────────────────────────────────────────────────────────────

describe('pontoFilename', () => {
  it('monta nome no padrão legado Ponto_{Loja}_{DD-MM-AAAA}_{HH-MM-SS}', () => {
    const now = new Date(2026, 11, 2, 14, 45, 3); // 02/12/2026 14:45:03
    expect(pontoFilename('Ipanema', now)).toBe('Ponto_Ipanema_02-12-2026_14-45-03.txt');
  });

  it('sanitiza caracteres inválidos de nome de arquivo no nome da loja', () => {
    const now = new Date(2026, 11, 2, 14, 45, 3);
    expect(pontoFilename('Rio/Sul: Norte*?', now)).toBe('Ponto_Rio_Sul_ Norte___02-12-2026_14-45-03.txt');
  });

  it('loja vazia/undefined → "Desconhecida"', () => {
    const now = new Date(2026, 11, 2, 14, 45, 3);
    expect(pontoFilename(undefined, now)).toBe('Ponto_Desconhecida_02-12-2026_14-45-03.txt');
  });

  it('sem `now` informado, usa a data atual real (smoke test)', () => {
    const result = pontoFilename('Metro');
    expect(result).toMatch(/^Ponto_Metro_\d{2}-\d{2}-\d{4}_\d{2}-\d{2}-\d{2}\.txt$/);
  });
});

// ── looksLikeValidAfd ─────────────────────────────────────────────────────────
// Visto ao vivo em 02/12/2026: relógio Metro devolveu um blob de ~100 bytes
// ("AFUI3ZXY...") pro range de junho/2026 (sem eventos), em vez de um AFD válido.

describe('looksLikeValidAfd', () => {
  it('AFD real (começa com "0", linha de cabeçalho NSR) → válido', () => {
    expect(looksLikeValidAfd('0000000011930989399917273')).toBe(true);
  });

  it('blob ilegível visto ao vivo (começa com letra) → inválido', () => {
    expect(looksLikeValidAfd('AFUI3ZXYNONTCDAKJGQLU45TGVZNX3JIVUBNWVZCVMYF5OAUPWE2T5PZP7EIA6VHB4CQ')).toBe(false);
  });

  it('string vazia → inválido', () => {
    expect(looksLikeValidAfd('')).toBe(false);
  });

  it('null/undefined → inválido, não lança', () => {
    expect(looksLikeValidAfd(null)).toBe(false);
    expect(looksLikeValidAfd(undefined)).toBe(false);
  });
});

// ── placeDailyAfdFile ─────────────────────────────────────────────────────────
// Leitura diária passou a cair direto em C:\Linx\AFDs (21/12/2026), pasta que o
// Linx importa — só arquivo completo e válido pode chegar lá.

describe('placeDailyAfdFile', () => {
  const fs   = require('fs');
  const os   = require('os');
  const path = require('path');

  let root, staging, dest;
  beforeEach(() => {
    root    = fs.mkdtempSync(path.join(os.tmpdir(), 'afd-place-'));
    staging = path.join(root, 'staging');
    dest    = path.join(root, 'AFDs');
    fs.mkdirSync(staging);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const stage = (name, content) => {
    const p = path.join(staging, name);
    fs.writeFileSync(p, content, 'utf8');
    return p;
  };

  it('AFD válido → vai pra raiz do destino (sem subpasta) e some do rascunho', () => {
    const stagedPath = stage('AJ12345.txt', '0000000011930989399917273\n');
    const r = placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'Ponto_Gávea_21-12-2026_02-00-10.txt' });

    expect(r.status).toBe('done');
    expect(r.filePath).toBe(path.join(dest, 'Ponto_Gávea_21-12-2026_02-00-10.txt'));
    expect(r.sizeBytes).toBe(26);
    expect(fs.readdirSync(dest)).toEqual(['Ponto_Gávea_21-12-2026_02-00-10.txt']);
    expect(fs.existsSync(stagedPath)).toBe(false);
  });

  it('cria a pasta de destino se ainda não existir', () => {
    const stagedPath = stage('a.txt', '0abc');
    const deep = path.join(dest, 'nova');
    placeDailyAfdFile({ stagedPath, destDir: deep, filename: 'x.txt' });
    expect(fs.existsSync(path.join(deep, 'x.txt'))).toBe(true);
  });

  it('blob inválido → status empty, nada no destino, rascunho apagado', () => {
    const stagedPath = stage('blob.txt', 'AFUI3ZXYNONTCDAKJGQLU45TGVZNX3');
    const r = placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'Ponto_Metro.txt' });

    expect(r).toEqual({ status: 'empty' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(stagedPath)).toBe(false);
  });

  it('arquivo vazio (0 bytes) → status empty', () => {
    const stagedPath = stage('vazio.txt', '');
    expect(placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'v.txt' }).status).toBe('empty');
  });

  it('destino já tem arquivo com o mesmo nome → lança, não sobrescreve, rascunho preservado', () => {
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'dup.txt'), '0ORIGINAL');
    const stagedPath = stage('novo.txt', '0NOVO');

    expect(() => placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'dup.txt' })).toThrow(/Já existe/);
    expect(fs.readFileSync(path.join(dest, 'dup.txt'), 'utf8')).toBe('0ORIGINAL');
    expect(fs.existsSync(stagedPath)).toBe(true);
  });

  it('falha ao gravar no destino (ex: sem permissão) → lança e o arquivo continua no rascunho', () => {
    const stagedPath = stage('a.txt', '0abc');
    const fsImpl = { ...fs, renameSync: () => { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; } };

    expect(() => placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'x.txt', fsImpl })).toThrow(/EPERM/);
    expect(fs.existsSync(stagedPath)).toBe(true);
    expect(fs.existsSync(path.join(dest, 'x.txt'))).toBe(false);
  });

  it('rascunho em outro volume (EXDEV) → copia via .part, renomeia e limpa o rascunho', () => {
    const stagedPath = stage('a.txt', '0conteudo');
    const finalPath  = path.join(dest, 'x.txt');
    const renames = [];
    const fsImpl = {
      ...fs,
      renameSync: (from, to) => {
        renames.push([from, to]);
        if (from === stagedPath) { const e = new Error('EXDEV: cross-device link'); e.code = 'EXDEV'; throw e; }
        return fs.renameSync(from, to);
      },
    };

    const r = placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'x.txt', fsImpl });

    expect(r.status).toBe('done');
    expect(renames[1]).toEqual([`${finalPath}.part`, finalPath]);
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('0conteudo');
    expect(fs.readdirSync(dest)).toEqual(['x.txt']);
    expect(fs.existsSync(stagedPath)).toBe(false);
  });

  it('EXDEV e falha no rename do .part → lança e não deixa .part na pasta do Linx', () => {
    const stagedPath = stage('a.txt', '0conteudo');
    const fsImpl = {
      ...fs,
      renameSync: () => { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; },
    };
    expect(() => placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'x.txt', fsImpl })).toThrow();
    expect(fs.readdirSync(dest)).toEqual([]);
    expect(fs.existsSync(stagedPath)).toBe(true);
  });

  it('EXDEV e rascunho não apaga → continua done (arquivo já entrou no destino)', () => {
    const stagedPath = stage('a.txt', '0conteudo');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fsImpl = {
      ...fs,
      renameSync: (from, to) => {
        if (from === stagedPath) { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; }
        return fs.renameSync(from, to);
      },
      unlinkSync: (p) => { if (p === stagedPath) throw new Error('EBUSY'); return fs.unlinkSync(p); },
    };
    const r = placeDailyAfdFile({ stagedPath, destDir: dest, filename: 'x.txt', fsImpl });
    expect(r.status).toBe('done');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
