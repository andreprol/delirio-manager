// server/services/leaderElection.js
// Eleição de líder entre instâncias ativas do servidor via advisory lock de
// sessão do Postgres (pg_try_advisory_lock). Motivação: duas instâncias do
// server/ compartilhando o mesmo Postgres (alta disponibilidade) não podem
// duplicar jobs agendados em background (ver plano
// 2026-11-27-leader-election-and-healthz) — só a instância que detém o lock
// (o "líder") deve rodá-los. As Tasks 2-4 usam isLeader() pra decidir se
// rodam um job ou não.
//
// Mecanismo: advisory lock de SESSÃO (não de transação) — fica preso à
// conexão (`client`) enquanto ela existir. Se a conexão cair (erro, stop()),
// o Postgres libera o lock automaticamente (é isso que faz o failover
// funcionar: a outra instância, tentando a cada RETRY_INTERVAL_MS, adquire o
// lock assim que o antigo líder desconectar).
'use strict';

const { Client } = require('pg');
const logger = require('./logger');

// Chave numérica fixa e arbitrária do advisory lock. Único requisito: nunca
// reusar esse número pra outro pg_advisory_lock/pg_try_advisory_lock no
// mesmo banco (colisão faria duas disputas lógicas diferentes compartilharem
// um único lock).
const LOCK_KEY = 915006;

// De quanto em quanto tempo quem NÃO é líder tenta de novo.
const RETRY_INTERVAL_MS = 30000;

// Teto do connect(). pg.Client não tem timeout de conexão por padrão — sob
// contenção de I/O (incidentes 15-16/11) o connect() pode pendurar
// indefinidamente. Menor que RETRY_INTERVAL_MS de propósito: uma tentativa
// sempre termina antes da próxima ser agendada.
const CONNECT_TIMEOUT_MS = 10000;

// Delay antes do 1º probe TCP keepalive do lado do CLIENTE. Só ajuda enquanto
// o processo que detém a conexão está vivo (ex.: rede picotando, VM ainda de
// pé) — se o processo já morreu (o caso real do incidente 28/11/2026: sessão
// órfã de um processo já morto, presa ~10h), não há ninguém vivo nesse lado
// pra mandar probe. Mantido como camada extra de defesa, mas não é o fix
// principal — ver tcp_keepalives_* abaixo.
const KEEPALIVE_INITIAL_DELAY_MS = 10000;

// tcp_keepalives_* são GUCs de SESSÃO do Postgres (settable por qualquer
// usuário via SET/`options`, sem precisar de superuser) que configuram o
// keepalive do socket do lado do SERVIDOR pra essa conexão específica. É a
// única forma de o Postgres detectar e encerrar sozinho uma sessão cujo
// cliente já morreu (processo morto, rede particionada) — sem isso, uma
// conexão ociosa pode ficar "viva" pro Postgres indefinidamente (foi o que
// manteve o advisory lock preso ~10h no incidente real, mesmo com os dois
// lados do cluster saudáveis). idle=10s + interval=5s*count=3 ⇒ Postgres
// desiste e libera o lock em ~25s de inatividade de um peer morto.
const PG_KEEPALIVES_IDLE_S = 10;
const PG_KEEPALIVES_INTERVAL_S = 5;
const PG_KEEPALIVES_COUNT = 3;

// Teto de cada SET de tcp_keepalives_* e da query de disputa do lock. Sem
// isso, qualquer uma delas pode pendurar indefinidamente na mesma condição
// de rede que motiva o fix (caminho mudo) — e como `connectWithTimeout` só
// cobre o connect(), uma query pendurada depois dele nunca libera
// `acquiring`, travando TODO retry futuro pra sempre (achado na revisão: 2ª
// rodada de código-review deste mesmo arquivo). Soma do pior caso de uma
// tentativa = CONNECT_TIMEOUT_MS + 3*SET_QUERY_TIMEOUT_MS + LOCK_QUERY_TIMEOUT_MS
// = 10s + 9s + 5s = 24s, ainda abaixo de RETRY_INTERVAL_MS (30s) — preserva o
// mesmo invariante do comentário de CONNECT_TIMEOUT_MS acima.
const SET_QUERY_TIMEOUT_MS = 3000;
const LOCK_QUERY_TIMEOUT_MS = 5000;

// Estado interno do módulo.
let client = null;
let leaderFlag = false;
let retryTimer = null;
// true enquanto um tryAcquire() está em voo — o retry não abre uma 2ª
// tentativa (e uma 2ª conexão) concorrente. Sem isso, um connect() lento
// fazia o retry criar outro Client (client ainda null); se o 1º depois
// ganhasse o lock ficava órfão segurando-o, e esta instância nunca mais
// viraria líder (pg_try_advisory_lock false pra sempre na 2ª conexão).
let acquiring = false;
// Promise da 1ª tentativa disparada por start() — sempre resolve (nunca
// rejeita: o .catch() do start() já engole/loga o erro). Exposta via
// whenFirstAttemptSettled() pra quem precisa SABER se é líder antes de
// decidir (ex.: catch-ups imediatos no boot em server.js).
let firstAttempt = null;

