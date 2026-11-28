'use strict';

const { recordResult, getConsecutiveFailures } = require('../src/debounceStore');

function makeFakeTableClient(initialRows = {}) {
  const rows = { ...initialRows };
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
    async upsertEntity(entity) {
      rows[`${entity.partitionKey}/${entity.rowKey}`] = entity;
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
});
