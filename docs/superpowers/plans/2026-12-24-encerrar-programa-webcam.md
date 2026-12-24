# Acesso Remoto — identificar e encerrar o programa que segura a webcam

Data: 2026-12-24 · Projeto: Delirio Manager (agent Go + dashboard React) · Gate: `/qa-before-code`

## Problema

No Acesso Remoto, quando a webcam da máquina remota está "em uso por outro
programa", o painel só dizia "já está sendo usada por outro programa" — sem
dizer QUAL e sem oferecer solução. André (24/12): "Não basta identificar, tem
que apresentar solução."

## Risco

**Alto** — agent Go na frota + **ação destrutiva** (encerra processo numa
máquina de loja). Mitigações:

- O agent **re-detecta** o holder atual e mata **só ele** — nunca um PID vindo
  do painel. O comando do painel (`webcam-kill-holder`) não carrega PID, então
  nunca vira "matar qualquer processo".
- **Normal-only**: o kill passa pelo dispatch de Normal (não pelo bypass de
  `isWebcamControl`, que libera webcam-start/stop também em Shadow). O painel só
  manda em Normal e o relay do server só repassa tudo em Normal.
- O operador **confirma** (`window.confirm`) vendo o nome do programa e a
  máquina antes de encerrar.
- Degrada com elegância: agent/painel antigos não mandam/mostram o botão.

## Implementação

### Agent (Go) — versão 1.10.21

- `webcam_holder_windows.go` (novo): `cameraHolder()` lê o ConsentStore de
  câmera (`CapabilityAccessManager\ConsentStore\webcam`) em HKLM + HKEY_USERS;
  app com `LastUsedTimeStop==0` = usando a câmera agora. Casa o caminho do exe
  com um processo rodando (`runningProcesses` via Toolhelp + QueryFullProcess-
  ImageName) pra achar o PID. `killProcess()` encerra por PID
  (OpenProcess(TERMINATE)+TerminateProcess). Apps que não passam pelo framework
  do Windows (Intelbras/DVR via DirectShow/SDK) não aparecem no ConsentStore →
  holder não identificado (sem botão), em vez de apontar o errado.
- `webcam_windows.go`: `webcam-status` ganha `holder`/`holderPid` (só no estado
  in-use).
- `webcam_controller_windows.go`: `run()` manda o holder quando a abertura
  falha com "em uso"; `applyWebcamKillHolder()` re-detecta, mata e reabre a
  câmera pra sessão (após `webcamKillReleaseDelay` pro SO liberar o device).
- `input_windows.go`: comando `webcam-kill-holder` no dispatch de Normal.

### Server (Node)

Nenhuma mudança: em Normal o relay repassa qualquer mensagem transparente; o
kill é Normal-only por design.

### Dashboard (React)

- `useLiveSession.js`: `sendWebcamKillHolder()` — COM a trava de Normal
  (diferente de `sendWebcamControl`, que é observação liberada nos dois modos).
- `LiveSessionWindow.jsx`: o banner de "em uso" mostra o nome do holder; quando
  há `holderPid` e a sessão é Normal, um botão "Encerrar X e tentar de novo" com
  `window.confirm`.

## Testes

- Go: decode do ConsentStore (# → \), cameraHolder (casa/não casa/empacotado/
  sem holder), kill (mata o holder certo + reabre; **sem holder não mata** —
  segurança; erro reportado sem travar), status message com holder, caminho
  in-use reportando holder.
- Dashboard (vitest+RTL): botão aparece só em Normal+holderPid; confirm→kill;
  cancelar→nada; sem pid/Shadow→sem botão; hook manda/não manda por modo.

## Rollback

`git revert` dos 2 commits. A feature só age no clique do operador (com
confirm); nada muda no comportamento existente sem isso. Afeta só o caminho de
"webcam em uso" do Acesso Remoto.

## Deploy

- **Dashboard v1.0.149 — LIBERADO** (`release:auto`, installer + latest.yml nas
  2 VMs HA). Seguro mesmo com a frota em agent antigo: sem `holderPid` no
  `webcam-status`, o botão de encerrar nunca aparece e a UI fica igual à de
  antes (degradação graciosa). Clientes instalados auto-atualizam na próxima
  abertura.
- **Agent 1.10.21 — NÃO deployado.** Encerrar processo em máquina de loja é
  destrutivo e **não dá pra validar ponta a ponta sem André operando o Acesso
  Remoto** numa máquina com câmera real em uso. O botão só vira funcional depois
  que uma máquina roda 1.10.21. Validação real + deploy (canário numa BOH antes
  da frota) ficam com André. Commitado e buildado, fora do feed de auto-update.
- Nada foi enviado ao GitHub (`git push`): 5 commits da sessão aguardam o André.