// connect() com teto próprio, além do connectionTimeoutMillis do pg (defesa
// em profundidade: garante que `acquiring` sempre volta a false). Se estourar
// ou rejeitar, o Client é encerrado e NUNCA é atribuído a `client` nem
// recebe query — logo nunca chega a pegar o lock, mesmo que o connect
// "acorde" depois.
async function connectWithTimeout(newClient) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`connect() excedeu ${CONNECT_TIMEOUT_MS}ms`)),
      CONNECT_TIMEOUT_MS
    );
  });
  try {
    await Promise.race([newClient.connect(), timeout]);
  } catch (err) {
    newClient.end().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Promise.race genérico com teto — mesmo padrão de connectWithTimeout, só
// sem o end()-on-failure (cada chamador decide o que fazer com a conexão).
async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} excedeu ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Best-effort, uma instrução por vez (não uma string multi-statement): se o
// provedor managed bloquear só UM dos 3 GUCs, os outros dois ainda aplicam —
// uma string multi-statement rodaria como uma transação implícita só e
// desfaria os 3 juntos no primeiro erro.
async function configureServerSideKeepalive(newClient) {
  const settings = [
    ['tcp_keepalives_idle', PG_KEEPALIVES_IDLE_S],
    ['tcp_keepalives_interval', PG_KEEPALIVES_INTERVAL_S],
    ['tcp_keepalives_count', PG_KEEPALIVES_COUNT],
  ];
  for (const [name, value] of settings) {
    try {
      await withTimeout(newClient.query(`SET ${name} = ${value}`), SET_QUERY_TIMEOUT_MS, `SET ${name}`);
    } catch (err) {
      logger.error('[leaderElection] nao conseguiu configurar tcp_keepalive de sessao', { setting: name, error: err.message });
    }
  }
}

// Cria e prepara uma conexão nova: connect, keepalive do Postgres pra essa
// sessão. Isolado de tryAcquire() pra manter a disputa do lock em si curta
// e pra poder testar/alterar o setup sem tocar na lógica de disputa.
async function createLeaderConnection() {
  const newClient = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
  });
  newClient.on('error', (err) => {
    // Só a conexão ATUAL mexe no estado. Um Client já descartado (timeout
    // / falha de connect) emitindo erro tarde não pode zerar `client` e
    // `leaderFlag` de outra conexão viva que detém o lock.
    if (client !== newClient) return;
    logger.error('[leaderElection] conexao encerrada com erro, perdendo lideranca', { error: err.message });
    leaderFlag = false;
    client = null;
  });
  await connectWithTimeout(newClient);
  // Configura o keepalive do lado do Postgres pra ESTA sessão antes de
  // disputar o lock — se essa conexão nunca mais for usada depois de virar
  // líder (fica muda, só existindo), é o servidor quem precisa notar
  // sozinho que o peer morreu.
  await configureServerSideKeepalive(newClient);
  return newClient;
}

async function tryAcquire() {
  if (acquiring) return; // tentativa anterior ainda em voo
  acquiring = true;
  try {
    if (client === null) {
      client = await createLeaderConnection();
    }

    // Capturado ANTES do await: o 'error' handler da conexão pode zerar
    // `client` enquanto esta query está em voo (é exatamente o caso normal —
    // a mesma conexão ativa que está sendo disputada). Reler `client` DEPOIS
    // do await no catch pegaria `null` e `null.end()` quebraria com
    // TypeError, perdendo o log e deixando a conexão real nunca fechada
    // explicitamente.
    const activeClient = client;
    let rows;
    try {
      ({ rows } = await withTimeout(
        activeClient.query('SELECT pg_try_advisory_lock($1) AS acquired', [LOCK_KEY]),
        LOCK_QUERY_TIMEOUT_MS,
        'pg_try_advisory_lock'
      ));
    } catch (err) {
      // Estado ambíguo (pode ou não ter conseguido o lock do lado do
      // Postgres) — descarta a conexão e desiste desta tentativa; o próximo
      // retry (até RETRY_INTERVAL_MS) cria uma conexão nova do zero.
      logger.error('[leaderElection] query de disputa do lock travou/falhou, descartando conexao', { error: err.message });
      if (client === activeClient) {
        client = null;
        leaderFlag = false;
      }
      activeClient.end().catch(() => {});
      return;
    }
    leaderFlag = rows[0].acquired === true;
  } finally {
    acquiring = false;
  }
}

function start() {
  firstAttempt = tryAcquire().catch(err => logger.error('[leaderElection] falha ao tentar adquirir lock', { error: err.message }));

  retryTimer = setInterval(() => {
    if (leaderFlag) return; // quem já é líder não precisa redisputar
    tryAcquire().catch(err => logger.error('[leaderElection] falha ao tentar adquirir lock', { error: err.message }));
  }, RETRY_INTERVAL_MS);
  retryTimer.unref();
}

async function stop() {
  clearInterval(retryTimer);
  if (client) {
    await client.end().catch(() => {});
  }
  client = null;
  leaderFlag = false;
}

function isLeader() {
  return leaderFlag;
}

// Resolve quando a 1ª tentativa de start() terminou (ganhando o lock, perdendo
// ou falhando) — a partir daí isLeader() reflete a disputa real, não o `false`
// inicial. start() continua fire-and-forget; isto é só um sinal opcional.
// Chamado antes de start(): resolve na hora (nunca pendura quem esquecer).
function whenFirstAttemptSettled() {
  return (firstAttempt || Promise.resolve()).then(() => undefined);
}

module.exports = { start, stop, isLeader, whenFirstAttemptSettled };
