'use strict';

const fs   = require('fs');
const path = require('path');

/**
 * Formata CPF para o padrão Henry Hexa ADV: xxx.xxx.xxx-xx.
 * Remove não-dígitos, limita a 11 caracteres.
 */
function formatCpf(cpfRaw) {
  const digits = (cpfRaw || '').replace(/\D/g, '').slice(0, 11);
  return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
}

/**
 * Constrói o cache mestre de funcionários a partir dos resultados brutos por relógio.
 * Detecta divergências (ausente em algum relógio acessível) e cartões incompletos
 * (ref2 no mestre mas ausente em algum relógio em que o funcionário está presente).
 *
 * @param {Array}    clockResults - [{ ip, success, employees: [{cpf, name, ref1, ref2}], total?, message? }]
 * @param {string[]} allClockIps  - lista completa de IPs configurados (para o campo allClockIps na resposta)
 */
function buildMasterCache(clockResults, allClockIps) {
  const clockRef2Map = {};
  for (const clock of clockResults) {
    if (!clock.success) continue;
    clockRef2Map[clock.ip] = {};
    for (const emp of clock.employees) {
      clockRef2Map[clock.ip][emp.cpf] = emp.ref2 || '';
    }
  }

  const masterMap = new Map();
  for (const clock of clockResults) {
    if (!clock.success) continue;
    for (const emp of clock.employees) {
      if (!masterMap.has(emp.cpf)) {
        masterMap.set(emp.cpf, {
          name: emp.name, cpf: emp.cpf, ref1: emp.ref1, ref2: emp.ref2,
          presentIn: [], absentIn: [],
        });
      } else {
        const existing = masterMap.get(emp.cpf);
        if (!existing.ref2 && emp.ref2) existing.ref2 = emp.ref2;
        if (!existing.ref1 && emp.ref1) existing.ref1 = emp.ref1;
      }
      masterMap.get(emp.cpf).presentIn.push(clock.ip);
    }
  }

  const reachableIps = clockResults.filter(r => r.success).map(r => r.ip);
  for (const emp of masterMap.values()) {
    emp.absentIn     = reachableIps.filter(ip => !emp.presentIn.includes(ip));
    emp.incompleteIn = emp.ref2
      ? reachableIps.filter(ip => emp.presentIn.includes(ip) && !clockRef2Map[ip]?.[emp.cpf])
      : [];
  }

  const employees  = Array.from(masterMap.values());
  const divergent  = employees.filter(e => e.absentIn.length > 0);
  const incomplete = employees.filter(e => e.incompleteIn.length > 0);
  return {
    total:        employees.length,
    divergent:    divergent.length,
    incomplete:   incomplete.length,
    synchronized: employees.length - divergent.length,
    employees,
    clocks: clockResults.map(r => ({
      ip: r.ip, success: r.success, total: r.total || 0, error: r.message,
    })),
    allClockIps: allClockIps || [],
    timestamp:   new Date().toISOString(),
  };
}

function pad2(n) { return String(n).padStart(2, '0'); }

/**
 * Formata data/hora no padrão aceito pelos campos Inicial/Final do Henry Hexa
 * (tela Eventos > Download de eventos > Filtro por data/hora): "DD/MM/AA HH:mm".
 */
function hexaDateStr(year, month, day, hour, minute) {
  return `${pad2(day)}/${pad2(month)}/${String(year).slice(-2)} ${pad2(hour)}:${pad2(minute)}`;
}

/**
 * Range [início do mês, início do mês seguinte) no formato hexaDateStr, pra pedir
 * ao Henry Hexa exatamente um mês de eventos (ex: backfill retroativo por loja/mês).
 */
function monthRangeStrs(year, month) {
  const start = hexaDateStr(year, month, 1, 0, 0);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear  = month === 12 ? year + 1 : year;
  const end = hexaDateStr(nextYear, nextMonth, 1, 0, 0);
  return { start, end };
}

/**
 * Range [início do dia, início do dia seguinte) no formato hexaDateStr, pra pedir
 * ao Henry Hexa exatamente um dia de eventos (automação diária 02:00 — baixa o
 * dia anterior). `new Date(year, month-1, day+1)` rola mês/ano sozinho (ex: dia 31
 * de dezembro + 1 vira 1º de janeiro do ano seguinte).
 */
function dayRangeStrs(year, month, day) {
  const start = hexaDateStr(year, month, day, 0, 0);
  const next  = new Date(year, month - 1, day + 1);
  const end   = hexaDateStr(next.getFullYear(), next.getMonth() + 1, next.getDate(), 0, 0);
  return { start, end };
}

