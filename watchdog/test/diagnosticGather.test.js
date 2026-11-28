'use strict';

const { gatherDiagnostics, DIAG_SCRIPT } = require('../src/diagnosticGather');

function makeFakeComputeClient({ runCommandThrows, message } = {}) {
  const calls = [];
  return {
    calls,
    virtualMachines: {
      async beginRunCommandAndWait(rg, vmName, params) {
        calls.push({ rg, vmName, script: params.script[0] });
        if (runCommandThrows) throw new Error(runCommandThrows);
        return { value: [{ message: message !== undefined ? message : 'saida do diagnostico' }] };
      },
    },
  };
}

describe('gatherDiagnostics', () => {
  test('roda o DIAG_SCRIPT via Run Command e retorna a mensagem de saida', async () => {
    const client = makeFakeComputeClient();
    const result = await gatherDiagnostics(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result).toBe('saida do diagnostico');
    expect(client.calls).toEqual([
      { rg: 'rg-dt-manager', vmName: 'vm-dt-manager', script: DIAG_SCRIPT },
    ]);
  });

  test('DIAG_SCRIPT cobre PM2, logs, processos, disco e IPsec', () => {
    expect(DIAG_SCRIPT).toContain('pm2 describe dt-manager');
    expect(DIAG_SCRIPT).toContain('ps aux');
    expect(DIAG_SCRIPT).toContain('df -h /');
    expect(DIAG_SCRIPT).toContain('ipsec');
  });

  // feedback_pm2_logs_no_stream.md: 'pm2 logs' (mesmo com --nostream) ja travou a VM por
  // 60+ min em producao (04/07/2026) -- nunca deve aparecer aqui de novo. Lê-se o arquivo
  // de log direto (paths reais de server/ecosystem.config.js: error_file/out_file).
  test('nunca usa "pm2 logs" (streaming) -- le os arquivos de log do PM2 direto via tail', () => {
    expect(DIAG_SCRIPT).not.toContain('pm2 logs');
    expect(DIAG_SCRIPT).toContain('tail -n 40 /opt/dt-manager/logs/out.log');
    expect(DIAG_SCRIPT).toContain('tail -n 40 /opt/dt-manager/logs/error.log');
  });

  // feedback_azure_vm_runcommand.md: "sempre timeout 30 envolvendo qualquer chamada PM2".
  test('envolve a chamada ao pm2 describe com timeout, por higiene de Run Command', () => {
    expect(DIAG_SCRIPT).toContain('timeout 30 pm2 describe dt-manager');
  });

  test('retorna placeholder se o Run Command responder sem nenhum value', async () => {
    const client = {
      virtualMachines: {
        async beginRunCommandAndWait() {
          return { value: [] };
        },
      },
    };
    const result = await gatherDiagnostics(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result).toBe('(sem saida)');
  });

  test('nao lanca e retorna texto explicativo se o Run Command falhar (Guest Agent fora do ar)', async () => {
    const client = makeFakeComputeClient({ runCommandThrows: 'guest agent nao responde' });
    const result = await gatherDiagnostics(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result).toContain('nao foi possivel coletar diagnostico');
    expect(result).toContain('guest agent nao responde');
  });

  test('nao lanca TypeError se a rejeicao nao for uma instancia de Error (sem .message)', async () => {
    const client = {
      virtualMachines: {
        async beginRunCommandAndWait() {
          throw 'falha crua sem .message';
        },
      },
    };
    const result = await gatherDiagnostics(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result).toBe('(nao foi possivel coletar diagnostico: falha crua sem .message)');
  });
});
