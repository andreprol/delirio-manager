# PC do Escritório (Kione) + Regra de Relay WoL — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Página web "PC do Escritório" com Ligar/Reiniciar só da KIONE-ESC (link pessoal), instalador `.exe` pro PC de casa da Kione, e regra única de relay WoL (mesma rede /24 do alvo) usada pelo servidor e pelo dashboard.

**Architecture:** A escolha do relay sai do dashboard e vira um serviço no servidor (`services/wolRelay.js`), exposto por `POST /api/machines/:id/wol` (dashboard) e pela API pública `/api/meu-pc/*` (Kione, autenticada por token de link guardado só como hash). Página estática em `server/meu-pc-web/`, atrás de `FEATURE_MEU_PC`. Instalador Go separado em `tools/instalador-meu-pc/`, com URL do servidor e link embutidos por `-ldflags`.

**Tech Stack:** Node.js/Express + Postgres (`node-pg-migrate`, Jest + supertest), React/Electron (Vitest), Go (Windows, `golang.org/x/sys/windows`).

**Spec:** `docs/superpowers/specs/2026-12-17-card-kione-design.md`

## Global Constraints

- Regra do relay: relay ≠ alvo, `status === 'online'`, mesma `location` do alvo, **mesma rede /24 do `ip_interno` do alvo**. Relay sem `ip_interno` é ignorado. Alvo sem `ip_interno` ou sem `mac`: recusa.
- Feature flag: `FEATURE_MEU_PC` (`=== 'true'` liga). Página e `/api/meu-pc/*` só montam com ela.
- Token: 32 bytes aleatórios em base64url; no banco só `sha256` hex (mesmo `hashToken` de `middleware/employeeAuth.js`). URL: `https://<host>/meu-pc/#t=<token>`. Chamadas da página: `Authorization: Bearer <token>`.
- Rate limits: token inválido 10 tentativas / 15 min por IP; Ligar 1 a cada 2 min por link; Reiniciar 1 a cada 10 min por link.
- IP real: servidor atrás do nginx (`proxy_add_x_forwarded_for`). Usar o **último** item do `X-Forwarded-For` só quando `req.socket.remoteAddress` for loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`); senão `req.socket.remoteAddress`. Não mexer em `trust proxy` global.
- Respostas de erro da API pública: `{ "erro": "<texto pra Kione>" }`, textos em português simples, terminando em "Chame o André." quando ela não tem o que fazer.
- Máquina `critica`: rota pública **nunca** contorna; Reiniciar responde 409 "chame o André".
- Eventos: toda ação gera `db.addEvent(machineId, 'self_service_<acao>', 'Ligar|Reinício pedido por <label> (PC do Escritório)')`.
- Mexeu em `dashboard/src/**` ⇒ termina em `npm run release:auto` (regra do CLAUDE.md), logado em `.claude/decision.log`.
- Deploy do servidor: `safe-restart.sh`, nunca `pm2 restart`. Migration em produção: pausar e confirmar com o André antes.
- Repo é público: nunca commitar token, link pessoal, `.exe` gerado ou `admin-secret`.

## Review Focus

1. **PC de casa no grupo como único online** (PNANDO-ESC/Kione-casa): Ligar tem que recusar com mensagem clara, não mandar WoL da casa. → teste na Task 1 e Task 2.
2. **X-Forwarded-For forjado pelo cliente** (`X-Forwarded-For: 1.2.3.4, <ip real>`): limite tem que contar o IP que o nginx adicionou (último), não o primeiro. → teste na Task 4.
3. **Link revogado com a página já aberta**: próxima chamada dá 401 e a página mostra "Link inválido. Peça um novo ao André." → teste na Task 4 (API) e verificação manual na Task 5.
4. **Duplo clique em Ligar/Reiniciar**: segundo pedido dentro da janela vira 429, não segundo comando. → teste na Task 4.
5. **KIONE-ESC troca de id (re-key)**: link continua apontando pra máquina certa. → teste na Task 3.

---

### Task 1: Serviço de escolha do relay (`wolRelay`)

**Files:**
- Create: `server/services/wolRelay.js`
- Create: `server/services/wolRelay.test.js`
- Modify: `server/routes/machines.js:83-100` (mover `handleWolSetup` pro serviço; rota `/commands` passa a importar de lá)

**Interfaces:**
- Produces:
  - `sameSubnet24(ipA: string, ipB: string): boolean` — IPv4 só; vazio/inválido ⇒ `false`.
  - `pickWolRelay(target: MachineRow, machines: MachineRow[]): MachineRow | null` — linhas cruas do banco (`id, status, location, ip_interno`).
  - `class WolError extends Error { code: 'NOT_FOUND'|'NO_MAC'|'NO_TARGET_IP'|'NO_RELAY'|'ALREADY_ONLINE' }`
  - `async wakeMachine(targetId: string): Promise<{ commandId, relayId }>` — busca alvo (`db.getMachineById`), lista (`db.getAllMachines`), valida, `db.createCommand(relay.id, 'wol', { mac, targetId })`, chama `markWolTesting(relay, targetId)`.
  - `async markWolTesting(relay: MachineRow, targetId: string): Promise<void>` — corpo atual de `handleWolSetup`.

- [ ] **Step 1: Testes que falham** (`jest.mock('../db-pg')`, `jest.mock('./websocket')`):
  - `sameSubnet24('192.168.17.214','192.168.17.5') === true`; `('192.168.17.1','192.168.1.1') === false`; `('', '192.168.17.1') === false`; `('abc','192.168.17.1') === false`.
  - `pickWolRelay`: com PNANDO-ESC (`ip 192.168.0.10`, mesma location, online) e ESC-02 (`192.168.17.20`, online) ⇒ ESC-02. Só PNANDO online ⇒ `null`. Relay com `ip_interno` vazio ⇒ ignorado. Nunca devolve o próprio alvo. Relay offline ⇒ ignorado.
  - `wakeMachine`: alvo online ⇒ `WolError ALREADY_ONLINE`; sem mac ⇒ `NO_MAC`; sem ip ⇒ `NO_TARGET_IP`; sem relay ⇒ `NO_RELAY`; feliz ⇒ `createCommand` chamado com `(relayId, 'wol', { mac, targetId })` e `setWolStatus(targetId,'testing',…)` chamado.
- [ ] **Step 2:** `cd server && npx jest services/wolRelay.test.js` ⇒ FAIL (módulo não existe).
- [ ] **Step 3:** Implementar o serviço; em `routes/machines.js` trocar `handleWolSetup(machine, params)` por `markWolTesting(machine, params?.targetId || machine.id)`.
- [ ] **Step 4:** `npx jest services/wolRelay.test.js routes` ⇒ PASS (testes existentes de rotas continuam verdes).
- [ ] **Step 5:** Commit `feat(server): servico de relay WoL pela mesma rede /24 do alvo`.

### Task 2: Rota `POST /api/machines/:id/wol` + dashboard usa ela

**Files:**
- Modify: `server/routes/machines.js` (rota nova), `server/routes/machines.test.js` ou teste de rota existente equivalente (criar `server/routes/machinesWol.test.js` se não houver)
- Modify: `dashboard/src/api.js` (+ `wakeMachine(id)`), `dashboard/src/hooks/useMachines.js:126-144`
- Test: teste Vitest do hook/`wolMachine` em `dashboard/src/__tests__/`

**Interfaces:**
- Consumes: `wakeMachine`, `WolError` (Task 1).
- Produces: `POST /api/machines/:id/wol` ⇒ `201 { commandId, relayId, targetId }`; `WolError` ⇒ `409 { error: <msg>, code }` (`NOT_FOUND` ⇒ 404). Mensagens: `NO_RELAY` "Nenhuma máquina online na mesma rede para retransmitir o sinal"; `NO_MAC` "MAC ainda não registrado — aguarde o próximo heartbeat"; `NO_TARGET_IP` "IP interno ainda não registrado"; `ALREADY_ONLINE` "Máquina já está online".
- Dashboard: `api.wakeMachine(id) => request('POST', \`/api/machines/${id}/wol\`)`. `wolMachine(targetId)` só chama isso e marca `wolStatus: 'testing'`; erro do servidor vira `throw new Error(<error do corpo>)` (o card já mostra a mensagem).

- [ ] **Step 1:** Testes que falham: rota com `wakeMachine` mockado (201 feliz; `NO_RELAY` ⇒ 409 com `code`; `NOT_FOUND` ⇒ 404). Vitest: `wolMachine` chama `api.wakeMachine` com o id do alvo e **não** chama `api.sendCommand`; erro da API propaga a mensagem.
- [ ] **Step 2:** Rodar `cd server && npx jest routes/machinesWol.test.js` e `cd dashboard && npx vitest run <arquivo>` ⇒ FAIL.
- [ ] **Step 3:** Implementar rota e mudança no dashboard. Remover a escolha de relay do cliente.
- [ ] **Step 4:** Rodar os dois ⇒ PASS; `cd dashboard && npm test` e `cd server && npm test` inteiros verdes; `npx eslint` sem novos warnings (ver memória: `ci-server.yml` trava `max-warnings`).
- [ ] **Step 5:** Commit `fix(wol): relay escolhido no servidor pela mesma rede; ignora PCs de casa no grupo`. (Release do dashboard fica na Task 7.)

### Task 3: Tabela `self_service_links` + funções de banco + re-key

**Files:**
- Create: `server/migrations/<timestamp>_self-service-links.sql` (gerar com `npm run migrate:create self-service-links`, editar o SQL)
- Modify: `server/db-pg.js` (funções + export), `server/services/machineRekeyWorker.js:68-79`, `server/db-pg.js:1153` (`MACHINE_CHILD_TABLES_NO_FK`)
- Test: seguir o padrão de `server/db-pg.machines.test.js` e `server/services/machineRekeyWorker.test.js`

**Interfaces:**
- Tabela: `id BIGSERIAL PK, label TEXT NOT NULL, machine_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ, last_used_at TIMESTAMPTZ`. **Sem FK** pra `machines` (o re-key apaga a linha antiga; FK com cascade apagaria o link). Índice em `machine_id`. Migration só `CREATE TABLE/INDEX IF NOT EXISTS` + `-- Down Migration` com `DROP TABLE`.
- Produces (em `db-pg.js`):
  - `createSelfServiceLink({ label, machineId, tokenHash }) → { id }`
  - `getActiveSelfServiceLinkByHash(tokenHash) → row | null` (só `revoked_at IS NULL`)
  - `listSelfServiceLinks() → row[]` (sem `token_hash`)
  - `revokeSelfServiceLink(id) → boolean`
  - `touchSelfServiceLink(id) → void` (`last_used_at = now()`)
- Re-key: `self_service_links` entra em `ALL_CHILD_TABLES`, `DIRECT_UPDATE_TABLES` e `MACHINE_CHILD_TABLES_NO_FK`.

- [ ] **Step 1:** Testes que falham: criar → buscar por hash devolve; revogar → busca devolve `null`; listar não traz `token_hash`; re-key de `old→new` faz o link apontar pra `new` (no estilo do teste existente do worker).
- [ ] **Step 2:** Rodar ⇒ FAIL.
- [ ] **Step 3:** Migration + funções + listas do re-key.
- [ ] **Step 4:** Rodar ⇒ PASS; `npm test` do server verde.
- [ ] **Step 5:** Commit `feat(server): tabela self_service_links (link pessoal da pagina PC do Escritorio)`.

### Task 4: API `/api/meu-pc/*` (pública com token + admin)

**Files:**
- Create: `server/routes/meuPc.js`, `server/routes/meuPc.test.js`
- Create: `server/middleware/selfServiceAuth.js` (ou dentro de `meuPc.js` se ficar curto)
- Create: `server/services/clientIp.js` (+ teste)
- Modify: `server/app.js` (montar `/api/meu-pc` atrás de `FEATURE_MEU_PC`)

**Interfaces:**
- Consumes: `wakeMachine`/`WolError` (Task 1), funções de link (Task 3), `hashToken` de `middleware/employeeAuth.js`, `adminAuth`, `db.getMachineById`, `db.createCommand`, `db.addEvent`.
- Produces:
  - `clientIp(req): string` (regra do Global Constraints).
  - `selfServiceAuth` ⇒ seta `req.link`, `req.machine`; 401 `{ erro: 'Link inválido. Peça um novo ao André.' }`; 429 quando o IP estourou 10 inválidos/15 min.
  - `GET /api/meu-pc/status` ⇒ `{ nome: display_name || hostname, online: status === 'online' }`.
  - `POST /api/meu-pc/ligar` ⇒ `202 { ok: true }`; online ⇒ 409 "O PC já está ligado."; `NO_RELAY` ⇒ 409 "Nenhum computador do escritório está ligado pra acordar o seu. Chame o André."; outros `WolError` ⇒ 409 "Não consegui ligar. Chame o André."; janela 2 min ⇒ 429 "Aguarde um pouco antes de tentar de novo."
  - `POST /api/meu-pc/reiniciar` ⇒ `202 { ok: true }` via `db.createCommand(machine.id, 'reboot', {})`; offline ⇒ 409 "O PC está desligado. Use Ligar."; `critica` ⇒ 409 "Este PC não pode ser reiniciado por aqui. Chame o André."; janela 10 min ⇒ 429.
  - Admin (`adminAuth`): `POST /api/meu-pc/admin/links { label, machineId }` ⇒ `201 { id, url }` (URL com token, única vez; 404 se máquina não existe; 400 sem label); `GET /api/meu-pc/admin/links`; `DELETE /api/meu-pc/admin/links/:id`.
  - Toda ação ok: `touchSelfServiceLink` + `addEvent` (texto do Global Constraints).

- [ ] **Step 1:** Testes que falham (supertest, `jest.mock('../db-pg')`, `jest.mock('../services/wolRelay')`):
  - sem header / token desconhecido / link revogado ⇒ 401 com o texto exato.
  - 11ª tentativa inválida do mesmo IP ⇒ 429; com `X-Forwarded-For: 1.2.3.4, 9.9.9.9` vindo de loopback, a contagem é por `9.9.9.9` (forjar o primeiro item não escapa do limite).
  - status feliz devolve só `nome` e `online` (nenhum outro campo da máquina).
  - ligar offline ⇒ 202 e `wakeMachine` chamado com o `machine_id` **do link** (não aceita id no corpo); online ⇒ 409; `NO_RELAY` ⇒ 409 com texto exato; 2º ligar em < 2 min ⇒ 429 e `wakeMachine` chamado 1 vez só.
  - reiniciar online ⇒ 202 e `createCommand(id,'reboot',{})`; offline ⇒ 409; `critica` ⇒ 409 sem `createCommand`; 2º em < 10 min ⇒ 429.
  - `addEvent` chamado com `'self_service_ligar'`/`'self_service_reiniciar'`.
  - admin sem `X-Admin-Secret` ⇒ 401; criar devolve `url` contendo `/meu-pc/#t=` e grava só o hash.
  - erro do banco ⇒ 500 sem stack no corpo.
- [ ] **Step 2:** `npx jest routes/meuPc.test.js services/clientIp.test.js` ⇒ FAIL.
- [ ] **Step 3:** Implementar (rate limits em `Map` em memória, como `pontoRemoto.js`).
- [ ] **Step 4:** ⇒ PASS; `npm test` + eslint verdes.
- [ ] **Step 5:** Commit `feat(server): API meu-pc (ligar/reiniciar por link pessoal)`.

### Task 5: Página `meu-pc-web`

**Files:**
- Create: `server/meu-pc-web/index.html` (HTML+CSS+JS inline, sem build, como `ponto-remoto-web`)
- Modify: `server/app.js` (`app.use('/meu-pc', express.static(...))` dentro do mesmo `if (FEATURE_MEU_PC)`)
- Test: `server/app.test.js` — com flag ligada `/meu-pc/` serve HTML; desligada 404.

**Interfaces:**
- Consumes: API da Task 4.
- Comportamento (copy fixa do spec):
  - Lê `t` de `location.hash`; ausente ⇒ "Link inválido. Peça um novo ao André."
  - Título "Seu PC do Escritório"; indicador "● Ligado" / "● Desligado".
  - Botão LIGAR habilitado só desligado; REINICIAR só ligado.
  - Após Ligar: "Ligando..." e `GET /status` a cada 5 s por até 3 min; ligou ⇒ "Ligado! Agora pode entrar no RDP."; não ligou ⇒ "Não consegui ligar. Chame o André."
  - Reiniciar: `confirm("O PC vai reiniciar e o seu acesso remoto vai cair. Salve o que estiver aberto. Reiniciar agora?")`.
  - Texto fixo: "Depois de ligar, espere uns 2 minutos e entre no RDP."
  - Qualquer resposta com `erro` mostra o texto do servidor; 401 mostra a mensagem de link inválido.
  - Botões grandes, legível no celular (viewport meta, fonte ≥ 18px).
- [ ] **Step 1:** Teste do `app.test.js` falhando ⇒ **Step 2** rodar ⇒ FAIL ⇒ **Step 3** implementar ⇒ **Step 4** PASS.
- [ ] **Step 5:** Verificação no navegador local (servidor de dev com `FEATURE_MEU_PC=true`, banco de teste, link criado pela rota admin): screenshot dos estados desligado/ligado/link inválido e no viewport mobile (375×812).
- [ ] **Step 6:** Commit `feat(server): pagina PC do Escritorio`.

### Task 6: Instalador Go `tools/instalador-meu-pc`

**Files:**
- Create: `tools/instalador-meu-pc/go.mod` (módulo próprio; `golang.org/x/sys`), `main.go`, `install.go`, `install_test.go`, `build.ps1`, `README.md`
- Modify: `.gitignore` (`tools/instalador-meu-pc/dist/`)

**Interfaces:**
- Variáveis de build: `main.serverURL`, `main.linkURL` (via `-ldflags "-H windowsgui -s -w -X main.serverURL=... -X main.linkURL=..."`).
- Produces:
  - `validateConfig(serverURL, linkURL string) error` — ambos `https://`, `linkURL` começa com `serverURL + "/meu-pc/#t="`.
  - `shortcutContent(linkURL string) string` — arquivo `.url` (`[InternetShortcut]\r\nURL=<link>\r\n`).
  - `type Runner interface { Run(name string, args ...string) error; Download(url, dest string) error; ServiceRunning(name string) (bool, error) }` + `runInstall(r Runner, cfg Config) error` executando, nesta ordem: GET `<server>/health` (via `Download` pra arquivo temp ou método próprio) → `sc stop DelirioAgent` (ignora "não existe") e espera o processo sair → baixa `<server>/downloads/delirio-agent.exe` pra temp → copia pra `C:\Program Files\DelirioAgent\delirio-agent.exe` → `<exe> -server <server>` → `<exe> -install` → `ServiceRunning("DelirioAgent")` → grava `PC do Escritório.url` no **Public Desktop** (`windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0)`).
  - Elevação: se não estiver elevado, relança a si mesmo com `ShellExecute` verbo `runas` e sai.
  - UI só `windows.MessageBox`: início "Vou instalar o acesso ao seu PC do Escritório. Pode levar uns minutos."; fim "Pronto! Use o atalho PC do Escritório na área de trabalho."; erro "Não consegui terminar a instalação (<passo>). Chame o André."
  - Rodar 2× não quebra (atalho sobrescrito, serviço reinstalado).
  - `build.ps1 -LinkUrl <url> [-ServerUrl https://dt-manager.brazilsouth.cloudapp.azure.com]` ⇒ `dist\Instalar-PC-Kione.exe`; valida o link com a mesma regra antes de buildar.
- [ ] **Step 1:** Testes table-driven que falham: `validateConfig` (http recusado, link de outro host recusado, ok), `shortcutContent` (CRLF, URL exata), `runInstall` com `Runner` falso (ordem exata das chamadas; falha no download ⇒ erro citando o passo e nada de `-install`; serviço não rodando ⇒ erro).
- [ ] **Step 2:** `cd tools/instalador-meu-pc && go test ./...` ⇒ FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `go test ./... && go vet ./...` ⇒ PASS; `.\build.ps1 -LinkUrl https://dt-manager.brazilsouth.cloudapp.azure.com/meu-pc/#t=teste` gera o exe (só build, não rodar).
- [ ] **Step 5:** Commit `feat(tools): instalador do PC de casa (agent + atalho PC do Escritorio)` — sem `dist/`.

### Task 7: Revisão, deploy e teste ponta a ponta

**Files:** nenhum código novo (só correções da revisão); `.claude/decision.log`.

- [ ] **Step 1:** `/test-generate` (fluxo obrigatório) e `code-reviewer` (`.claude/agents/code-reviewer.md`) no diff `git diff 8aa8d645..HEAD`; aplicar todos CRÍTICO/ALTO, avaliar MÉDIO.
- [ ] **Step 2:** `/deploy-gate`.
- [ ] **Step 3:** ⚠️ Pausar e pedir confirmação do André pra rodar a migration em produção e subir o servidor (`FEATURE_MEU_PC=false` primeiro), via `safe-restart.sh`.
- [ ] **Step 4:** `cd dashboard && npm run release:auto`, commit do bump, push; log MEDIUM no `decision.log`.
- [ ] **Step 5:** Ligar `FEATURE_MEU_PC=true`; André cria o link da Kione **no terminal dele** (comando PowerShell pronto, lendo `.secrets/admin-secret.txt`).
- [ ] **Step 6:** Teste ponta a ponta do spec (itens 1–5 de "Teste ponta a ponta"), incluindo Ligar do dashboard numa máquina do escritório com o PNANDO-ESC online. Registrar o que foi e o que não foi verificado.
- [ ] **Step 7:** Gerar `Instalar-PC-Kione.exe` com o link real; entregar pro André em privado.