/**
 * Chave de data local AAAA-MM-DD (nome de arquivo de log diário, filtro do
 * dashboard). Usa os componentes LOCAIS do Date (não UTC) — mesma convenção
 * de pontoFilename, pra bater com o fuso em que a automação roda.
 */
function formatDateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Inverso de formatDateKey — "AAAA-MM-DD" → Date local à meia-noite.
 */
function parseDateKey(dateKey) {
  const [year, month, day] = String(dateKey).split('-').map(Number);
  return new Date(year, month - 1, day);
}

/**
 * Nome de arquivo no padrão legado Ponto_{Loja}_{DD-MM-AAAA}_{HH-MM-SS} — timestamp
 * é o momento da EXTRAÇÃO (quando o arquivo foi baixado), não o período coberto.
 * `now` é injetável só pra teste determinístico; em produção usa o momento real.
 */
function pontoFilename(storeLabel, now = new Date()) {
  const safeStore = (storeLabel || 'Desconhecida').replace(/[\\/:*?"<>|]/g, '_');
  const datePart = `${pad2(now.getDate())}-${pad2(now.getMonth() + 1)}-${now.getFullYear()}`;
  const timePart = `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
  return `Ponto_${safeStore}_${datePart}_${timePart}.txt`;
}

/**
 * Um AFD/espelho de eventos válido do Henry Hexa sempre começa com "0" (linha de
 * cabeçalho NSR). Visto ao vivo (02/12/2026, relógio Metro, período sem eventos):
 * quando a janela pedida não tem nenhum evento, o relógio às vezes devolve um blob
 * ilegível (~100 bytes, não começa com dígito) em vez de um AFD válido — por isso o
 * backfill não pode confiar cegamente em "download terminou com sucesso".
 */
function looksLikeValidAfd(content) {
  return /^0/.test(content || '');
}

/**
 * Leva um AFD baixado numa pasta de rascunho (stagedPath) pra pasta final (destDir)
 * de uma vez só. A pasta final da leitura diária é C:\Linx\AFDs, de onde o Linx
 * importa direto (21/12/2026): arquivo pela metade ou blob inválido ali vira batida
 * perdida ou "Inconsistentes". Por isso:
 *  - blob inválido (ver looksLikeValidAfd) é apagado do rascunho e NUNCA chega no
 *    destino → { status: 'empty' };
 *  - arquivo válido entra no destino por rename (atômico no mesmo volume). Se o
 *    rascunho estiver em outro volume (EXDEV), copia pra `<final>.part` e renomeia,
 *    pro Linx nunca ver um .txt incompleto;
 *  - nunca sobrescreve um arquivo que já esteja no destino (lança erro, e o
 *    arquivo continua no rascunho, nada se perde).
 * `fsImpl` é injetável só pra teste (simular EXDEV).
 */
function placeDailyAfdFile({ stagedPath, destDir, filename, fsImpl = fs }) {
  const head = fsImpl.readFileSync(stagedPath, { encoding: 'utf8' }).slice(0, 1);
  if (!looksLikeValidAfd(head)) {
    fsImpl.unlinkSync(stagedPath);
    return { status: 'empty' };
  }

  fsImpl.mkdirSync(destDir, { recursive: true });
  const finalPath = path.join(destDir, filename);
  if (fsImpl.existsSync(finalPath)) {
    throw new Error(`Já existe um arquivo com esse nome no destino: ${finalPath} (download mantido em ${stagedPath})`);
  }

  try {
    fsImpl.renameSync(stagedPath, finalPath);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    const partPath = `${finalPath}.part`;
    try {
      fsImpl.copyFileSync(stagedPath, partPath, fs.constants.COPYFILE_EXCL);
      fsImpl.renameSync(partPath, finalPath);
    } catch (copyErr) {
      // Não deixar .part esquecido na pasta que o Linx lê.
      try { fsImpl.unlinkSync(partPath); } catch (_) { /* já não existe */ }
      throw copyErr;
    }
    // Arquivo já está no destino: falha ao limpar o rascunho não pode virar
    // 'failed' (operador re-rodaria e duplicaria no Linx).
    try { fsImpl.unlinkSync(stagedPath); } catch (e) { console.warn(`[afd] não consegui apagar o rascunho ${stagedPath}: ${e.message}`); }
  }

  return { status: 'done', filePath: finalPath, sizeBytes: fsImpl.statSync(finalPath).size };
}

module.exports = {
  formatCpf, buildMasterCache, pad2, hexaDateStr, monthRangeStrs, dayRangeStrs,
  formatDateKey, parseDateKey, pontoFilename, looksLikeValidAfd, placeDailyAfdFile,
};
