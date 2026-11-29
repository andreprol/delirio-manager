'use strict';

const { recordResult, getConsecutiveFailures } = require('../src/debounceStore');

// Fake @azure/data-tables TableClient. Entidades reais carregam um `etag` (ver
// node_modules/@azure/data-tables/dist/browser/models.d.ts, TableEntityResult) --
// esse fake reproduz isso e simula a semantica real de createEntity/updateEntity:
// createEntity rejeita com 409 se a entidade ja existe, updateEntity rejeita com 412
// se o etag passado em options.etag nao bate com o etag atual (concorrencia otimista).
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

describe('debounceStore', () => {
  test('recordResult(down) incrementa o contador do zero', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    const count = await getConsecutiveFailures(client, 'vm1');
    expect(count).toBe(1);
  });

  test('recordResult(down) repetido incrementa a cada chamada', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(3);
  });

  test('recordResult(ok) zera o contador', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'ok');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(0);
  });

  test('alvos diferentes tem contadores independentes', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm2', 'down');
    await recordResult(client, 'vm2', 'down');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(1);
    expect(await getConsecutiveFailures(client, 'vm2')).toBe(2);
  });

  test('getConsecutiveFailures retorna 0 pra alvo nunca visto', async () => {
    const client = makeFakeTableClient();
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(0);
  });

  test('getEntity com erro != 404 propaga em getConsecutiveFailures (nao retorna 0 silenciosamente)', async () => {
    const client = makeFakeTableClient();
    client.getEntity = async () => {
      const err = new Error('erro interno do servico');
      err.statusCode = 500;
      throw err;
    };
    await expect(getConsecutiveFailures(client, 'vm1')).rejects.toMatchObject({ statusCode: 500 });
  });

  test('getEntity com erro != 404 propaga em recordResult (nao trata como alvo novo)', async () => {
    const client = makeFakeTableClient();
    client.getEntity = async () => {
      const err = new Error('erro interno do servico');
      err.statusCode = 500;
      throw err;
    };
    await expect(recordResult(client, 'vm1', 'down')).rejects.toMatchObject({ statusCode: 500 });
  });

  test('recordResult rejeita result que nao seja "down" nem "ok"', async () => {
    const client = makeFakeTableClient();
    await expect(recordResult(client, 'vm1', 'degradado')).rejects.toThrow(
      'debounceStore: result invalido: degradado',
    );
  });

  test('recordResult tenta de novo quando updateEntity falha com 412 (etag desatualizado por escrita concorrente)', async () => {
    const client = makeFakeTableClient();
    // Cria a entidade primeiro (fora do caminho de retry, que so existe depois que a entidade existe).
    await recordResult(client, 'vm1', 'down');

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

    const next = await recordResult(client, 'vm1', 'down');

    expect(next).toBe(2);
    expect(updateCalls).toBe(2);
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(2);
  });

  test('recordResult nao perde incremento quando duas invocacoes sobrepostas veem o mesmo alvo novo (createEntity conflita com 409)', async () => {
    const client = makeFakeTableClient();

    // Sem await entre as duas chamadas: ambas leem getEntity antes de qualquer
    // createEntity rodar, reproduzindo a invocacao sobreposta real (overlapping
    // timer trigger) pra um alvo nunca visto. Uma das duas cria a entidade; a outra
    // recebe 409 do createEntity e repete o ciclo lendo a entidade recem-criada.
    const [firstResult, secondResult] = await Promise.all([
      recordResult(client, 'vm1', 'down'),
      recordResult(client, 'vm1', 'down'),
    ]);

    // A ordem exata entre as duas chamadas pode variar, mas o resultado final tem
    // que refletir os DOIS incrementos -- nunca as duas retornando 1 (incremento
    // perdido, o bug que upsertEntity incondicional reintroduziria aqui).
    expect([firstResult, secondResult].sort()).toEqual([1, 2]);
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(2);
  });

  test('recordResult desiste depois de um numero limitado de tentativas e relanca o 412', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');

    let updateCalls = 0;
    client.updateEntity = async () => {
      updateCalls += 1;
      const err = new Error('precondition failed (etag desatualizado)');
      err.statusCode = 412;
      throw err;
    };

    await expect(recordResult(client, 'vm1', 'down')).rejects.toMatchObject({ statusCode: 412 });
    // Nao pode retry infinito -- numero pequeno e limitado de tentativas.
    expect(updateCalls).toBeGreaterThan(0);
    expect(updateCalls).toBeLessThanOrEqual(3);
  });
});
