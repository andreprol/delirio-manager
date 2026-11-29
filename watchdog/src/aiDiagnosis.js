'use strict';

// Bug real de 29/11/2026: diagnose() nao tinha timeout proprio na chamada
// anthropicClient.messages.create -- um incidente real ficou sem e-mail porque essa
// chamada travou (hipotese mais provavel, nao comprovada por log -- Application Insights
// nao configurado) e a invocacao nunca chegou em sendIncidentEmail. Diferente do Run
// Command em diagnosticGather.js (que pode legitimamente levar minutos), uma chamada de
// 1024 max_tokens a API da Anthropic nunca deveria levar isso -- por isso o default aqui e
// bem mais curto. O SDK (@anthropic-ai/sdk ^0.32.1) aceita `timeout` como RequestOptions
// (2o argumento de .create()) e lanca erro (nao trava a Promise) quando estoura --
// propaga pro caller igual qualquer outro erro de API (rate limit, chave invalida etc.),
// mesmo contrato que o comentario de diagnose() ja documentava.
//
// code-reviewer achou (confirmado lendo node_modules/@anthropic-ai/sdk/core.js:301-308):
// o SDK trata timeout como qualquer erro de fetch e RETENTA antes de checar se foi
// AbortError (default maxRetries=2 -- 3 tentativas de ate timeoutMs cada + backoff entre
// elas = pior caso real ~3x o valor configurado, nao o valor em si). Por isso maxRetries:0
// abaixo -- essa chamada e best-effort com orcamento de tempo fixo, retry so reintroduziria
// o mesmo risco de travar o e-mail que este fix existe pra eliminar.
const DEFAULT_TIMEOUT_MS = parseTimeoutEnv(process.env.AI_DIAGNOSIS_TIMEOUT_MS, 60_000);

function parseTimeoutEnv(raw, fallbackMs) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

// Monta o prompt (diagnostico coletado da VM + base de conhecimento de incidentes ja
// documentados) e pede causa raiz + fix proposto pra IA -- nunca gera codigo, so analise
// e direcao, pra uma sessao de desenvolvimento aplicar depois. anthropicClient e sempre
// injetado pelo caller (igual computeClient em recovery.js/diagnosticGather.js), pra
// ficar testavel com um fake simples (ver test/aiDiagnosis.test.js).
function buildPrompt({ vmName, diagnosticText, incidentDocs }) {
  const kb = incidentDocs.map(d => `### ${d.name}\n${d.content}`).join('\n\n');
  return `Um agente de vigilância detectou e tentou recuperar uma queda na VM "${vmName}" do
Delirio Manager (sistema de gestão de 130+ PCs de uma rede de restaurantes).

Diagnóstico coletado da VM no momento da queda:
${diagnosticText}

Base de conhecimento de incidentes já documentados neste sistema:
${kb || '(nenhum documentado ainda)'}

Com base nisso, dê: 1) a causa raiz mais provável, citando o padrão da base de conhecimento se
bater; 2) um fix proposto em texto, pra uma sessão de desenvolvimento aplicar depois — não gere
código, só a análise e a direção do fix.`;
}

async function diagnose(anthropicClient, { vmName, diagnosticText, incidentDocs }, timeoutMs = DEFAULT_TIMEOUT_MS) {
  // Erros da API (rate limit, timeout, chave invalida) propagam pro caller -- um
  // diagnostico de IA que falhou nao deve ser confundido com "(sem resposta da IA)",
  // que e reservado pro caso em que a API respondeu mas sem nenhum bloco de texto.
  const response = await anthropicClient.messages.create(
    {
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: buildPrompt({ vmName, diagnosticText, incidentDocs }) }],
    },
    { timeout: timeoutMs, maxRetries: 0 }
  );
  const textBlock = response.content.find(b => b.type === 'text');
  return textBlock ? textBlock.text : '(sem resposta da IA)';
}

module.exports = { diagnose, buildPrompt, DEFAULT_TIMEOUT_MS, parseTimeoutEnv };
