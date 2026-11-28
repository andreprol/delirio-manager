'use strict';

// Uma linha por dia UTC (YYYY-MM-DD) na tabela 'WatchdogState', partition key fixa
// "aicap", row key = dateKey. Guarda so o contador de chamadas de IA feitas no dia --
// decisao de qual e o teto (cap) e do orquestrador (outro modulo), via isUnderCap.
//
// 'WatchdogState' e UMA tabela compartilhada entre modulos irmaos (nao existe uma
// tabela separada por modulo): debounceStore.js usa a partition key 'debounce' e
// este modulo usa 'aicap' na mesma tabela. A partition key e a UNICA coisa que evita
// contaminacao cruzada entre os dois -- ao copiar/colar este arquivo pra um novo
// store, nao esquecer de trocar o valor abaixo.
const PARTITION_KEY = 'aicap';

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

// Le a entidade (com etag) ou retorna null se o dia nunca foi visto. Erros que nao
// sejam 404 sempre propagam -- nunca tratar outra falha (ex: 500, timeout) como "0".
async function getEntityOrNull(tableClient, dateKey) {
  try {
    return await tableClient.getEntity(PARTITION_KEY, dateKey);
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

async function getTodayCount(tableClient, dateKey) {
  const entity = await getEntityOrNull(tableClient, dateKey);
  return (entity && entity.count) || 0;
}

// Primeira vez vendo esse dia (getEntityOrNull nao achou nada). createEntity (nao
// upsertEntity) de proposito: se outra invocacao sobreposta tambem viu "nao existe" e
// criou primeiro, o Table Storage responde 409 e o caller (incrementTodayCount) repete
// o ciclo -- upsertEntity aceitaria a escrita calada e perderia o incremento de uma das
// duas chamadas, exatamente a race que este modulo existe pra evitar (o teto diario de
// chamadas de IA depende de nenhum incremento se perder).
async function createInitialEntity(tableClient, dateKey) {
  await tableClient.createEntity({
    partitionKey: PARTITION_KEY,
    rowKey: dateKey,
    count: 1,
  });
  return 1;
}

// Update condicional via ETag (ver comentario em incrementTodayCount). Deixa o 412
// (etag desatualizado) propagar pro caller decidir se tenta de novo.
async function updateEntityWithEtag(tableClient, dateKey, entity) {
  const next = (entity.count || 0) + 1;
  await tableClient.updateEntity(
    {
      partitionKey: PARTITION_KEY,
      rowKey: dateKey,
      count: next,
    },
    'Replace',
    { etag: entity.etag },
  );
  return next;
}

async function incrementTodayCount(tableClient, dateKey) {
  // Concorrencia otimista: mesma razao de debounceStore.js -- uma invocacao sobreposta
  // (ex: orquestrador ainda processando um diagnostico de IA anterior) pode rodar ao
  // mesmo tempo que o proximo tick do timer chamando incrementTodayCount de novo pro
  // mesmo dia. Sem isso, dois reads concorrentes do mesmo `count` (ou dois reads
  // concorrentes vendo "dia novo") resultariam em dois writes do mesmo `next`, perdendo
  // um incremento silenciosamente -- o pior cenario possivel aqui, porque o proprio
  // motivo deste contador existir e impor um teto duro: perder incrementos deixaria a
  // contagem real de chamadas de IA exceder o teto sem o store saber. Por isso o ciclo
  // read-compute-write inteiro (nao so o write) e repetido ate MAX_ATTEMPTS vezes quando
  // o write falha por conflito (409 na criacao, 412 no update por etag desatualizado).
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const entity = await getEntityOrNull(tableClient, dateKey);

    try {
      if (!entity) {
        return await createInitialEntity(tableClient, dateKey);
      }
      return await updateEntityWithEtag(tableClient, dateKey, entity);
    } catch (err) {
      if (isRetryableConflict(err, attempt)) continue;
      throw err;
    }
  }

  // Inalcancavel: o loop sempre retorna ou lanca dentro de MAX_ATTEMPTS iteracoes.
  throw new Error(`aiCallCapStore: incrementTodayCount esgotou ${MAX_ATTEMPTS} tentativas pra ${dateKey}`);
}

// ATENCAO: este check isolado tem uma janela de corrida com incrementTodayCount --
// entre o read daqui e o write de incrementTodayCount, outra invocacao sobreposta pode
// fazer o mesmo read e tambem ver "sob o teto", e as duas prosseguirem (ex: as duas
// chamarem a IA paga). Pra reservar uma chamada de IA de forma segura sob concorrencia,
// usar tryReserveCall em vez de isUnderCap+incrementTodayCount separados.
async function isUnderCap(tableClient, dateKey, cap) {
  return (await getTodayCount(tableClient, dateKey)) < cap;
}

// Reserva atomica de uma chamada de IA: igual ao ciclo read-compute-write de
// incrementTodayCount (mesma concorrencia otimista, mesmo MAX_ATTEMPTS), mas com a
// checagem do teto feita DENTRO do proprio ciclo, usando o `count` recem-lido na mesma
// iteracao -- nao um valor lido antes por outra chamada (isUnderCap) nem um valor stale
// de uma iteracao anterior deste mesmo loop. Isso fecha a janela de corrida descrita no
// comentario de isUnderCap: cada tentativa so decide com base no estado que ELA MESMA
// acabou de ler.
//
// Retorna true se o contador estava sob o teto e foi incrementado (reserva concedida).
// Retorna false se o contador ja estava no teto (reserva negada) -- nesse caso NADA e
// escrito: um "nao" legitimo nao e um conflito, entao nao precisa (e nao deve) retry.
async function tryReserveCall(tableClient, dateKey, cap) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const entity = await getEntityOrNull(tableClient, dateKey);
    const currentCount = (entity && entity.count) || 0;

    if (currentCount >= cap) {
      return false;
    }

    try {
      if (!entity) {
        await createInitialEntity(tableClient, dateKey);
      } else {
        await updateEntityWithEtag(tableClient, dateKey, entity);
      }
      return true;
    } catch (err) {
      if (isRetryableConflict(err, attempt)) continue;
      throw err;
    }
  }

  // Inalcancavel: o loop sempre retorna ou lanca dentro de MAX_ATTEMPTS iteracoes.
  throw new Error(`aiCallCapStore: tryReserveCall esgotou ${MAX_ATTEMPTS} tentativas pra ${dateKey}`);
}

module.exports = { getTodayCount, incrementTodayCount, isUnderCap, tryReserveCall };
