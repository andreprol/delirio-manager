'use strict';

const { sendIncidentEmail } = require('../src/emailAlert');

const TEST_RECIPIENT = 'ops-test@example.com'; // endereço de teste, nunca o real

describe('sendIncidentEmail', () => {
  afterEach(() => jest.restoreAllMocks());

  test('envia via Resend com assunto e corpo corretos', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    await sendIncidentEmail({
      apiKey: 'fake-key',
      to: TEST_RECIPIENT,
      vmName: 'vm-dt-manager',
      action: 'runCommand',
      diagnosis: 'Causa provavel: X.',
    });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer fake-key' }),
      })
    );
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.to).toEqual([TEST_RECIPIENT]);
    expect(body.subject).toContain('vm-dt-manager');
    expect(body.html).toContain('Causa provavel: X.');
  });

  test('corpo diz texto generico quando sem diagnostico de IA (teto diario estourado)', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    await sendIncidentEmail({
      apiKey: 'fake-key',
      to: TEST_RECIPIENT,
      vmName: 'vm-dt-manager',
      action: 'restart',
      diagnosis: null,
    });
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.html).toContain('diagnóstico de IA pausado por hoje');
  });
});
