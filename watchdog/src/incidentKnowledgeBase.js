'use strict';

// Repo publico (andreprol/delirio-manager) -- sem token, raw.githubusercontent.com direto.
// Le ao vivo a cada diagnostico, nunca embutido no deploy (ver spec secao E).
async function fetchIncidentDocs(repo, branch) {
  const listUrl = `https://api.github.com/repos/${repo}/contents/docs/incidentes?ref=${branch}`;
  let listRes;
  try {
    listRes = await fetch(listUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dt-manager-watchdog' },
    });
  } catch (err) {
    // Falha de rede (DNS, timeout, GitHub fora do ar) -- degrada pra "sem base de
    // conhecimento" em vez de derrubar o diagnostico inteiro. Sempre logado.
    console.error('[incidentKnowledgeBase] falha ao listar docs/incidentes', err && err.message ? err.message : err);
    return [];
  }
  if (!listRes.ok) return [];

  let entries;
  try {
    entries = await listRes.json();
  } catch (err) {
    console.error('[incidentKnowledgeBase] resposta da listagem nao e JSON valido', err && err.message ? err.message : err);
    return [];
  }
  if (!Array.isArray(entries)) return [];

  const mdFiles = entries.filter(e => e.type === 'file' && e.name.endsWith('.md'));

  const docs = await Promise.all(
    mdFiles.map(async (f) => {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/docs/incidentes/${encodeURIComponent(f.name)}`;
      try {
        const res = await fetch(rawUrl);
        return { name: f.name, content: res.ok ? await res.text() : '' };
      } catch (err) {
        // Mesma degradacao: um arquivo que falhou nao deve derrubar os outros (Promise.all
        // rejeitaria tudo se deixassemos propagar).
        console.error(`[incidentKnowledgeBase] falha ao buscar ${f.name}`, err && err.message ? err.message : err);
        return { name: f.name, content: '' };
      }
    })
  );
  return docs.filter(d => d.content);
}

module.exports = { fetchIncidentDocs };
