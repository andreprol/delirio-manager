'use strict';

const { spawnSync } = require('child_process');
const { gatherDiagnostics, DIAG_SCRIPT, DEFAULT_TIMEOUT_MS, PM2_LOG_LOOKUP_JS } = require('../src/diagnosticGather');

function runPm2LogLookup(input) {
  const result = spawnSync(process.execPath, ['-e', PM2_LOG_LOOKUP_JS], { input, encoding: 'utf8' });
  const lines = result.stdout.split('\n');
  return { outLog: lines[0], errLog: lines[1], stderr: result.stderr };
}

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

  // Regressão do bug real de 29/11/2026: o default original (60s) estourava quase sempre
  // em `vm-dt-manager` (Run Command leva 3-8min nessa VM), fazendo o diagnostico de IA
  // nunca receber dados reais. Trava esse valor pra um typo/reversao futura quebrar aqui
  // em vez de silenciosamente repetir o incidente.
  test('DEFAULT_TIMEOUT_MS tem margem sobre o pior caso observado (8min) nesta VM', () => {
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(480_000);
  });

  // feedback_pm2_logs_no_stream.md: 'pm2 logs' (mesmo com --nostream) ja travou a VM por
  // 60+ min em producao (04/07/2026) -- nunca deve aparecer aqui de novo.
  test('nunca usa "pm2 logs" (streaming) -- le os arquivos de log do PM2 direto via tail', () => {
    expect(DIAG_SCRIPT).not.toContain('pm2 logs');
    expect(DIAG_SCRIPT).toContain('tail -n 40 "$OUT_LOG"');
    expect(DIAG_SCRIPT).toContain('tail -n 40 "$ERR_LOG"');
  });

  // Regressao do bug real achado pela IA no 4o teste (29/11/2026): paths fixos
  // (/opt/dt-manager/logs/out.log|error.log) nunca bateram com o arquivo real do PM2
  // (sufixo do pm_id, ex: out-15.log) -- 4 coletas de diagnostico nunca leram log de
  // aplicacao de verdade. Trava a leitura dinamica via pm2 jlist pra nao regredir.
  test('le o path real do log via pm2 jlist (pm_out_log_path/pm_err_log_path) em vez de path fixo', () => {
    expect(DIAG_SCRIPT).toContain('pm2 jlist');
    expect(DIAG_SCRIPT).toContain('pm_out_log_path');
    expect(DIAG_SCRIPT).toContain('pm_err_log_path');
    expect(DIAG_SCRIPT).not.toContain('/opt/dt-manager/logs/out.log');
    expect(DIAG_SCRIPT).not.toContain('/opt/dt-manager/logs/error.log');
  });

  // code-reviewer (29/11/2026): .find() ingenuo pegaria o PRIMEIRO 'dt-manager' do pm2
  // jlist -- CLAUDE.md raiz documenta ghosts de 'pm2 restart' duplicando esse processo em
  // producao. PM2_LOG_LOOKUP_JS roda via spawnSync (node -e de verdade, sem shell) contra
  // fixtures de pm2 jlist pra travar que a extracao funciona, inclusive com ghost.
  describe('PM2_LOG_LOOKUP_JS (extracao do path de log, executada de verdade)', () => {
    test('um unico processo online -- retorna os paths dele', () => {
      const { outLog, errLog, stderr } = runPm2LogLookup(
        JSON.stringify([
          {
            name: 'dt-manager',
            pm_id: 15,
            pm2_env: {
              status: 'online',
              pm_out_log_path: '/opt/dt-manager/logs/out-15.log',
              pm_err_log_path: '/opt/dt-manager/logs/error-15.log',
            },
          },
        ])
      );
      expect(outLog).toBe('/opt/dt-manager/logs/out-15.log');
      expect(errLog).toBe('/opt/dt-manager/logs/error-15.log');
      expect(stderr).toBe('');
    });

    test('ghost parado com pm_id MAIOR que o processo online -- escolhe o online, nao o maior pm_id', () => {
      const { outLog, errLog, stderr } = runPm2LogLookup(
        JSON.stringify([
          {
            name: 'dt-manager',
            pm_id: 20,
            pm2_env: {
              status: 'stopped',
              pm_out_log_path: '/opt/dt-manager/logs/out-20.log',
              pm_err_log_path: '/opt/dt-manager/logs/error-20.log',
            },
          },
          {
            name: 'dt-manager',
            pm_id: 15,
            pm2_env: {
              status: 'online',
              pm_out_log_path: '/opt/dt-manager/logs/out-15.log',
              pm_err_log_path: '/opt/dt-manager/logs/error-15.log',
            },
          },
        ])
      );
      expect(outLog).toBe('/opt/dt-manager/logs/out-15.log');
      expect(errLog).toBe('/opt/dt-manager/logs/error-15.log');
      expect(stderr).toContain('2 processos dt-manager');
    });

    test('nenhum processo online -- cai pro de maior pm_id entre os parados, sem lancar', () => {
      const { outLog, errLog } = runPm2LogLookup(
        JSON.stringify([
          {
            name: 'dt-manager',
            pm_id: 5,
            pm2_env: {
              status: 'stopped',
              pm_out_log_path: '/opt/dt-manager/logs/out-5.log',
              pm_err_log_path: '/opt/dt-manager/logs/error-5.log',
            },
          },
          {
            name: 'dt-manager',
            pm_id: 9,
            pm2_env: {
              status: 'stopped',
              pm_out_log_path: '/opt/dt-manager/logs/out-9.log',
              pm_err_log_path: '/opt/dt-manager/logs/error-9.log',
            },
          },
        ])
      );
      expect(outLog).toBe('/opt/dt-manager/logs/out-9.log');
      expect(errLog).toBe('/opt/dt-manager/logs/error-9.log');
    });

    test('nenhum processo "dt-manager" no jlist -- retorna as duas linhas vazias, sem lancar', () => {
      const { outLog, errLog } = runPm2LogLookup(
        JSON.stringify([{ name: 'portal-mm-solutions', pm_id: 0, pm2_env: { status: 'online' } }])
      );
      expect(outLog).toBe('');
      expect(errLog).toBe('');
    });

    test('entrada que nao e JSON valido (pm2 jlist falhou/vazio) -- nao lanca, retorna vazio', () => {
      const { outLog, errLog } = runPm2LogLookup('nao e json');
      expect(outLog).toBe('');
      expect(errLog).toBe('');
    });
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

  // Coleta de diagnostico e best-effort e roda DEPOIS do recoverVm e ANTES do
  // diagnose/sendIncidentEmail, tudo dentro de UMA invocacao so da Azure Function. Function
  // App roda em App Service S1 Linux (nao Consumption), sem o teto de timeout do plano
  // Consumption -- mas ainda assim, se o Run Command travar (exatamente o cenario "VM nao
  // responde no nivel do Guest Agent" que o catch block acima trata), sem um timeout
  // proprio aqui gatherDiagnostics esperaria pra sempre por um diagnostico que pode nunca
  // vir, atrasando o e-mail de incidente indefinidamente -- o pior caso (VM de verdade
  // travada) seria justo o que menos manda alerta. Por isso gatherDiagnostics precisa de
  // timeout proprio, nao pode depender do timeout (ou falta dele) da function inteira.
  test('nao trava para sempre se o Run Command nunca resolver -- timeout proprio aborta e retorna placeholder', async () => {
    let abortSignalSeen;
    const client = {
      virtualMachines: {
        beginRunCommandAndWait(rg, vmName, params, options) {
          abortSignalSeen = options && options.abortSignal;
          // Nunca resolve nem rejeita por conta propria -- simula Guest Agent travado.
          return new Promise(() => {});
        },
      },
    };

    const start = Date.now();
    // Timeout curto (50ms) injetado via 4o parametro -- em produçao o default (60s) vale,
    // mas o teste nao pode depender de esperar 60s reais.
    const result = await gatherDiagnostics(client, 'rg-dt-manager', 'vm-dt-manager', 50);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(5000);
    expect(result).toContain('nao foi possivel coletar diagnostico');
    expect(abortSignalSeen).toBeDefined();
    expect(abortSignalSeen.aborted).toBe(true);
  }, 10000);
});
