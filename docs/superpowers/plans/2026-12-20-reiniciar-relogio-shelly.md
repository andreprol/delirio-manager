# Plano — Botão "Reiniciar relógio" via Shelly + autenticação de /api/rh

Aprovado pelo André em 20/12/2026 (gate /qa-before-code). Sem spec separada: este plano é a autoridade.

## Contexto

Relógios de ponto Henry Hexa (1 por loja) às vezes travam. Hoje alguém na loja tira da tomada e
coloca de volta. Cada relógio vai ganhar um relé Shelly 1PM Mini Gen4 na tomada, IP fixo
`<rede da loja>.152`, API local JSON-RPC (POST /rpc) com digest SHA-256. O script de bancada
`deploy/shelly-relogio.ps1` já configura o Shelly (saída ligada ao voltar energia, auto-religar 60 s,
senha admin, ha1 = SHA256("admin:<realm>:<senha>"), realm = id do device, ex.
`shelly1pmminig4-aabbccddeeff`). Ler esse script como referência do protocolo (função
`Invoke-ShellyRpc`).

Fluxo: dashboard (botão no card) → server `POST /api/rh/clock/:ip/reboot` → clock-proxy
(Servidor Skill, alcança as lojas por VPN) `POST /clock/:ip/reboot` → Shelly
`Switch.Set {id:0, on:false, toggle_after:<offSeconds>}` (o próprio Shelly religa).

## Global Constraints

- Linguagem dos textos de UI e mensagens de erro: português (sem acento em código JS é o padrão do repo nas mensagens de server/clock-proxy; UI do dashboard usa acento).
- Digest Shelly: cabeçalho `Authorization: Digest username="admin", realm="<realm>", nonce="<nonce>", uri="/rpc", algorithm=SHA-256, response="<resp>", qop=auth, nc=00000001, cnonce="<cnonce>"`, com `ha2 = SHA256("POST:/rpc")` e `response = SHA256("<ha1>:<nonce>:<nc>:<cnonce>:auth:<ha2>")`. Nonce vem do `WWW-Authenticate` do 401. Primeiro request vai sem auth; se 401, repete com auth.
- O clock-proxy guarda só o `ha1` e o `realm`, nunca a senha. O repo é PÚBLICO: nenhum segredo real em código, teste ou `.env.example`.
- `offSeconds`: inteiro, padrão 10, aceito 5–60. Fora disso → 400.
- Intervalo mínimo entre reinícios do mesmo relógio: 5 min (300 s), contado a partir do último reinício bem-sucedido. Dentro dele → 429 com `retryAfterSec`.
- O corte de energia roda DENTRO de `clockQueue.run(ip, fn)` (espera leitura de AFD/funcionários em andamento do mesmo relógio terminar), SEM `withPlaywrightSlot` (não abre browser).
- Timeout de cada chamada HTTP ao Shelly: 8 s.
- Feature flag no server: `FEATURE_CLOCK_REBOOT` — só `'true'` habilita. Desligada: rota de reboot responde 404 e `GET /api/rh/clocks/status` devolve `rebootAvailable: false` em todos os relógios.
- Todas as rotas do router `/api/rh` exigem `x-internal-key` (middleware existente `server/middleware/internalAuth.js`). A rota de reboot exige ALÉM disso `X-Admin-Secret` (middleware existente `server/middleware/adminAuth.js`).
- Contrato clock-proxy ↔ server:
  - `GET /rh/clocks/status`: cada item de `clocks[]` ganha `rebootAvailable: boolean` (true se o IP tem Shelly configurado no clock-proxy).
  - `POST /clock/:ip/reboot`, body `{ offSeconds?: number, triggeredBy?: string }`. Respostas: 200 `{ ok: true, ip, store, offSeconds, wasOn, at }`; 400 `{ error }` (IP fora de CLOCK_IPS ou offSeconds inválido); 404 `{ error }` (sem Shelly configurado p/ o IP); 409 `{ error }` (relógio ocupado: o reinício não começou após 60 s de espera na fila do IP; o corte é cancelado); 429 `{ error, retryAfterSec }`; 502 `{ error, detail }` (Shelly não respondeu / recusou).
