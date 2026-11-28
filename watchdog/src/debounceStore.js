'use strict';

// Uma linha por alvo (vm1/vm2 etc) na tabela WatchdogDebounce, partition key fixa
// "debounce", row key = nome do alvo. Guarda so o contador de falhas consecutivas --
// decisao de threshold/quando disparar recuperacao e do orquestrador (outro modulo).
const PARTITION_KEY = 'debounce';

async function getConsecutiveFailures(tableClient, target) {
  try {
    const entity = await tableClient.getEntity(PARTITION_KEY, target);
    return entity.consecutiveFailures || 0;
  } catch (err) {
    if (err.statusCode === 404) return 0;
    throw err;
  }
}

async function recordResult(tableClient, target, result) {
  const current = await getConsecutiveFailures(tableClient, target);
  const next = result === 'down' ? current + 1 : 0;
  await tableClient.upsertEntity({
    partitionKey: PARTITION_KEY,
    rowKey: target,
    consecutiveFailures: next,
  });
  return next;
}

module.exports = { recordResult, getConsecutiveFailures };
