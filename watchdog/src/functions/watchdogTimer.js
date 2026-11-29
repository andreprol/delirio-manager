'use strict';

const { app } = require('@azure/functions');

// Logica de UM alvo (VM) do ciclo de vigilancia e dividida em funcoes pequenas
// (determineResult / performRecovery / maybeDiagnose / processVm) em vez de um unico
// bloco em runCheck -- o bloco unico original passava de complexity:18 no eslint
// (max:10), mesmo sem mudar nenhuma decisao, so a forma como ela e organizada.

// null = degradado (app vivo, banco com problema) -- caller deve pular o alvo sem
// chamar recordResult. 'ok'/'down' = resultado normal pro debounce.
async function determineResult(vm, checkHealth) {
  const health = await checkHealth(vm.healthUrl);
  if (health.reachable && !health.ok) return null;
  return health.reachable && health.ok ? 'ok' : 'down';
}

// Decide a acao de recuperacao (ou nenhuma, em modo observacao) e coleta o
// diagnostico textual da VM -- so tenta as duas coisas quando autoRecover esta ligado,
// igual o desenho original.
async function performRecovery(autoRecover, deps, vmName) {
  const { recoverVm, gatherDiagnostics, computeClient = {}, resourceGroup = '' } = deps;
  if (!autoRecover) {
    return { action: 'nenhuma (modo observacao)', diagText: '(modo observacao, diagnostico nao coletado)' };
  }
  const recovery = await recoverVm(computeClient, resourceGroup, vmName);
  const diagText = await gatherDiagnostics(computeClient, resourceGroup, vmName);
  return { action: recovery.action, diagText };
}

// Reserva uma chamada de IA sob o teto diario (tryReserveCall, atomico -- ver
// aiCallCapStore.js) e so busca a base de conhecimento + chama a IA se a reserva foi
// concedida. Retorna null (sem diagnostico de IA) quando o teto ja foi estourado hoje.
async function maybeDiagnose(deps, vmName, diagText) {
  const {
    tryReserveCall, fetchIncidentDocs, diagnose,
    tableClient = {}, anthropicClient = {}, aiCap, repo = '', branch = '',
  } = deps;
  const today = new Date().toISOString().slice(0, 10);
  const reserved = await tryReserveCall(tableClient, today, aiCap);
  if (!reserved) return null;

  const docs = await fetchIncidentDocs(repo, branch);
  return diagnose(anthropicClient, { vmName, diagnosticText: diagText, incidentDocs: docs });
}

async function processVm(vm, deps) {
  const {
    checkHealth, recordResult, sendIncidentEmail,
    autoRecover, threshold, tableClient = {}, emailApiKey = '', emailTo = '',
  } = deps;

  const result = await determineResult(vm, checkHealth);
  if (result === null) return; // degradado -- nunca reinicia, so alertas de banco ja existentes cuidam disso

  const consecutive = await recordResult(tableClient, vm.name, result);
  // So dispara no PRIMEIRO tick que cruza o threshold (consecutive === threshold), nao
  // em todo tick em que o alvo continua fora (consecutive cresce 4, 5, 6... enquanto o
  // incidente persiste). Sem o '===' exato (so '< threshold' como guarda), cada tick de
  // 20s depois do 3o reenviaria recuperacao+diagnostico+email pro MESMO incidente -- um
  // VM fora por 2min dispararia a pipeline 6x, queimando 6 das 20 chamadas de IA/dia e
  // mandando 6 e-mails duplicados por um unico problema. Quando o alvo se recupera
  // (result 'ok'), recordResult zera o contador (ver computeNext em debounceStore.js) --
  // um incidente FUTURO volta a cruzar o threshold do zero e dispara a pipeline de novo.
  if (result === 'ok' || consecutive !== threshold) return;

  // Incidente confirmado (N falhas seguidas, reachable:false) -- a partir daqui
  // nenhuma falha de recuperacao/diagnostico pode impedir o e-mail de sair, que e
  // o unico sinal que realmente importa agora que ja sabemos que ha um incidente real.
  const { action, diagnosis } = await recoverAndDiagnose(vm, deps, autoRecover);

  await sendIncidentEmail({ apiKey: emailApiKey, to: emailTo, vmName: vm.name, action, diagnosis });
}

