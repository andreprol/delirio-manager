'use strict';

// Distingue 3 estados, igual a spec exige:
// - reachable:false  -> processo/VM morto (timeout/conexao recusada) -> dispara recuperacao
// - reachable:true, ok:false -> app vivo, Postgres com problema -> so alerta, nunca restart
// - reachable:true, ok:true  -> saudavel
async function checkHealth(url, { timeoutMs = 2000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    let body;
    try {
      body = await res.json();
    } catch (err) {
      // Timeout/abort estourou enquanto o body ainda estava sendo lido -- isso e um
      // alvo morto/trancado (reachable:false), nao um JSON invalido (que so acontece
      // sem abort e degrada com seguranca pra body={}).
      if (controller.signal.aborted) throw err;
      body = {};
    }
    return {
      reachable: true,
      ok: body.ok === true,
      db: body.db === true,
      leader: body.leader === true,
      status: res.status,
    };
  } catch (err) {
    console.error('[healthCheck]', err && err.message ? err.message : err);
    return { reachable: false, ok: false, db: false, leader: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { checkHealth };