- Contrato server ↔ dashboard:
  - `GET /api/rh/clocks/status`: igual ao do clock-proxy (com `rebootAvailable` forçado a false se a flag estiver desligada).
  - `POST /api/rh/clock/:ip/reboot` body `{ offSeconds: 10 }`, headers `x-internal-key` + `X-Admin-Secret`. Repassa status < 500 do clock-proxy (400/404/409/429 com o mesmo body; 409 = relógio ocupado, espera na fila > 60 s); erro de conexão/5xx → 502 `{ error: 'Falha ao reiniciar relogio', detail }`.
- Auditoria: server grava em `clock_operation_log` via `db.logClockOperation({ operation: 'clock_reboot', triggeredBy, timestamp, success, detail })` (detail inclui ip e loja). Falha ao gravar log não derruba a resposta (best-effort, log de erro).

## Task 1 — clock-proxy: cliente Shelly + rota de reinício

Arquivos: novo `clock-proxy/shelly.js`, novo `clock-proxy/clockReboot.js`, testes `clock-proxy/shelly.test.js` e `clock-proxy/clockReboot.test.js`, alterar `clock-proxy/server.js` (só fiação), `clock-proxy/.env.example`.

- `shelly.js`: `createShellyClient({ host, realm, ha1, timeoutMs = 8000 })` → objeto com `rpc(method, params)` que faz POST `http://<host>/rpc` (JSON-RPC `{id, method, params}`), trata 401 com digest (Global Constraints), lança erro claro em: timeout/conexão, 401 após auth ("senha recusada"), 429, resposta sem JSON ou sem `result`, ou com `error`. Usar `http` nativo do Node (sem dependência nova). Retorna `result`.
- `clockReboot.js`:
  - `parseShellyDevices(jsonString)` → lê env `SHELLY_DEVICES` (JSON: objeto chaveado pelo IP do RELÓGIO, valor `{ host, realm, ha1 }`); string vazia/ausente → `{}`; JSON inválido ou entrada sem os 3 campos → lança erro com mensagem clara (o server.js loga e sobe com `{}`, não derruba o processo).
  - `createRebootService({ devices, queue, clientFactory = createShellyClient, now = Date.now, cooldownMs = 300000 })` → `{ isAvailable(ip), reboot(ip, offSeconds) }`. `reboot` valida offSeconds (5–60, inteiro), checa device (erro com `statusCode` 404), checa cooldown (erro `statusCode` 429 + `retryAfterSec`), roda `queue.run(ip, async () => client.rpc('Switch.Set', { id: 0, on: false, toggle_after: offSeconds }))`, registra cooldown só em sucesso, devolve `{ wasOn, offSeconds, at }`. Erro do Shelly → erro com `statusCode` 502 e `detail`.
- `server.js`: instanciar o serviço com `SHELLY_DEVICES` e o `clockQueue` existente; `GET /rh/clocks/status` adiciona `rebootAvailable`; nova rota `POST /clock/:ip/reboot` (depois do middleware Bearer existente; IP precisa estar em `CLOCK_IPS` → senão 400, mesmo padrão de `/clock/:ip/mark-new`), log no console `[reboot] <loja> <ip> por <n>s (triggeredBy)`.
- `.env.example`: documentar `SHELLY_DEVICES` com exemplo FICTÍCIO (realm `shelly1pmminig4-000000000000`, ha1 de 64 zeros).
- Testes (jest, `npm test` em clock-proxy): cliente contra servidor HTTP fake em porta efêmera implementando o digest (happy path, senha errada → erro, timeout → erro, resposta sem result → erro); serviço: happy path chama `Switch.Set` com os params certos dentro da fila, IP sem device → 404, segundo reboot antes de 5 min → 429 com retryAfterSec, depois de 5 min (now injetado) → ok, falha do Shelly → 502 e NÃO registra cooldown, offSeconds 4/61/'abc' → 400, reboot espera operação anterior da fila terminar.

