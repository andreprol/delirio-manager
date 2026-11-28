'use strict';

// ATENCAO: 'pm2 logs' (streaming) dentro de Run Command ja travou a VM por 60+ min em
// produção mesmo com '--nostream' (04/07/2026, ver memoria feedback_pm2_logs_no_stream.md
// -- o --nostream nao terminou o processo como esperado nessa versao do PM2). Por isso
// aqui le-se os arquivos de log do PM2 direto via 'tail' (paths de server/ecosystem.config.js:
// error_file/out_file), nunca 'pm2 logs'. 'pm2 describe' tambem e envolvido em 'timeout 30'
// por higiene (lição documentada em feedback_azure_vm_runcommand.md: "sempre timeout 30
// envolvendo qualquer chamada PM2").
const DIAG_SCRIPT = [
  'echo ===PM2===; timeout 30 pm2 describe dt-manager 2>&1 | head -40',
  'echo ===LOGS_OUT===; tail -n 40 /opt/dt-manager/logs/out.log 2>&1',
  'echo ===LOGS_ERROR===; tail -n 40 /opt/dt-manager/logs/error.log 2>&1',
  'echo ===PS===; ps aux --sort=-%mem | head -10',
  'echo ===DISK===; df -h /',
  'echo ===IPSEC===; systemctl is-active strongswan-starter ipsec 2>&1',
].join('; ');

async function gatherDiagnostics(computeClient, resourceGroup, vmName) {
  try {
    const result = await computeClient.virtualMachines.beginRunCommandAndWait(
      resourceGroup,
      vmName,
      { commandId: 'RunShellScript', script: [DIAG_SCRIPT] }
    );
    return result.value?.[0]?.message || '(sem saida)';
  } catch (err) {
    // Run Command pode falhar (Guest Agent nao responde, VM sem rede) -- isso nao deve
    // impedir o diagnostico de IA de rodar, so chega sem o contexto da VM. Sempre
    // logado, nunca engolido silenciosamente.
    const errMessage = err && err.message ? err.message : err;
    console.error('[diagnosticGather] nao foi possivel coletar diagnostico', errMessage);
    return `(nao foi possivel coletar diagnostico: ${errMessage})`;
  }
}

module.exports = { gatherDiagnostics, DIAG_SCRIPT };
