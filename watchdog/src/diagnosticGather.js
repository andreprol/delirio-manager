'use strict';

// ATENCAO: 'pm2 logs' (streaming) dentro de Run Command ja travou a VM por 60+ min em
// produção mesmo com '--nostream' (04/07/2026, ver memoria feedback_pm2_logs_no_stream.md
// -- o --nostream nao terminou o processo como esperado nessa versao do PM2). Por isso
// aqui le-se o arquivo de log do PM2 direto via 'tail', nunca 'pm2 logs'. 'pm2 describe'
// tambem e envolvido em 'timeout 30' por higiene (lição documentada em
// feedback_azure_vm_runcommand.md: "sempre timeout 30 envolvendo qualquer chamada PM2").
//
// 🚨 29/11/2026: path fixo (/opt/dt-manager/logs/out.log|error.log, igual a
// error_file/out_file do ecosystem.config.js) NUNCA bateu com o arquivo real -- o PM2
// grava com sufixo do pm_id (ex: out-15.log/error-15.log, confirmado ao vivo via
// `pm2 jlist` na VM) mesmo com out_file/error_file explicitos no ecosystem.config.js, e
// o pm_id sobe a cada delete+start (safe-restart.sh roda isso todo restart). As 4 coletas
// de diagnostico desta sessao nunca leram log de aplicacao de verdade por causa disso.
// Fix: ler o path de verdade do proprio `pm2 jlist` (pm2_env.pm_out_log_path/
// pm_err_log_path). Prefere processo com status 'online' (nao so o de maior pm_id) --
// CLAUDE.md raiz documenta ghosts de 'pm2 restart' duplicando 'dt-manager' em produção
// (EADDRINUSE/502); sem esse filtro, um ghost morto empatando ou superando o pm_id do
// processo vivo faria o diagnostico ler o log errado sem nenhum aviso.
const PM2_LOG_LOOKUP_JS =
  "try{const d=JSON.parse(require('fs').readFileSync(0,'utf8'));" +
  "const m=d.filter(x=>x.name==='dt-manager');" +
  "const on=m.filter(x=>x.pm2_env&&x.pm2_env.status==='online');" +
  'const pool=on.length?on:m;' +
  'const c=pool.reduce((a,b)=>(!a||b.pm_id>a.pm_id)?b:a,null);' +
  "if(m.length>1){process.stderr.write('[diag] aviso: '+m.length+' processos dt-manager no pm2 jlist, usando pm_id='+(c&&c.pm_id)+String.fromCharCode(10))}" +
  "console.log((c&&c.pm2_env&&c.pm2_env.pm_out_log_path)||'');" +
  "console.log((c&&c.pm2_env&&c.pm2_env.pm_err_log_path)||'')" +
  "}catch(e){console.log('');console.log('')}";

const DIAG_SCRIPT = [
  'echo ===PM2===; timeout 30 pm2 describe dt-manager 2>&1 | head -40',
  'PM2_JLIST=$(timeout 30 pm2 jlist 2>/dev/null)',
  `PM2_LOGS=$(echo "$PM2_JLIST" | node -e "${PM2_LOG_LOOKUP_JS}")`,
  'OUT_LOG=$(echo "$PM2_LOGS" | sed -n "1p")',
  'ERR_LOG=$(echo "$PM2_LOGS" | sed -n "2p")',
  'echo ===LOGS_OUT===; if [ -n "$OUT_LOG" ]; then tail -n 40 "$OUT_LOG" 2>&1; else echo "(pm_out_log_path nao encontrado via pm2 jlist)"; fi',
  'echo ===LOGS_ERROR===; if [ -n "$ERR_LOG" ]; then tail -n 40 "$ERR_LOG" 2>&1; else echo "(pm_err_log_path nao encontrado via pm2 jlist)"; fi',
  'echo ===PS===; ps aux --sort=-%mem | head -10',
  'echo ===DISK===; df -h /',
  'echo ===IPSEC===; systemctl is-active strongswan-starter ipsec 2>&1',
].join('; ');

// Coleta de diagnostico e read-only/best-effort e roda (desenho da Task 7) dentro da
// MESMA invocacao da Azure Function que ja fez recoverVm e ainda vai fazer
// diagnose/sendIncidentEmail. Function App roda em App Service S1 Linux (nao
// Consumption -- VNet Integration regional exige isso, ver spec seção D) -- sem o teto
// de ~5-10min do plano Consumption, host.json `functionTimeout` e ilimitado por padrao
// aqui. Ainda assim tem timeout PROPRIO: se o Run Command travar (Guest Agent nao
// responde -- exatamente o cenario que o catch abaixo trata), falhar aqui e deixar o
// resto do pipeline (sobretudo o e-mail de incidente) rodar e MELHOR do que esperar
// pra sempre por um diagnostico que pode nunca vir. Diferente de recovery.js (acao
// mutante, onde abortar client-side nao libera o lock da VM no nivel do Azure --
// esperar sem guarda e intencional la): aqui so estamos lendo, entao abortar e seguro.
//
// 🚨 60s (valor original) e curto demais pra `vm-dt-manager`: essa VM tem agente Azure
// desatualizado e `az vm run-command`/`beginRunCommandAndWait` leva **3-8 minutos** por
// chamada, mesmo pra comandos triviais (confirmado repetidas vezes na sessao de
// 29/11/2026 -- Fases 1/2/3 do teste de cert+watchdog, todas levaram minutos). Com 60s,
// o timeout quase sempre estourava ANTES do Run Command real responder, entao
// gatherDiagnostics nunca coletava nada de verdade nessa VM -- so o texto de timeout,
// que ia pro prompt da IA no lugar do diagnostico real. 480s dá margem sobre o pior caso
// observado (8min) PRA ESTA ETAPA -- nao cobre o pipeline inteiro: `recovery.js` roda
// antes, sem nenhum timeout proprio (de proposito, ver comentario la), e pode em teoria
// segurar a invocacao por mais tempo que isso antes de gatherDiagnostics nem comecar.
// Configuravel via env var (mesmo padrao de DEBOUNCE_THRESHOLD/AI_DAILY_CAP em
// watchdogTimer.js) pra poder re-tunar em produção sem build+deploy.
const DEFAULT_TIMEOUT_MS = Number(process.env.DIAG_TIMEOUT_MS || 480_000);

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

module.exports = { gatherDiagnostics, DIAG_SCRIPT, DEFAULT_TIMEOUT_MS, PM2_LOG_LOOKUP_JS };
