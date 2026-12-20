// ─── PER-IP OPERATION QUEUE ───────────────────────────────────────────────────
// Serializes Playwright browser sessions per clock IP.
// Prevents concurrent sessions from hitting the same clock simultaneously,
// which caused race conditions and crashes under multi-user load.
// Extraida do server.js (monolito sem export) para ser testavel.
'use strict';

class ClockQueue {
  // cooldownMs: pausa entre jobs consecutivos no mesmo relogio (INTER_JOB_COOLDOWN_MS).
  // ipLabels:   { ip -> nome da loja }, so para o log de enfileiramento (IP_TO_STORE).
  constructor({ cooldownMs = 5000, ipLabels = {} } = {}) {
    this._cooldownMs = cooldownMs;
    this._ipLabels   = ipLabels;
    this._tails   = {}; // ip → promise (tail of the chain — always resolves)
    this._pending = {}; // ip → count of queued+running operations
  }

  run(ip, fn) {
    const count = (this._pending[ip] = (this._pending[ip] || 0) + 1);
    if (count > 1) {
      console.log(`[ClockQueue] ${this._ipLabels[ip] || ip}: enfileirando (${count - 1} aguardando)`);
    }
    const prev = this._tails[ip] || Promise.resolve();
    // Run fn() regardless of whether prev succeeded or failed
    const tail = prev.then(() => fn(), () => fn());
    // After each Playwright session, wait cooldownMs before starting the next.
    // Gives Henry Hexa ADV firmware time to recover — prevents "timeout" on checkReachable.
    // The stored tail always resolves so the next item always runs.
    const cooldown = () => new Promise(r => setTimeout(r, this._cooldownMs));
    this._tails[ip] = tail.then(cooldown, cooldown);
    // then(dec, dec) e NAO finally(): finally devolve uma promise nova que rejeita
    // junto com o job e ninguem a trata -> unhandled rejection derrubava o processo
    // no primeiro job que lancava (ex.: reinicio com 429/502).
    const dec = () => { this._pending[ip]--; };
    tail.then(dec, dec);
    return tail;
  }

  pending(ip) {
    return this._pending[ip] || 0;
  }
}

module.exports = { ClockQueue };
