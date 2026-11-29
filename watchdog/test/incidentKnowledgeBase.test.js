'use strict';

const { fetchIncidentDocs } = require('../src/incidentKnowledgeBase');

describe('fetchIncidentDocs', () => {
  afterEach(() => jest.restoreAllMocks());

  test('lista docs/incidentes e busca o conteudo raw de cada .md', async () => {
    global.fetch = jest
      .fn()
      // 1a chamada: listagem via api.github.com
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { type: 'file', name: 'a.md' },
          { type: 'file', name: 'b.md' },
          { type: 'dir', name: 'subpasta' },
          { type: 'file', name: 'README.txt' },
        ],
      })
      // 2a e 3a chamadas: raw.githubusercontent.com de cada .md (ordem de Promise.all
      // segue a ordem do array, mesmo sendo concorrente)
      .mockResolvedValueOnce({ ok: true, text: async () => 'conteudo A' })
      .mockResolvedValueOnce({ ok: true, text: async () => 'conteudo B' });

    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');

    expect(docs).toEqual([
      { name: 'a.md', content: 'conteudo A' },
      { name: 'b.md', content: 'conteudo B' },
    ]);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(global.fetch.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/andreprol/delirio-manager/contents/docs/incidentes?ref=master'
    );
    expect(global.fetch.mock.calls[1][0]).toBe(
      'https://raw.githubusercontent.com/andreprol/delirio-manager/master/docs/incidentes/a.md'
    );
  });

  test('retorna [] se a listagem responder com status de erro (ex: 404, repo/branch nao existe)', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });
    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('retorna [] se o fetch da listagem rejeitar (erro de rede/DNS)', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([]);
  });

  test('descarta arquivo individual cujo raw fetch falhar, sem derrubar os outros', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { type: 'file', name: 'ok.md' },
          { type: 'file', name: 'quebrado.md' },
        ],
      })
      .mockResolvedValueOnce({ ok: true, text: async () => 'conteudo ok' })
      .mockRejectedValueOnce(new Error('timeout'));

    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([{ name: 'ok.md', content: 'conteudo ok' }]);
  });

  test('descarta arquivo cujo raw fetch responde ok:false (ex: 404 no raw apesar de listado)', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ type: 'file', name: 'sumiu.md' }],
      })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([]);
  });

  test('retorna [] se a API do GitHub responder um objeto unico em vez de array (ex: path e um arquivo, nao uma pasta)', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ type: 'file', name: 'docs/incidentes' }),
    });
    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([]);
  });

  test('retorna [] se o corpo da listagem nao for JSON valido', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    });
    const docs = await fetchIncidentDocs('andreprol/delirio-manager', 'master');
    expect(docs).toEqual([]);
  });

  test('escapa o nome do arquivo na URL raw (espacos/caracteres especiais nao quebram a URL)', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ type: 'file', name: 'incidente com espaco.md' }],
      })
      .mockResolvedValueOnce({ ok: true, text: async () => 'conteudo' });

    await fetchIncidentDocs('andreprol/delirio-manager', 'master');

    expect(global.fetch.mock.calls[1][0]).toBe(
      'https://raw.githubusercontent.com/andreprol/delirio-manager/master/docs/incidentes/incidente%20com%20espaco.md'
    );
  });
});
