'use strict';

// Escalonamento de recuperacao de UMA VM doente, em 3 niveis -- do menos pro mais
// invasivo, parando no primeiro nivel que funcionar:
//   1. Run Command (roda safe-restart.sh dentro da VM, via Guest Agent) -- restart
//      "soft" do PM2, sem derrubar a VM inteira.
//   2. Se o Run Command em si falhar (nao executou -- ex: Guest Agent nao responde,
//      VM sem rede -- NAO "executou e o app continuou ruim", essa decisao e de quem
//      chama este modulo, repetindo o healthCheck depois), escala pra reiniciar a VM
//      inteira (beginRestart).
//   3. Se a VM estiver parada (deallocated/stopped, nao existe estado "running" pra
//      reiniciar), escala pra start em vez de restart.
//
// computeClient (`@azure/arm-compute`'s ComputeManagementClient) e sempre injetado
// pelo caller -- este modulo nunca instancia um client (nem credenciais Azure) por
// conta propria, pra ficar testavel com um fake simples (ver test/recovery.test.js).
const RUN_COMMAND_SCRIPT = 'bash /opt/dt-manager/infra/safe-restart.sh';

const STOPPED_POWER_STATES = new Set(['PowerState/deallocated', 'PowerState/stopped']);

async function tryRunCommand(computeClient, resourceGroup, vmName) {
  try {
    await computeClient.virtualMachines.beginRunCommandAndWait(resourceGroup, vmName, {
      commandId: 'RunShellScript',
      script: [RUN_COMMAND_SCRIPT],
    });
    return true;
  } catch (err) {
    // Run Command nao executou (ex: Guest Agent nao responde) -- escala pro nivel
    // de VM. O caller so decide com base no healthCheck repetido depois, nao com o
    // motivo exato da falha do Run Command -- mas o erro e sempre logado (nunca
    // engolido silenciosamente).
    console.error('[recovery] Run Command falhou', err && err.message ? err.message : err);
    return false;
  }
}

async function getPowerState(computeClient, resourceGroup, vmName) {
  const vm = await computeClient.virtualMachines.get(resourceGroup, vmName, {
    expand: 'instanceView',
  });
  const statuses = (vm.instanceView && vm.instanceView.statuses) || [];
  const status = statuses.find(s => s.code && s.code.startsWith('PowerState/'));
  return status ? status.code : null;
}

async function recoverVm(computeClient, resourceGroup, vmName) {
  const ranCommand = await tryRunCommand(computeClient, resourceGroup, vmName);
  if (ranCommand) {
    return { action: 'runCommand', vmName };
  }

  const powerState = await getPowerState(computeClient, resourceGroup, vmName);

  if (STOPPED_POWER_STATES.has(powerState)) {
    await computeClient.virtualMachines.beginStartAndWait(resourceGroup, vmName);
    return { action: 'start', vmName };
  }

  await computeClient.virtualMachines.beginRestartAndWait(resourceGroup, vmName);
  return { action: 'restart', vmName };
}

module.exports = { recoverVm, RUN_COMMAND_SCRIPT };
