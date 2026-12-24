# Plano — Acesso Remoto controla janela elevada (UIPI) — 2026-12-24

## Feature

No Acesso Remoto modo **Normal**, o operador (suporte de TI) não consegue clicar/digitar em
janelas elevadas (alta integridade) da máquina remota: Gerenciador de Tarefas, diálogos de
desinstalação ("Programas e Recursos" + confirmação do desinstalador), regedit/apps como
administrador. O cursor move mas clique/tecla não têm efeito, e abrir o Gerenciador chega a
"congelar" o controle. Pedido do André (24/12/2026), urgente.

**Projeto/Stack:** Delirio Manager — **agent (Go)**. Só o agent muda (sem dashboard, sem server).
**Risco:** ALTO — core do Acesso Remoto, frota ~130 PCs, injeção de input como SYSTEM na área de
trabalho viva do usuário.

## Causa raiz (já investigada)

UIPI (User Interface Privilege Isolation): o **companion do usuário** roda em integridade **média**
e o Windows descarta silenciosamente `SendInput` mirando janela de integridade mais alta. O
`SendInput` retorna sucesso mesmo descartado, então nada no log acusa.

O **motor que resolve já existe**: o companion SYSTEM (`companionSystemMode`, LocalSystem na sessão
do console) injeta via `withActiveDesktop` (`OpenInputDesktop`+`SetThreadDesktop`), que anexa a
thread à desktop de input ativa e roda o **mesmo SendInput** — SYSTEM está acima de todos os níveis
de integridade, alcança janela elevada. Hoje só é usado na tela de login/bloqueio
(`systemInputAllowed` barra o resto, decisão consciente de 21/12/2026).

## Abordagem (automática, transparente, só no agent)

Estender o handoff existente (`livehandoff_windows.go`, que já troca a sessão entre companion do
usuário e companion SYSTEM conforme a tela ativa):

1. **Detecção** (companion do usuário, que vive na sessão do console): a cada tick do handoff, o
   serviço pergunta ao companion do usuário se a janela em foco é elevada (integridade ≥ High).
2. **Roteamento**: janela em foco elevada + modo Normal + usuário logado → passar a sessão pro
   companion SYSTEM em modo **adminControl** (novo), que captura E injeta acima do UIPI. Janela
   volta a ser média → devolver pro companion do usuário (com carência pra não "piscar").
3. **Gate**: `systemInputAllowed` continua barrando o uso antigo; sessão adminControl usa um gate
   próprio (`systemAdminInputAllowed`) que libera input na desktop **Default** do console.
   Só é alcançado pelo caminho de input, que já é Normal-only.

**Decisão do André (24/12), opção B:** o secure desktop (Winlogon: UAC, Ctrl+Alt+Del) fica de FORA
do adminControl — mantém a trava de 21/12/2026. O gate só libera a desktop Default. Cobre as
queixas reais (Gerenciador de Tarefas, diálogo de desinstalação = janelas elevadas na Default).
**Limitação consciente:** a tela de UAC / Ctrl+Alt+Del (secure desktop) NÃO é controlável pelo
adminControl — no secure desktop o gate bloqueia (fail-closed, sem kill). Extensão pro secure
desktop fica pra uma decisão futura do André (reverteria 21/12).

## Riscos identificados

- **Reversão de decisão de segurança (21/12):** SYSTEM passa a dirigir a área de trabalho viva do
  usuário no modo Normal quando há janela elevada em foco. Autorizado pelo André (24/12). Shadow
  segue só observação; file-transfer/seletor-de-pasta seguem barrados no SYSTEM
  (`systemModeAllowsInput`), então nada de explorer/cmd como SYSTEM.
- **Flapping (troca ida-e-volta):** mitigado por `liveMoveCooldown` (4s, já existe) + carência de
  elevação (`adminControlGrace`).
- **Falso negativo na leitura de integridade:** `OpenProcess`/token falha → `known=false` → NÃO
  troca (conservador, fica no companion do usuário).
- **Interação com `guardWinlogonOnlySession`:** esse guard mata sessão SYSTEM fora da Winlogon;
  sessão adminControl NÃO liga esse guard (só o caminho RequireWinlogon liga) — sem conflito.

## Arquivos a modificar

- `agent/pipe_windows.go` — campo `AdminControl bool` + `Elevated *bool` no `pipeMessage`.
- `agent/foreground_integrity_windows.go` (NOVO) — `foregroundWindowElevated()` (Win32) +
  `integrityRIDElevated(rid)` (puro, testável).
- `agent/companion.go` — handler de pipe `foreground-elevated` (companion do usuário); seleção de
  gate adminControl vs winlogon em `companionStartLiveSession`; `systemAdminInputAllowed`.
- `agent/sessiondesktop_windows.go` — `withActiveDesktopIfSessionZero` escolhe o gate adminControl.
- `agent/livesession_windows.go` — `adminControl bool` no handle + `markLiveSessionAdminControl` +
  `isAdminControlSession`.
- `agent/livehandoff_windows.go` — `desiredOwner` ganha elevado; `planRoute` com carência + Mode;
  `liveMove.adminControl`; `liveEnv.foregroundElevated`; `run`/`handoffLiveSession` setam
  `msg.AdminControl`.
- `agent/companion_system_windows.go` — `handoffLiveSession` ramifica AdminControl (RequireWinlogon
  false) vs lock.
- `agent/main.go` — `Version` bump (1.10.15 → 1.10.16, junto da webcam, ou a próxima livre).

## Testes obrigatórios (TDD, antes do código)

1. `integrityRIDElevated`: High(0x3000)/System(0x4000)→true; Medium(0x2000)/Low→false. (puro)
2. `desiredOwner`: elevado+Normal+logado+destravado→System; não-elevado→User; travado→System
   (inalterado); `known=false`→não muda dono.
3. `planRoute`: carência mantém System por `adminControlGrace` após última leitura elevada;
   Shadow nunca vira System por elevação.
4. `withActiveDesktopIfSessionZero`: sessão adminControl usa `systemAdminInputAllowedFn`; sessão
   winlogonOnly usa `systemInputAllowedCachedFn` (gate certo pra cada tipo).
5. `handoffLiveSession`: AdminControl→`RequireWinlogon=false` e marca adminControl; lock→
   `RequireWinlogon=logged` (inalterado).
6. `companionStartLiveSession`: `msg.AdminControl` marca adminControl e NÃO liga winlogonGuard.

Win32 (`foregroundWindowElevated`, injeção real) — não testável em CI, validar no canário DANIELA.

## Rollback

- Reverter = republicar o agent da versão anterior (1.10.15) via `release-auto.ps1`
  (auto-update pull-based, frota pega no próximo heartbeat). Afeta só o agent.
- Canário primeiro: `push-agent-to-machines.ps1 -Filter DANIELA-ESC` (sem bump/feed), testar
  Gerenciador + desinstalação ao vivo, só então frota.
- Mudança é aditiva (nova condição no handoff); sem migration, sem estado persistente.

## Ponta a ponta (antes de declarar pronto)

Testar no canário DANIELA, ao vivo: (a) abrir Gerenciador de Tarefas e conseguir clicar/encerrar
processo; (b) abrir "Programas e Recursos" e clicar no diálogo de desinstalação; (c) confirmar que
ao fechar a janela elevada o controle volta normal (companion do usuário). Reportar explicitamente
o que foi verificado e o que não deu (ex.: UAC cold-start, limitação v1).
