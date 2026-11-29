'use strict';

// Timeout proprio pra chamada anthropicClient.messages.create -- best-effort com
// orcamento de tempo fixo. maxRetries:0 abaixo porque o SDK (@anthropic-ai/sdk) retenta
// por padrao ANTES de checar se o erro foi timeout (node_modules/@anthropic-ai/sdk/
// core.js:301-308) -- sem isso o pior caso real vira ~3x timeoutMs + backoff, nao
// timeoutMs como o nome sugere. Historico completo (incidentes, horarios) no commit.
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

// claude-sonnet-5-5 "pensa" por padrao mesmo sem tool_use no pedido, e o thinking
// consome tokens do MESMO orcamento de max_tokens que o texto final -- sem desligar
// isso, response.content pode ficar so com bloco "thinking", sem "text" (causa real
// do "(sem resposta da IA)", ver commit que introduziu esta linha). {type:'disabled'}
// e rejeitado com 400 pela API neste modelo -- {type:'between_tools'} e a forma
// documentada (pela propria mensagem de erro da API) de zerar thinking_tokens.
// INVARIANTE: so zera thinking_tokens porque este request nao usa `tools`. Se `tools`
// for adicionado aqui no futuro, reavaliar thinking/max_tokens -- "between tools" pode
// voltar a consumir orcamento entre chamadas de tool.
const THINKING_CONFIG = { type: 'between_tools' };

async function diagnose(anthropicClient, { vmName, diagnosticText, incidentDocs }, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await anthropicClient.messages.create(
    {
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      thinking: THINKING_CONFIG,
      messages: [{ role: 'user', content: buildPrompt({ vmName, diagnosticText, incidentDocs }) }],
    },
    { timeout: timeoutMs, maxRetries: 0 }
  );
  const textBlock = response.content.find(b => b.type === 'text');
  if (!textBlock) {
    // Mesma falta de visibilidade que exigiu 2 incidentes reais + probe manual na API
    // pra achar a causa raiz da vez anterior -- logar o suficiente pra nao repetir isso.
    console.error(
      `[aiDiagnosis] resposta sem bloco de texto -- stop_reason=${response.stop_reason}, ` +
        `blocos=${response.content.map(b => b.type).join(',')}`
    );
  }
  return textBlock ? textBlock.text : '(sem resposta da IA)';
}

module.exports = { diagnose, buildPrompt, DEFAULT_TIMEOUT_MS, parseTimeoutEnv, THINKING_CONFIG };
