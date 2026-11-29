'use strict';

const { diagnose, buildPrompt, DEFAULT_TIMEOUT_MS, parseTimeoutEnv, THINKING_CONFIG } = require('../src/aiDiagnosis');

function makeFakeAnthropic(responseContent) {
  return {
    messages: {
      create: jest.fn().mockResolvedValue({ content: responseContent }),
    },
  };
}

describe('diagnose', () => {
  test('monta o prompt com diagnostico + base de conhecimento e retorna texto da IA', async () => {
    const fakeAnthropic = makeFakeAnthropic([
      { type: 'text', text: 'Causa provavel: X. Fix proposto: Y.' },
    ]);
    const result = await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'EADDRINUSE na porta 3847',
      incidentDocs: [{ name: 'eaddrinuse-processo-fantasma.md', content: 'Padrao conhecido...' }],
    });
    expect(result).toBe('Causa provavel: X. Fix proposto: Y.');
    const callArgs = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(callArgs.messages[0].content).toContain('EADDRINUSE na porta 3847');
    expect(callArgs.messages[0].content).toContain('Padrao conhecido...');
    expect(callArgs.messages[0].content).toContain('vm-dt-manager');
  });

  test('chama a API com model e max_tokens definidos e role user', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'algo',
      incidentDocs: [],
    });
    const callArgs = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(typeof callArgs.model).toBe('string');
    expect(callArgs.model.length).toBeGreaterThan(0);
    expect(callArgs.max_tokens).toBeGreaterThan(0);
    expect(callArgs.messages).toHaveLength(1);
    expect(callArgs.messages[0].role).toBe('user');
  });

  test('sem incidentDocs, o prompt avisa que nada foi documentado ainda', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'algo',
      incidentDocs: [],
    });
    const callArgs = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(callArgs.messages[0].content).toContain('(nenhum documentado ainda)');
  });

  test('ignora blocos non-text (ex: thinking) e usa o primeiro bloco de texto', async () => {
    const fakeAnthropic = makeFakeAnthropic([
      { type: 'thinking', thinking: 'raciocinio interno irrelevante pro resultado' },
      { type: 'text', text: 'Causa provavel: Z.' },
    ]);
    const result = await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'algo',
      incidentDocs: [],
    });
    expect(result).toBe('Causa provavel: Z.');
  });

  test('sem nenhum bloco de texto na resposta, retorna fallback em vez de throw/undefined', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'thinking', thinking: 'so isso' }]);
    const result = await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'algo',
      incidentDocs: [],
    });
    expect(result).toBe('(sem resposta da IA)');
  });

  // code-reviewer: sem log nesse fallback, a mesma falta de visibilidade que exigiu 2
  // incidentes reais + probe manual na API pra achar a causa raiz se repete em silencio
  // na proxima vez que a API responder sem bloco de texto por outro motivo.
  test('loga stop_reason e tipos de bloco quando cai no fallback (sem bloco de texto)', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fakeAnthropic = {
      messages: {
        create: jest.fn().mockResolvedValue({
          stop_reason: 'max_tokens',
          content: [{ type: 'thinking', thinking: 'so isso' }],
        }),
      },
    };
    await diagnose(fakeAnthropic, { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('max_tokens'));
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('thinking'));
    consoleErrorSpy.mockRestore();
  });

  test('propaga o erro se a chamada a API falhar (nao engole silenciosamente)', async () => {
    const fakeAnthropic = {
      messages: {
        create: jest.fn().mockRejectedValue(new Error('rate limited')),
      },
    };
    await expect(
      diagnose(fakeAnthropic, { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] })
    ).rejects.toThrow('rate limited');
  });

  // Bug real de 29/11/2026: a chamada anthropicClient.messages.create nao tinha timeout
  // proprio -- se travasse (hipotese mais provavel pra um incidente real que nunca mandou
  // e-mail), a invocacao inteira do watchdog ficava pendurada pra sempre, nenhum timeout
  // na cadeia (recoverAndDiagnose/processVm/watchdogTimer) teria resgatado isso. O SDK
  // (@anthropic-ai/sdk) aceita `timeout` como RequestOptions (2o argumento de .create),
  // nao como campo do body -- por isso o teste confere o 2o argumento, nao o 1o.
  test('passa timeout pro SDK via RequestOptions (2o argumento de .create), nao pendura a invocacao pra sempre', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(fakeAnthropic, { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] });
    const requestOptions = fakeAnthropic.messages.create.mock.calls[0][1];
    expect(requestOptions.timeout).toBe(DEFAULT_TIMEOUT_MS);
  });

  test('timeoutMs customizado (4o parametro) e passado ao SDK em vez do default', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(
      fakeAnthropic,
      { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] },
      5000
    );
    const requestOptions = fakeAnthropic.messages.create.mock.calls[0][1];
    expect(requestOptions.timeout).toBe(5000);
  });

  test('DEFAULT_TIMEOUT_MS tem teto curto -- chamada de 1024 max_tokens nunca deveria levar minutos', () => {
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(DEFAULT_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
  });

  // code-reviewer (29/11/2026): o SDK retenta por padrao (maxRetries=2) ANTES de checar
  // se o erro foi timeout (node_modules/@anthropic-ai/sdk/core.js:301-308) -- sem desligar
  // isso aqui, o pior caso real vira ~3x timeoutMs + backoff entre tentativas, nao
  // timeoutMs como o nome/comentario da constante sugere. Essa chamada e best-effort com
  // orcamento de tempo fixo: retry so reintroduz o mesmo risco de atrasar o e-mail que
  // este fix existe pra eliminar.
  test('desliga retry do SDK (maxRetries:0) -- timeout nao pode voltar a ser ~3x maior por retry automatico', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(fakeAnthropic, { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] });
    const requestOptions = fakeAnthropic.messages.create.mock.calls[0][1];
    expect(requestOptions.maxRetries).toBe(0);
  });

  // Causa raiz real do "(sem resposta da IA)" em producao (nao era timeout): o modelo
  // pensa por padrao e o thinking consome o mesmo orcamento de max_tokens que o texto.
  // Ver THINKING_CONFIG em src/aiDiagnosis.js e historico completo no commit.
  test('desliga thinking (between_tools) -- thinking nao pode mais consumir o max_tokens inteiro e deixar sem bloco de texto', async () => {
    const fakeAnthropic = makeFakeAnthropic([{ type: 'text', text: 'ok' }]);
    await diagnose(fakeAnthropic, { vmName: 'vm-dt-manager', diagnosticText: 'algo', incidentDocs: [] });
    const callArgs = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(callArgs.thinking).toEqual(THINKING_CONFIG);
  });
});

