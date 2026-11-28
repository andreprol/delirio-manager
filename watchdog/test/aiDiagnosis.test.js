'use strict';

const { diagnose, buildPrompt } = require('../src/aiDiagnosis');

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