## Task 2 — server: autenticação de /api/rh + rota de reinício

Arquivos: `server/routes/rh.js`, `server/services/rhHealthMonitor.js`, testes `server/routes/rh.test.js` (+ `server/app.test.js` e `server/services/rhHealthMonitor.test.js` se quebrarem com a auth nova), `server/.env.example` ou equivalente onde as FEATURE_* são documentadas (procurar `FEATURE_MEU_PC` no repo para achar o lugar, incluindo `server/ecosystem.config.js` — lá adicionar `FEATURE_CLOCK_REBOOT: 'false'`).

- `router.use(internalAuth)` no topo do router de rh (todas as rotas).
- `rhHealthMonitor.js`: a chamada interna a `localhost .../api/rh/clocks/status` passa a mandar `x-internal-key` (via `loadInternalKey()` de `middleware/internalAuth.js`).
- `GET /clocks/status`: se `process.env.FEATURE_CLOCK_REBOOT !== 'true'`, sobrescrever `rebootAvailable: false` em cada relógio (avaliar a env a cada request, não no load do módulo).
- Nova rota `POST /clock/:ip/reboot` com `adminAuth`; flag desligada → 404 `{ error: 'Reinicio de relogio desabilitado' }`; validar ip com o mesmo regex da rota mark-new; repassar `{ offSeconds, triggeredBy }` (triggeredBy de `req.body.triggeredBy` ou `'dashboard'`) para `callClockProxy`. Mapear erros conforme o contrato. Auditoria conforme Global Constraints.
- Testes (jest, `npm test` em server): sem `x-internal-key` → 401 em pelo menos uma rota GET e uma POST de rh; com chave → passa; reboot sem admin → 401; flag off → 404 e status com `rebootAvailable:false`; flag on + proxy 200 → 200 e `logClockOperation` chamado; proxy 429 → 429 com retryAfterSec repassado; proxy fora do ar → 502; IP inválido → 400. Atualizar os testes existentes de rh/app que passarem a falhar só por falta da chave (mandar a chave neles), sem afrouxar asserções.
- Rodar também o eslint do server (há limite fixo de warnings no CI: `ci-server.yml` / script de lint) e não aumentar warnings.

## Task 3 — dashboard: botão no card + chave nas chamadas de RH

Arquivos: `dashboard/src/api.js`, `dashboard/src/components/ClockStatusGrid.jsx`, teste `dashboard/src/__tests__/ClockStatusGrid.test.jsx` (+ teste do api se existir padrão).

- `api.js`: TODAS as chamadas `api.rh.*` passam `{ authed: true }`; nova `api.rh.rebootClock(ip)` → `request('POST', \`/api/rh/clock/${ip}/reboot\`, { offSeconds: 10, triggeredBy: 'dashboard' }, { authed: true, admin: true })`.
- `ClockCard`: botão "⏻ Reiniciar relógio" só quando `clock.rebootAvailable === true`. Clique → `window.confirm('Cortar a energia do relógio <Loja> (<ip>) por 10 segundos?\n\nO relógio volta sozinho em 1 a 2 minutos. Use só se ele estiver travado.')`. Cancelou → nada. Confirmou → botão desabilitado com "Reiniciando…", chama `rebootClock`; sucesso → mensagem no card "Energia cortada às HH:MM. O relógio volta em 1 a 2 minutos." e recarrega o status 90 s depois; erro → mensagem com `ex.message` (429 já vem com texto do server). Não bloquear os outros botões do card além do próprio. Seguir o estilo visual existente dos botões do card (`styles.refreshBtn`/`markNewBtn`), em tom de alerta (vermelho discreto).
- Testes (vitest + RTL, `npm test` em dashboard): botão ausente sem `rebootAvailable`; presente com; confirm false → não chama api; confirm true → chama `api.rh.rebootClock` com o ip e mostra a mensagem de sucesso; erro → mostra mensagem de erro.
