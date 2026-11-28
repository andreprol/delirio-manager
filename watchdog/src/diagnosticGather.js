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

// Coleta de diagnostico e read-only/best-effort e roda (desenho da Task 7) dentro da
// MESMA invocacao da Azure Function que ja fez recoverVm e ainda vai fazer
// diagnose/sendIncidentEmail (Consumption plan, timeout default ~5min, hard cap 10min).
// Por isso tem timeout PROPRIO, bem mais curto que o da function inteira: se o Run
// Command travar (Guest Agent nao responde -- exatamente o cenario que o catch abaixo
// trata), falhar rapido aqui e deixar o resto do pipeline (sobretudo o e-mail de
// incidente) rodar e MELHOR do que arriscar a function inteira ser matada pela
// plataforma antes do e-mail sair. Diferente de recovery.js (acao mutante, onde abortar
// client-side nao libera o lock da VM no nivel do Azure -- esperar sem guarda e
// intencional la): aqui so estamos lendo, entao abortar e seguro.
const DEFAULT_TIMEOUT_MS = 60_000;

async function gatherDiagnostics(computeClient, resourceGroup, vmName, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const abortSignal = AbortSignal.timeout(timeoutMs);
  try {
    const runCommandPromise = computeClient.virtualMachines.beginRunCommandAndWait(
      resourceGroup,
      vmName,
      { commandId: 'RunShellScript', script: [DIAG_SCRIPT] },
      { abortSignal }
    );
    // Se o timeout vencer, a corrida abaixo segue com o erro do abort -- mas a promise
    // original do SDK continua rodando em segundo plano e pode rejeitar mais tarde
    // (ex: o fetch interno detecta o abort e lanca). Sem este .catch(), isso viraria uma
    // unhandled rejection depois que esta funcao ja retornou.
    runCommandPromise.catch(() => {});

    const abortPromise = new Promise((_resolve, reject) => {
      const onAbort = () => reject(new Error(`Run Command nao respondeu em ${timeoutMs}ms (timeout do diagnostico)`));
      // Caso extremo (timeoutMs minusculo): o signal ja pode ter abortado antes deste
      // listener ser registrado -- 'abort' nao dispara de novo pra quem chega depois.
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });

    const result = await Promise.race([runCommandPromise, abortPromise]);
    return result.value?.[0]?.message || '(sem saida)';
  } catch (err) {
    // Run Command pode falhar (Guest Agent nao responde, VM sem rede) ou dar timeout --
    // isso nao deve impedir o diagnostico de IA de rodar, so chega sem o contexto da VM.
    // Sempre logado, nunca engolido silenciosamente.
    const errMessage = err && err.message ? err.message : err;
    console.error('[diagnosticGather] nao foi possivel coletar diagnostico', errMessage);
    return `(nao foi possivel coletar diagnostico: ${errMessage})`;
  }
}

module.exports = { gatherDiagnostics, DIAG_SCRIPT, DEFAULT_TIMEOUT_MS };
