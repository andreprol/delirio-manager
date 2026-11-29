'use strict';

jest.mock('pg', () => ({ Client: jest.fn() }));

// Vários turnos de microtask: tryAcquire() encadeia alguns awaits (connect
// com timeout, query) antes de atualizar o estado.
async function flush(n = 20) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeFakeClient({ acquired = true } = {}) {
  const handlers = {};
  return {
    connect: jest.fn().mockResolvedValue(undefined),
    query:   jest.fn().mockResolvedValue({ rows: [{ acquired }] }),
    end:     jest.fn().mockResolvedValue(undefined),
    on:      jest.fn((event, cb) => { handlers[event] = cb; }),
    _emit:   (event, ...args) => handlers[event]?.(...args),
  };
}

describe('leaderElection', () => {
  let leaderElection;
  let Client;

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    leaderElection = require('./leaderElection');
    // jest.resetModules() invalida o cache de módulos, inclusive o mock de
    // 'pg' -- um `Client` capturado fora do beforeEach seria uma instância
    // de jest.fn() diferente da que leaderElection.js vê internamente
    // (confirmado ao vivo: comparação de identidade dava false). Pegar o
    // Client de novo aqui, na mesma "passada" do require acima, garante que
    // seja a mesma instância que leaderElection.js importou.
    ({ Client } = require('pg'));
  });

  afterEach(async () => {
    await leaderElection.stop();
    jest.useRealTimers();
  });

  it('isLeader() comeca false antes de start()', () => {
    expect(leaderElection.isLeader()).toBe(false);
  });

  it('vira lider quando pg_try_advisory_lock retorna true', async () => {
    const fake = makeFakeClient({ acquired: true });
    Client.mockImplementation(() => fake);

    leaderElection.start();
    await flush(); // deixa a Promise interna do tryAcquire resolver

    expect(leaderElection.isLeader()).toBe(true);
    expect(fake.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_try_advisory_lock'),
      expect.any(Array)
    );
  });

  it('nao vira lider quando pg_try_advisory_lock retorna false', async () => {
    const fake = makeFakeClient({ acquired: false });
    Client.mockImplementation(() => fake);

    leaderElection.start();
    await flush();

    expect(leaderElection.isLeader()).toBe(false);
  });

  it('perde lideranca quando a conexao emite erro', async () => {
    const fake = makeFakeClient({ acquired: true });
    Client.mockImplementation(() => fake);

    leaderElection.start();
    await flush();
    expect(leaderElection.isLeader()).toBe(true);

    fake._emit('error', new Error('connection lost'));
    expect(leaderElection.isLeader()).toBe(false);
  });

  describe('whenFirstAttemptSettled()', () => {
    // Deferred controlável: a Promise só resolve quando o teste mandar,
    // simulando um round-trip de rede que ainda não voltou.
    function deferred() {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it('resolve imediatamente se chamado antes de start() (nunca pendura)', async () => {
      await expect(leaderElection.whenFirstAttemptSettled()).resolves.toBeUndefined();
    });

    it('so resolve depois que connect() e query() da 1a tentativa resolveram', async () => {
      const connectD = deferred();
      const queryD   = deferred();
      const fake = makeFakeClient({ acquired: true });
      fake.connect.mockReturnValue(connectD.promise);
      fake.query.mockReturnValue(queryD.promise);
      Client.mockImplementation(() => fake);

      leaderElection.start();
      let settled = false;
      leaderElection.whenFirstAttemptSettled().then(() => { settled = true; });

      await flush();
      expect(settled).toBe(false); // connect ainda pendente

      connectD.resolve();
      await flush();
      expect(fake.query).toHaveBeenCalled();
      expect(settled).toBe(false); // query ainda pendente

      queryD.resolve({ rows: [{ acquired: true }] });
      await flush();
      expect(settled).toBe(true);
      expect(leaderElection.isLeader()).toBe(true); // já sabe o resultado quando resolve
    });

    it('resolve (nao rejeita) mesmo quando a 1a tentativa falha', async () => {
      const fake = makeFakeClient();
      fake.connect.mockRejectedValue(new Error('ECONNREFUSED'));
      Client.mockImplementation(() => fake);

      leaderElection.start();

      await expect(leaderElection.whenFirstAttemptSettled()).resolves.toBeUndefined();
      expect(leaderElection.isLeader()).toBe(false);
    });
  });

  // NOTA: fake.query mocka cada chamada de forma independente — um pg.Client
  // real serializa queries numa única conexão (só manda a N+1 depois do
  // readyForQuery da N). Os testes de "trava"/"pior caso" abaixo provam a
  // lógica de timeout/descarte do módulo, não o comportamento do protocolo
  // Postgres sob uma conexão real travada — isso precisaria de um teste de
  // integração contra Postgres real/dockerizado, fora do escopo deste fix.
  describe('connect lento/pendurado (cenario 15-16/11)', () => {
    const RETRY_INTERVAL_MS  = 30000;
    const CONNECT_TIMEOUT_MS = 10000;

    it('passa connectionTimeoutMillis pro pg.Client', () => {
      Client.mockImplementation(() => makeFakeClient());
      leaderElection.start();
      expect(Client).toHaveBeenCalledWith(expect.objectContaining({ connectionTimeoutMillis: CONNECT_TIMEOUT_MS }));
    });

    it('liga keepalive TCP pra detectar conexao morta em minutos, nao horas (incidente 28/11)', () => {
      Client.mockImplementation(() => makeFakeClient());
      leaderElection.start();
      expect(Client).toHaveBeenCalledWith(expect.objectContaining({
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
      }));
    });

    it('configura tcp_keepalives_* no lado do servidor, uma instrucao por vez, antes de disputar o lock (incidente 28/11: conexao orfa presa ~10h)', async () => {
      const fake = makeFakeClient({ acquired: true });
      Client.mockImplementation(() => fake);

      leaderElection.start();
      await flush();

      expect(fake.query.mock.calls[0][0]).toBe('SET tcp_keepalives_idle = 10');
      expect(fake.query.mock.calls[1][0]).toBe('SET tcp_keepalives_interval = 5');
      expect(fake.query.mock.calls[2][0]).toBe('SET tcp_keepalives_count = 3');
      expect(fake.query.mock.calls[3][0]).toContain('pg_try_advisory_lock');
      expect(leaderElection.isLeader()).toBe(true);
    });

    it('segue disputando o lock mesmo se um SET de tcp_keepalives for recusado (best-effort por GUC, nao tudo-ou-nada)', async () => {
      const fake = makeFakeClient({ acquired: true });
      fake.query.mockRejectedValueOnce(new Error('permission denied to set parameter')); // só a 1a SET falha
      Client.mockImplementation(() => fake);

      leaderElection.start();
      await flush();

      expect(fake.query).toHaveBeenCalledTimes(4); // 3 SETs (1 falhou, 2 seguiram) + lock
      expect(leaderElection.isLeader()).toBe(true);
      expect(fake.end).not.toHaveBeenCalled(); // conexao nao foi descartada por causa do SET
    });

    it('SET de tcp_keepalives que trava nao bloqueia pra sempre — timeout aplica e segue pra disputa do lock', async () => {
      const fake = makeFakeClient({ acquired: true });
      fake.query.mockReturnValueOnce(new Promise(() => {})); // 1a SET (tcp_keepalives_idle) trava
      Client.mockImplementation(() => fake);

      leaderElection.start();
      await flush();
      expect(fake.query).toHaveBeenCalledTimes(1); // travado na 1a SET

      jest.advanceTimersByTime(3000); // SET_QUERY_TIMEOUT_MS
      await flush();

      expect(fake.query).toHaveBeenCalledTimes(4); // 3 SETs + disputa do lock, nenhuma pendurou
      expect(leaderElection.isLeader()).toBe(true);
    });

    it('query de disputa do lock que trava descarta a conexao e o retry seguinte cria uma nova (nao prende "acquiring" pra sempre)', async () => {
      const hungLock = makeFakeClient({ acquired: true });
      hungLock.query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes('pg_try_advisory_lock')) {
          return new Promise(() => {}); // só a disputa do lock trava, SETs resolvem normal
        }
        return Promise.resolve({ rows: [{ acquired: true }] });
      });
      const good = makeFakeClient({ acquired: true });
      Client.mockImplementationOnce(() => hungLock).mockImplementation(() => good);

      leaderElection.start();
      await flush();

      jest.advanceTimersByTime(5000); // LOCK_QUERY_TIMEOUT_MS
      await flush();

      expect(hungLock.end).toHaveBeenCalled();
      expect(leaderElection.isLeader()).toBe(false);

      jest.advanceTimersByTime(30000); // RETRY_INTERVAL_MS
      await flush();

      expect(Client).toHaveBeenCalledTimes(2);
      expect(leaderElection.isLeader()).toBe(true);
    });

    it('erro de conexao enquanto a disputa do lock esta em voo nao lanca TypeError (race com o error handler)', async () => {
      // O 'error' handler zera `client` ENQUANTO o await da disputa do lock
      // ainda está pendente — simula a conexão morrendo no meio da query.
      // Sem capturar `client` numa variável local antes do await, reler
      // `client` no catch pegaria null e null.end() quebraria com TypeError.
      const fake = makeFakeClient({ acquired: true });
      fake.query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes('pg_try_advisory_lock')) {
          queueMicrotask(() => fake._emit('error', new Error('socket hang up')));
          return new Promise(() => {}); // nunca resolve, só o timeout decide
        }
        return Promise.resolve({ rows: [{ acquired: true }] });
      });
      Client.mockImplementation(() => fake);

      leaderElection.start();
      await flush();
      expect(leaderElection.isLeader()).toBe(false); // error handler ja zerou client/leaderFlag

      jest.advanceTimersByTime(5000); // LOCK_QUERY_TIMEOUT_MS
      await flush(); // nao deve lancar (TypeError de null.end() seria nao-tratado aqui)

      expect(fake.end).toHaveBeenCalled(); // conexao real ainda foi fechada, mesmo com client() ja null
      expect(leaderElection.isLeader()).toBe(false);
    });

    it('pior caso (todo estagio pendura) ainda termina antes do proximo retry, sem Client duplicado nem acquiring presa pra sempre', async () => {
      // Toda query trava — cada withTimeout tem que expirar pra avançar.
      // Pior caso: 3*SET_QUERY_TIMEOUT_MS (3000 cada) + LOCK_QUERY_TIMEOUT_MS
      // (5000) = 14s, bem abaixo de RETRY_INTERVAL_MS (30s) — a 1a tentativa
      // sempre acaba (descartando a conexão) antes do retry seguinte disparar.
      const fake = makeFakeClient({ acquired: true });
      fake.query.mockReturnValue(new Promise(() => {}));
      Client.mockImplementation(() => fake);

      leaderElection.start();
      await flush();
      expect(fake.query).toHaveBeenCalledTimes(1); // parada na 1a SET

      // Avança um estagio por vez — cada timeout so e agendado depois que o
      // anterior expira e o catch/loop roda (microtask), nao da pra saltar
      // os 14s de uma vez so.
      jest.advanceTimersByTime(3000); await flush(); // 1a SET expira
      jest.advanceTimersByTime(3000); await flush(); // 2a SET expira
      jest.advanceTimersByTime(3000); await flush(); // 3a SET expira
      jest.advanceTimersByTime(5000); await flush(); // disputa do lock expira

      expect(leaderElection.isLeader()).toBe(false);
      expect(fake.end).toHaveBeenCalled(); // conexao travada foi descartada
      expect(Client).toHaveBeenCalledTimes(1); // nenhum Client duplicado enquanto a 1a estava em voo

      jest.advanceTimersByTime(RETRY_INTERVAL_MS - 14000);
      await flush();

      expect(Client).toHaveBeenCalledTimes(2); // retry seguinte cria uma conexao nova, nao presa
    });

    it('connect que nunca resolve estoura o timeout, descarta o Client e libera nova tentativa', async () => {
      const hung = makeFakeClient();
      hung.connect.mockReturnValue(new Promise(() => {}));
      const good = makeFakeClient({ acquired: true });
      Client.mockImplementationOnce(() => hung).mockImplementation(() => good);

      leaderElection.start();
      let settled = false;
      leaderElection.whenFirstAttemptSettled().then(() => { settled = true; });

      // retry de 30s ainda não chegou; antes do timeout, nada muda
      jest.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
      await flush();
      expect(settled).toBe(false);

      jest.advanceTimersByTime(1);
      await flush();
      expect(settled).toBe(true);           // 1a tentativa terminou (falhou), não pendurou
      expect(hung.end).toHaveBeenCalled();  // client meio-conectado descartado
      expect(hung.query).not.toHaveBeenCalled();
      expect(leaderElection.isLeader()).toBe(false);

      // próximo retry cria um Client NOVO (não reaproveita o pendurado)
      jest.advanceTimersByTime(RETRY_INTERVAL_MS);
      await flush();
      expect(Client).toHaveBeenCalledTimes(2);
      expect(leaderElection.isLeader()).toBe(true);
    });

    it('connect que rejeita descarta o Client e o retry seguinte cria um novo', async () => {
      const bad = makeFakeClient();
      bad.connect.mockRejectedValue(new Error('ECONNREFUSED'));
      const good = makeFakeClient({ acquired: true });
      Client.mockImplementationOnce(() => bad).mockImplementation(() => good);

      leaderElection.start();
      await leaderElection.whenFirstAttemptSettled();
      expect(bad.end).toHaveBeenCalled();
      expect(bad.query).not.toHaveBeenCalled();

      jest.advanceTimersByTime(RETRY_INTERVAL_MS);
      await flush();
      expect(Client).toHaveBeenCalledTimes(2);
      expect(good.query).toHaveBeenCalled();
      expect(leaderElection.isLeader()).toBe(true);
    });

    it('erro tardio de um Client descartado nao derruba a lideranca do Client atual', async () => {
      const hung = makeFakeClient();
      hung.connect.mockReturnValue(new Promise(() => {}));
      const good = makeFakeClient({ acquired: true });
      Client.mockImplementationOnce(() => hung).mockImplementation(() => good);

      leaderElection.start();
      jest.advanceTimersByTime(CONNECT_TIMEOUT_MS);
      await flush();
      jest.advanceTimersByTime(RETRY_INTERVAL_MS);
      await flush();
      expect(leaderElection.isLeader()).toBe(true);

      hung._emit('error', new Error('socket hang up'));
      expect(leaderElection.isLeader()).toBe(true);

      // sem o retry achar client === null e abrir uma 3a conexão
      jest.advanceTimersByTime(RETRY_INTERVAL_MS);
      await flush();
      expect(Client).toHaveBeenCalledTimes(2);
    });
  });

  it('stop() encerra a conexao e isLeader() volta a false', async () => {
    const fake = makeFakeClient({ acquired: true });
    Client.mockImplementation(() => fake);

    leaderElection.start();
    await flush();

    await leaderElection.stop();

    expect(fake.end).toHaveBeenCalled();
    expect(leaderElection.isLeader()).toBe(false);
  });
});
