'use strict';

const { getTodayCount, incrementTodayCount, isUnderCap, tryReserveCall } = require('../src/aiCallCapStore');

// Fake @azure/data-tables TableClient -- mesma semantica do fake em debounceStore.test.js
// (ver comentario la pra detalhes): createEntity rejeita com 409 se a entidade ja existe,
// updateEntity rejeita com 412 se o etag passado em options.etag nao bate com o etag atual.
function makeFakeTableClient(initialRows = {}) {
  let etagCounter = 0;
  const rows = {};
  for (const [key, value] of Object.entries(initialRows)) {
    rows[key] = { ...value, etag: `etag-${etagCounter++}` };
  }

  return {
    async getEntity(partitionKey, rowKey) {
      const key = `${partitionKey}/${rowKey}`;
      if (!rows[key]) {
        const err = new Error('not found');
        err.statusCode = 404;
        throw err;
      }
      return rows[key];
    },
    async createEntity(entity) {
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      if (rows[key]) {
        const err = new Error('entity already exists');
        err.statusCode = 409;
        throw err;
      }
      rows[key] = { ...entity, etag: `etag-${etagCounter++}` };
      return rows[key];
    },
    async upsertEntity(entity) {
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      rows[key] = { ...entity, etag: `etag-${etagCounter++}` };
      return rows[key];
    },
    async updateEntity(entity, _mode, options) {
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      const existing = rows[key];
      if (!existing) {
        const err = new Error('not found');
        err.statusCode = 404;
        throw err;
      }
      if (options && options.etag && options.etag !== existing.etag) {
        const err = new Error('precondition failed (etag desatualizado)');
        err.statusCode = 412;
        throw err;
      }
      rows[key] = { ...entity, etag: `etag-${etagCounter++}` };
      return rows[key];
    },
    _rows: rows,
  };
}