describe('parseTimeoutEnv', () => {
  // code-reviewer (29/11/2026): Number(envVarTypo) = NaN e Number("0") = 0 passavam direto
  // pro SDK sem validacao -- NaN faz toda chamada lancar AnthropicError
  // (validatePositiveInteger rejeita NaN), "0" aborta antes de qualquer resposta chegar --
  // nos dois casos o diagnostico de IA fica desligado pra sempre, de forma silenciosa
  // (engolido pelo try/catch de recoverAndDiagnose), ate alguem notar que o e-mail nunca
  // mais traz diagnostico.
  test('valor numerico valido (string ou number) e usado como esta', () => {
    expect(parseTimeoutEnv('30000', 60_000)).toBe(30000);
    expect(parseTimeoutEnv(30000, 60_000)).toBe(30000);
  });

  test('undefined (env var nao setada) usa o fallback', () => {
    expect(parseTimeoutEnv(undefined, 60_000)).toBe(60_000);
  });

  test('string nao numerica (typo na env var) usa o fallback, nao propaga NaN', () => {
    expect(parseTimeoutEnv('sessenta-mil', 60_000)).toBe(60_000);
  });

  test('"0" ou negativo usa o fallback, nao desliga a chamada silenciosamente', () => {
    expect(parseTimeoutEnv('0', 60_000)).toBe(60_000);
    expect(parseTimeoutEnv('-5000', 60_000)).toBe(60_000);
  });
});

describe('buildPrompt', () => {
  test('junta multiplos docs da base de conhecimento, cada um com seu nome como titulo', () => {
    const prompt = buildPrompt({
      vmName: 'vm-dt-manager',
      diagnosticText: 'diag',
      incidentDocs: [
        { name: 'a.md', content: 'conteudo A' },
        { name: 'b.md', content: 'conteudo B' },
      ],
    });
    expect(prompt).toContain('### a.md');
    expect(prompt).toContain('conteudo A');
    expect(prompt).toContain('### b.md');
    expect(prompt).toContain('conteudo B');
  });
});
