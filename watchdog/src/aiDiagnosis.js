'use strict';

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

async function diagnose(anthropicClient, { vmName, diagnosticText, incidentDocs }) {
  // Erros da API (rate limit, timeout, chave invalida) propagam pro caller -- um
  // diagnostico de IA que falhou nao deve ser confundido com "(sem resposta da IA)",
  // que e reservado pro caso em que a API respondeu mas sem nenhum bloco de texto.
  const response = await anthropicClient.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 1024,
    messages: [{ role: 'user', content: buildPrompt({ vmName, diagnosticText, incidentDocs }) }],
  });
  const textBlock = response.content.find(b => b.type === 'text');
  return textBlock ? textBlock.text : '(sem resposta da IA)';
}

module.exports = { diagnose, buildPrompt };