describe('aiCallCapStore', () => {
  const today = '2026-11-29';

  test('getTodayCount retorna 0 pra dia nunca visto', async () => {
    const client = makeFakeTableClient();
    expect(await getTodayCount(client, today)).toBe(0);
  });

  test('incrementTodayCount soma 1 por chamada', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, today);
    await incrementTodayCount(client, today);
    expect(await getTodayCount(client, today)).toBe(2);
  });

  test('isUnderCap true quando count < limite', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, today);
    expect(await isUnderCap(client, today, 20)).toBe(true);
  });

  test('isUnderCap false quando count >= limite', async () => {
    const client = makeFakeTableClient();
    for (let i = 0; i < 20; i++) {
      await incrementTodayCount(client, today);
    }
    expect(await getTodayCount(client, today)).toBe(20);
    expect(await isUnderCap(client, today, 20)).toBe(false);
  });

  test('dias diferentes tem contadores independentes', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, '2026-11-29');
    await incrementTodayCount(client, '2026-11-30');
    await incrementTodayCount(client, '2026-11-30');
    expect(await getTodayCount(client, '2026-11-29')).toBe(1);
    expect(await getTodayCount(client, '2026-11-30')).toBe(2);
  });

  test('getEntity com erro != 404 propaga em getTodayCount (nao retorna 0 silenciosamente)', async () => {
    const client = makeFakeTableClient();
    client.getEntity = async () => {
      const err = new Error('erro interno do servico');
      err.statusCode = 500;
      throw err;
    };
    await expect(getTodayCount(client, today)).rejects.toMatchObject({ statusCode: 500 });
  });

  test('getEntity com erro != 404 propaga em incrementTodayCount (nao trata como dia novo)', async () => {
    const client = makeFakeTableClient();
    client.getEntity = async () => {
      const err = new Error('erro interno do servico');
      err.statusCode = 500;
      throw err;
    };
    await expect(incrementTodayCount(client, today)).rejects.toMatchObject({ statusCode: 500 });
  });

  test('incrementTodayCount tenta de novo quando updateEntity falha com 412 (etag desatualizado por escrita concorrente)', async () => {
    const client = makeFakeTableClient();
    // Cria a entidade primeiro (fora do caminho de retry, que so existe depois que a entidade existe).
    await incrementTodayCount(client, today);

    const realUpdateEntity = client.updateEntity.bind(client);
    let updateCalls = 0;
    client.updateEntity = async (entity, mode, options) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        // Simula outra invocacao sobrepondo e escrevendo entre o read e o write desta chamada.
        const err = new Error('precondition failed (etag desatualizado)');
        err.statusCode = 412;
        throw err;
      }
      return realUpdateEntity(entity, mode, options);
    };

    const next = await incrementTodayCount(client, today);

    expect(next).toBe(2);
    expect(updateCalls).toBe(2);
    expect(await getTodayCount(client, today)).toBe(2);
  });

  test('incrementTodayCount nao perde incremento quando duas invocacoes sobrepostas veem o mesmo dia novo (createEntity conflita com 409)', async () => {
    const client = makeFakeTableClient();

    // Sem await entre as duas chamadas: ambas leem getEntity antes de qualquer
    // createEntity rodar, reproduzindo a invocacao sobreposta real pra um dia nunca
    // visto. Uma das duas cria a entidade; a outra recebe 409 do createEntity e repete
    // o ciclo lendo a entidade recem-criada. Este teste falharia (ambas retornando 1)
    // contra uma implementacao naive de upsertEntity incondicional.
    const [firstResult, secondResult] = await Promise.all([
      incrementTodayCount(client, today),
      incrementTodayCount(client, today),
    ]);

    expect([firstResult, secondResult].sort()).toEqual([1, 2]);
    expect(await getTodayCount(client, today)).toBe(2);
  });

  test('incrementTodayCount desiste depois de um numero limitado de tentativas e relanca o 412', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, today);

    let updateCalls = 0;
    client.updateEntity = async () => {
      updateCalls += 1;
      const err = new Error('precondition failed (etag desatualizado)');
      err.statusCode = 412;
      throw err;
    };

    await expect(incrementTodayCount(client, today)).rejects.toMatchObject({ statusCode: 412 });
    // Nao pode retry infinito -- numero pequeno e limitado de tentativas.
    expect(updateCalls).toBeGreaterThan(0);
    expect(updateCalls).toBeLessThanOrEqual(3);
  });

  test('tryReserveCall incrementa e retorna true quando o contador esta sob o teto', async () => {
    const client = makeFakeTableClient();

    const firstReserved = await tryReserveCall(client, today, 5);
    expect(firstReserved).toBe(true);
    expect(await getTodayCount(client, today)).toBe(1);

    const secondReserved = await tryReserveCall(client, today, 5);
    expect(secondReserved).toBe(true);
    expect(await getTodayCount(client, today)).toBe(2);
  });

  test('tryReserveCall nega e NAO escreve quando o contador ja esta no teto', async () => {
    const client = makeFakeTableClient();
    const cap = 5;
    for (let i = 0; i < cap; i++) {
      await incrementTodayCount(client, today);
    }
    expect(await getTodayCount(client, today)).toBe(cap);

    // Snapshot profundo das linhas (inclui etag) pra provar que nenhuma escrita
    // aconteceu -- nao so que o contador ficou igual, mas que a linha nem foi tocada.
    const rowsSnapshotBefore = JSON.parse(JSON.stringify(client._rows));

    const reserved = await tryReserveCall(client, today, cap);

    expect(reserved).toBe(false);
    expect(await getTodayCount(client, today)).toBe(cap);
    expect(client._rows).toEqual(rowsSnapshotBefore);
  });

  test('tryReserveCall sob concorrencia real: com 1 vaga restante, exatamente UMA de 3 chamadas simultaneas ganha', async () => {
    const client = makeFakeTableClient();
    const cap = 3;

    // Deixa o contador em cap-1 (uma vaga restante) antes da corrida.
    for (let i = 0; i < cap - 1; i++) {
      await incrementTodayCount(client, today);
    }
    expect(await getTodayCount(client, today)).toBe(cap - 1);

    // Sem await entre as tres chamadas: as tres executam sincronamente ate o primeiro
    // await (dentro de getEntityOrNull) antes de qualquer uma escrever -- reproduzindo
    // 3 invocacoes sobrepostas reais vendo o MESMO contador (cap-1) ao mesmo tempo.
    // Esse e o cenario que tryReserveCall existe pra fechar: sem a checagem de teto
    // dentro do proprio ciclo read-compute-write, as 3 poderiam "ganhar".
    const results = await Promise.all([
      tryReserveCall(client, today, cap),
      tryReserveCall(client, today, cap),
      tryReserveCall(client, today, cap),
    ]);

    const wins = results.filter((r) => r === true);
    const denials = results.filter((r) => r === false);

    expect(wins.length).toBe(1);
    expect(denials.length).toBe(2);
    // Nem cap+1 (dupla reserva da ultima vaga) nem cap-1+1=cap-... o contador final
    // tem que ser EXATAMENTE cap, nunca mais (overrun) nem menos (reserva perdida).
    expect(await getTodayCount(client, today)).toBe(cap);
  });
});
