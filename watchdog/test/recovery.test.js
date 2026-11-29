'use strict';

const { recoverVm } = require('../src/recovery');

function makeFakeComputeClient({ runCommandThrows, vmState = 'running' } = {}) {
  const calls = [];
  return {
    calls,
    virtualMachines: {
      async beginRunCommandAndWait(rg, vmName, params) {
        calls.push({ action: 'runCommand', vmName, script: params.script[0] });
        if (runCommandThrows) throw new Error('run command failed: ' + runCommandThrows);
        return { value: [{ message: 'ok' }] };
      },
      async get(rg, vmName, _opts) {
        calls.push({ action: 'get', vmName });
        return { instanceView: { statuses: [{ code: `PowerState/${vmState}` }] } };
      },
      async beginRestartAndWait(rg, vmName) {
        calls.push({ action: 'restart', vmName });
      },
      async beginStartAndWait(rg, vmName) {
        calls.push({ action: 'start', vmName });
      },
    },
  };
}

describe('recoverVm', () => {
  test('tenta Run Command primeiro e para ali se funcionar', async () => {
    const client = makeFakeComputeClient();
    const result = await recoverVm(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result.action).toBe('runCommand');
    expect(client.calls.map(c => c.action)).toEqual(['runCommand']);
  });

  test('escala pra restart da VM se Run Command falhar e a VM estiver rodando', async () => {
    const client = makeFakeComputeClient({ runCommandThrows: 'timeout' });
    const result = await recoverVm(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result.action).toBe('restart');
    expect(client.calls.map(c => c.action)).toEqual(['runCommand', 'get', 'restart']);
  });

  test('escala pra start se a VM estiver deallocated', async () => {
    const client = makeFakeComputeClient({ runCommandThrows: 'unreachable', vmState: 'deallocated' });
    const result = await recoverVm(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(result.action).toBe('start');
    expect(client.calls.map(c => c.action)).toEqual(['runCommand', 'get', 'start']);
  });

  test('roda o script correto (safe-restart.sh)', async () => {
    const client = makeFakeComputeClient();
    await recoverVm(client, 'rg-dt-manager', 'vm-dt-manager');
    expect(client.calls[0].script).toContain('safe-restart.sh');
  });
});
