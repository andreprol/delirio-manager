'use strict';

const { runCheck } = require('../src/functions/watchdogTimer');

describe('runCheck (orquestracao)', () => {
  function makeDeps(overrides = {}) {
    return {
      checkHealth: jest.fn().mockResolvedValue({ reachable: true, ok: true, db: true, leader: false, status: 200 }),
      recordResult: jest.fn().mockResolvedValue(0),
      getConsecutiveFailures: jest.fn().mockResolvedValue(0),
      recoverVm: jest.fn().mockResolvedValue({ action: 'runCommand' }),
      gatherDiagnostics: jest.fn().mockResolvedValue('diag'),
      fetchIncidentDocs: jest.fn().mockResolvedValue([]),
      tryReserveCall: jest.fn().mockResolvedValue(true),
      diagnose: jest.fn().mockResolvedValue('diagnostico'),
      sendIncidentEmail: jest.fn().mockResolvedValue({ sent: true }),
      autoRecover: true,
      threshold: 3,
      aiCap: 20,
      vms: [{ name: 'vm-dt-manager', healthUrl: 'http://10.0.0.4:3847/api/healthz' }],
      ...overrides,
    };
  }

  test('alvo saudavel nao dispara nada alem de zerar o contador', async () => {
    const deps = makeDeps();
    await runCheck(deps);
    expect(deps.recordResult).toHaveBeenCalledWith(expect.anything(), 'vm-dt-manager', 'ok');
    expect(deps.recoverVm).not.toHaveBeenCalled();
    expect(deps.sendIncidentEmail).not.toHaveBeenCalled();
  });

  test('app vivo mas banco com problema (degradado) nunca dispara recuperacao', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: true, ok: false, db: false, leader: false, status: 503 }),
    });
    await runCheck(deps);
    expect(deps.recoverVm).not.toHaveBeenCalled();
  });

  test('1a e 2a falha (reachable:false) so incrementam, nao disparam recuperacao ainda', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      getConsecutiveFailures: jest.fn().mockResolvedValue(2),
    });
    await runCheck(deps);
    expect(deps.recoverVm).not.toHaveBeenCalled();
  });

  test('3a falha consecutiva dispara recuperacao + diagnostico + email', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult: jest.fn().mockResolvedValue(3),
    });
    await runCheck(deps);
    expect(deps.recoverVm).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'vm-dt-manager');
    expect(deps.diagnose).toHaveBeenCalled();
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ vmName: 'vm-dt-manager', diagnosis: 'diagnostico' })
    );
  });

  test('autoRecover=false ainda detecta e manda email, mas nao chama recoverVm', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult: jest.fn().mockResolvedValue(3),
      autoRecover: false,
    });
    await runCheck(deps);
    expect(deps.recoverVm).not.toHaveBeenCalled();
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'nenhuma (modo observacao)' })
    );
  });

  test('teto de IA estourado (tryReserveCall retorna false) manda email sem diagnostico', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult: jest.fn().mockResolvedValue(3),
      tryReserveCall: jest.fn().mockResolvedValue(false),
    });
    await runCheck(deps);
    expect(deps.diagnose).not.toHaveBeenCalled();
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(expect.objectContaining({ diagnosis: null }));
  });

  test('falha na recuperacao/diagnostico depois do incidente confirmado nao impede o email', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult: jest.fn().mockResolvedValue(3),
      recoverVm: jest.fn().mockRejectedValue(new Error('falha real na API do Azure')),
    });
    await runCheck(deps);
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        vmName: 'vm-dt-manager',
        action: 'desconhecido (erro durante recuperacao/diagnostico)',
        diagnosis: null,
      })
    );
  });

  test('excecao nao tratada numa VM (antes do incidente confirmado) nao impede o processamento da proxima VM no mesmo ciclo', async () => {
    const vmA = { name: 'vm-a', healthUrl: 'http://10.0.0.4:3847/api/healthz' };
    const vmB = { name: 'vm-b', healthUrl: 'http://10.0.0.5:3847/api/healthz' };
    const recordResult = jest.fn()
      .mockRejectedValueOnce(new Error('erro real no Azure Table Storage'))
      .mockResolvedValueOnce(3);
    const deps = makeDeps({
      vms: [vmA, vmB],
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult,
    });
    await runCheck(deps);
    expect(deps.recordResult).toHaveBeenCalledTimes(2);
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ vmName: 'vm-b' })
    );
  });
});
