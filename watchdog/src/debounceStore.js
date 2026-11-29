'use strict';

// Uma linha por alvo (vm1/vm2 etc) na tabela 'WatchdogState', partition key fixa
// "debounce", row key = nome do alvo. Guarda so o contador de falhas consecutivas --
// decisao de threshold/quando disparar recuperacao e do orquestrador (outro modulo).
//
// 'WatchdogState' e UMA tabela compartilhada entre modulos irmaos (nao existe uma
// tabela separada por modulo): este store usa a partition key 'debounce' e
// aiCallCapStore.js (Task 4) usa 'aicap' na mesma tabela. A partition key e a
// UNICA coisa que evita contaminacao cruzada entre os dois -- ao copiar/colar este
// arquivo pra um novo store, nao esquecer de trocar o valor abaixo.
const PARTITION_KEY = 'debounce';

// Numero de tentativas do ciclo read-compute-write antes de desistir e relancar o
// erro de concorrencia (409/412). Bounded on purpose -- nao e pra ser um retry infinito.
const MAX_ATTEMPTS = 3;

// Status HTTP que significam "outra invocacao escreveu entre o nosso read e o nosso
// write" -- 409 (createEntity: alguem criou a entidade primeiro) e 412 (updateEntity:
// etag desatualizado). Ambos sao motivo pra repetir o ciclo read-compute-write inteiro,
// nunca pra tratar como sucesso ou como "0".
const CONFLICT_STATUS_CODES = new Set([409, 412]);

function isRetryableConflict(err, attempt) {
  return attempt < MAX_ATTEMPTS - 1 && CONFLICT_STATUS_CODES.has(err.statusCode);
}

// Le a entidade (com etag) ou retorna null se o alvo nunca foi visto. Erros que nao
// sejam 404 sempre propagam -- nunca tratar outra falha (ex: 500, timeout) como "0".
async function getEntityOrNull(tableClient, target) {
  try {
    return await tableClient.getEntity(PARTITION_KEY, target);
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

async function getConsecutiveFailures(tableClient, target) {
  const entity = await getEntityOrNull(tableClient, target);
  return (entity && entity.consecutiveFailures) || 0;
}

function computeNext(result, current) {
  return result === 'down' ? current + 1 : 0;
}

// Primeira vez vendo esse alvo (getEntityOrNull nao achou nada). createEntity (nao
// upsertEntity) de proposito: se outra invocacao sobreposta tambem viu "nao existe" e
// criou primeiro, o Table Storage responde 409 e o caller (recordResult) repete o
// ciclo -- upsertEntity aceitaria a escrita calada e perderia o incremento de uma das
// duas chamadas, exatamente a race que este modulo existe pra evitar.
async function createInitialEntity(tableClient, target, result) {
  const next = computeNext(result, 0);
  await tableClient.createEntity({
    partitionKey: PARTITION_KEY,
    rowKey: target,
    consecutiveFailures: next,
  });
  return next;
}

// Update condicional via ETag (ver comentario em recordResult). Deixa o 412 (etag
// desatualizado) propagar pro caller decidir se tenta de novo.
async function updateEntityWithEtag(tableClient, target, entity, result) {
  const next = computeNext(result, entity.consecutiveFailures || 0);
  await tableClient.updateEntity(
    {
      partitionKey: PARTITION_KEY,
      rowKey: target,
      consecutiveFailures: next,
    },
    'Replace',
    { etag: entity.etag },
  );
  return next;
}

async function recordResult(tableClient, target, result) {
  if (result !== 'down' && result !== 'ok') {
    throw new Error(`debounceStore: result invalido: ${result}`);
  }

  // Concorrencia otimista: o timer trigger do Azure Functions so garante que duas
  // instancias escaladas nao disparam o MESMO tick simultaneamente -- isso nao impede
  // uma invocacao sobreposta (ex: orquestrador chamando restart de VM, que pode levar
  // minutos, antes do proximo tick de 20s chamar recordResult de novo pro mesmo alvo).
  // Sem isso, dois reads concorrentes do mesmo `current` (ou dois reads concorrentes
  // vendo "alvo novo") resultariam em dois writes do mesmo `next`, perdendo um
  // incremento silenciosamente. Por isso o ciclo read-compute-write inteiro (nao so o
  // write) e repetido ate MAX_ATTEMPTS vezes quando o write falha por conflito (409 na
  // criacao, 412 no update por etag desatualizado).
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const entity = await getEntityOrNull(tableClient, target);

    try {
      if (!entity) {
        return await createInitialEntity(tableClient, target, result);
      }
      return await updateEntityWithEtag(tableClient, target, entity, result);
    } catch (err) {
      if (isRetryableConflict(err, attempt)) continue;
      throw err;
    }
  }

  // Inalcancavel: o loop sempre retorna ou lanca dentro de MAX_ATTEMPTS iteracoes.
  throw new Error(`debounceStore: recordResult esgotou ${MAX_ATTEMPTS} tentativas pra ${target}`);
}

module.exports = { recordResult, getConsecutiveFailures };