// So chamada depois do incidente confirmado (debounce threshold atingido) -- por isso
// pode engolir qualquer erro de recuperacao/diagnostico com seguranca: o caller so
// precisa de uma acao+diagnostico pra montar o e-mail, nunca mais de abortar o ciclo.
async function recoverAndDiagnose(vm, deps, autoRecover) {
  try {
    const recovery = await performRecovery(autoRecover, deps, vm.name);
    const diagnosis = await maybeDiagnose(deps, vm.name, recovery.diagText);
    return { action: recovery.action, diagnosis };
  } catch (err) {
    console.error(`[watchdogTimer] falha ao recuperar/diagnosticar ${vm.name}`, err && err.message ? err.message : err);
    return { action: 'desconhecido (erro durante recuperacao/diagnostico)', diagnosis: null };
  }
}

// Garante que a tabela 'WatchdogState' existe antes do primeiro uso. Numa Storage
// Account nova a tabela ainda nao existe: toda leitura (getEntityOrNull, em
// debounceStore.js/aiCallCapStore.js) veria 404 (indistinguivel de "entidade nao
// existe", caindo no caminho normal de "nunca visto"), mas a escrita seguinte
// (createEntity) TAMBEM veria 404 (TableNotFound -- erro que isRetryableConflict nao
// trata, so trata 409/412 de conflito), propagando pro try/catch por-VM do runCheck e
// sendo engolido ali. Resultado: numa Storage Account nova o pipeline nunca passa de
// recordResult, pra sempre, ate alguem criar a tabela manualmente. createTable() do
// SDK instalado (@azure/data-tables 13.3.2) ja resolve sem erro quando a tabela ja
// existe (TableAlreadyExists tratado dentro do proprio SDK, ver
// node_modules/@azure/data-tables/.../utils/errorHelpers.js) -- o catch abaixo e
// defesa extra pro caso de uma versao futura do SDK deixar de garantir isso, nunca
// escondendo outro tipo de erro (ex: rede, auth, TableBeingDeleted, que tambem e 409
// mas com outro odata code).
async function ensureTableExists(tableClient) {
  try {
    await tableClient.createTable();
  } catch (err) {
    const odataCode = err && err.details && err.details.odataError && err.details.odataError.code;
    if (odataCode === 'TableAlreadyExists') return;
    throw err;
  }
}

async function runCheck(deps) {
  for (const vm of deps.vms) {
    try {
      await processVm(vm, deps);
    } catch (err) {
      console.error(`[watchdogTimer] falha inesperada processando ${vm.name} -- pulando pro proximo alvo`, err && err.message ? err.message : err);
    }
  }
}

app.timer('watchdogTimer', {
  schedule: '*/20 * * * * *',
  handler: async (_timer, context) => {
    const { TableClient } = require('@azure/data-tables');
    const { ComputeManagementClient } = require('@azure/arm-compute');
    const { DefaultAzureCredential } = require('@azure/identity');
    const Anthropic = require('@anthropic-ai/sdk');
    const { checkHealth } = require('../healthCheck');
    const { recordResult } = require('../debounceStore');
    const { recoverVm } = require('../recovery');
    const { gatherDiagnostics } = require('../diagnosticGather');
    const { fetchIncidentDocs } = require('../incidentKnowledgeBase');
    const { tryReserveCall } = require('../aiCallCapStore');
    const { diagnose } = require('../aiDiagnosis');
    const { sendIncidentEmail } = require('../emailAlert');

    const credential = new DefaultAzureCredential();
    const tableClient = TableClient.fromConnectionString(
      process.env.AzureWebJobsStorage, 'WatchdogState'
    );
    await ensureTableExists(tableClient);
    const computeClient = new ComputeManagementClient(credential, process.env.SUBSCRIPTION_ID);
    const anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    await runCheck({
      checkHealth, recordResult, recoverVm, gatherDiagnostics,
      fetchIncidentDocs, tryReserveCall, diagnose, sendIncidentEmail,
      tableClient, computeClient, anthropicClient,
      autoRecover: process.env.WATCHDOG_AUTO_RECOVER === 'true',
      threshold: Number(process.env.DEBOUNCE_THRESHOLD || 3),
      aiCap: Number(process.env.AI_DAILY_CAP || 20),
      resourceGroup: process.env.RESOURCE_GROUP,
      repo: process.env.GITHUB_REPO,
      branch: process.env.GITHUB_BRANCH,
      emailApiKey: process.env.RESEND_API_KEY,
      emailTo: process.env.ALERT_EMAIL_TO,
      vms: [
        { name: process.env.VM1_NAME, healthUrl: process.env.VM1_HEALTH_URL },
        { name: process.env.VM2_NAME, healthUrl: process.env.VM2_HEALTH_URL },
      ],
    });
    context.log('watchdogTimer: ciclo concluido');
  },
});

module.exports = { runCheck, ensureTableExists };
