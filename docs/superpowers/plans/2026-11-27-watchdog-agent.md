# Agente de Vigilância (Watchdog) — Plano 3/3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Infra steps (Task 8 em diante) são exceção à regra acima**: criação/alteração de recurso
> Azure real, pago, de produção — executar **Native, acompanhada**, nunca dentro de um subagent
> sem supervisão. Cada passo de criação de recurso para e pede "pode seguir?" com o custo real
> (API `prices.azure.com`) antes de rodar. Código (Tasks 1-7) pode ser TDD normal,
> subagent-driven como de costume.

**Goal:** Azure Function serverless que vigia o Delirio Manager de fora (LB + cada VM
individualmente), detecta queda real em ~1min, recupera o nó doente sozinho (escalonando
Run Command → restart VM → start VM), pede um diagnóstico de causa raiz + fix proposto pra
uma IA usando uma base de conhecimento de incidentes que só cresce, e manda tudo por e-mail —
nunca abre PR nem aplica código sozinha.

**Architecture:** Timer trigger a cada 20s (debounce de 3 falhas ≈ 1min pra confirmar incidente
de verdade). Bate no Load Balancer (visão de fora) e em cada VM via IP privado (Regional VNet
Integration — a Function não tem IP público nas VMs pra falar com, então entra na VNet). Estado
de debounce e teto diário de IA persistem em Azure Table Storage (a mesma Storage Account que
toda Function App já precisa ter, sem custo extra). Managed Identity com role customizado,
escopado só às 2 VMs, autoriza Run Command/restart/start — nunca credencial de subscription
inteira. Base de conhecimento (`docs/incidentes/*.md`) é lida ao vivo do GitHub (repo público,
sem token) a cada diagnóstico — nunca embutida no deploy da Function.

**Tech Stack:** Azure Functions v4 (Node.js 20, programming model v4 `@azure/functions`),
`@azure/data-tables` (debounce/cap state), `@azure/arm-compute` + `@azure/identity` (Run
Command/restart/start via Managed Identity), Anthropic SDK (diagnóstico), Resend (e-mail, mesmo
padrão de `server/services/resendAlert.js`), Jest (testes).

**Pré-requisito satisfeito**: Plano 1 (healthz profundo) e Plano 2 (VPN Gateway + 2ª VM + Load
Balancer) já em produção — ver [[project_delirio_manager_plano2_ha_vpn_lb]]. Este plano assume
os recursos que o Plano 2 criou: `lb-dt-manager` (IP `191.232.79.178`), `vm-dt-manager`
(10.0.0.4), `vm-dt-manager-2` (10.0.0.6), subnet `vm-dt-managerSubnet` (10.0.0.0/24) na VNet
`vm-dt-managerVNET` (10.0.0.0/16).

**🚨 Reconfirmar custo com o André antes da Task 9**: o teto original do projeto era
~$375/mês — já estourado no Plano 2 (SKU real da VM2 foi `Standard_D4s_v5` em vez de
`Standard_D2s_v3`, e foi preciso criar um NAT Gateway não previsto). Este plano soma ~$0 (Function
em Consumption, dentro da cota grátis) + ~$5-15/mês (chamadas de IA, só em incidente real) — mas
o total agregado dos 3 planos já passa de $450-500/mês. Não assumir que o teto antigo ainda vale;
apresentar o número agregado real na Task 9, Step 1.

**🔒 E-mail de destino dos alertas**: nenhum arquivo deste plano hardcoda o endereço real. Toda
referência usa a env var `ALERT_EMAIL_TO` — o André preenche o valor real só no app setting da
Function (Task 9 Step 9), nunca commitado em texto puro no repo.

---

## Scope Check

Este plano cobre só a seção D da spec (`docs/superpowers/specs/2026-11-27-ha-watchdog-design.md`)
— o agente de vigilância em si. A seção C (eleição de líder) já foi entregue no Plano 1; este
plano só CONSOME o `isLeader()`/`/api/healthz` que já existe, não mexe neles. Um subsistema único
e coeso (o watchdog), não precisa quebrar em planos menores.

## File Structure

Novo diretório `watchdog/` na raiz do repo, paralelo a `server/`, `agent/`, `dashboard/` — é um
deployable Azure Function separado, runtime e ciclo de deploy próprios, não compartilha
`node_modules` com `server/`.

```
watchdog/
  package.json              — deps + scripts (test, build, start)
  host.json                 — config do runtime da Function
  local.settings.json.example — template de env vars locais (nunca committar o real)
  jest.config.js
  src/
    functions/
      watchdogTimer.js       — entry point: app.timer(), orquestra tudo
    healthCheck.js           — bate num endpoint, retorna {ok, leader, down, degraded}
    debounceStore.js         — Azure Table Storage: contador de falhas consecutivas por alvo
    aiCallCapStore.js        — Azure Table Storage: contador de chamadas de IA por dia (UTC)
    recovery.js              — escalonamento: Run Command → restart VM → start VM
    diagnosticGather.js      — pm2/logs/disk/ipsec via Run Command, pro prompt da IA
    incidentKnowledgeBase.js — busca docs/incidentes/*.md do GitHub (repo público, sem token)
    aiDiagnosis.js           — monta o prompt, chama a API da Claude, extrai diagnóstico+fix
    emailAlert.js            — envia o e-mail final via Resend (mesmo padrão do resendAlert.js)
  test/
    healthCheck.test.js
    debounceStore.test.js
    aiCallCapStore.test.js
    recovery.test.js
    aiDiagnosis.test.js
    emailAlert.test.js
    watchdogTimer.test.js
docs/incidentes/
  README.md
  eaddrinuse-processo-fantasma.md
  ipsec-tunel-caido.md
  contencao-io-banco.md
  lock-lider-orfao.md
```

Cada módulo em `src/` tem uma responsabilidade só e é testável isolado (funções puras ou com
dependências injetáveis via parâmetro, sem SDK instanciado dentro da função testada).

---

## Task 1: Base do projeto Azure Function

**Files:**
- Create: `watchdog/package.json`
- Create: `watchdog/host.json`
- Create: `watchdog/local.settings.json.example`
- Create: `watchdog/jest.config.js`
- Create: `watchdog/.gitignore`

- [ ] **Step 1: Criar `watchdog/package.json`**

```json
{
  "name": "dt-manager-watchdog",
  "version": "1.0.0",
  "private": true,
  "main": "src/functions/watchdogTimer.js",
  "scripts": {
    "test": "jest",
    "start": "func start"
  },
  "dependencies": {
    "@azure/functions": "^4.5.1",
    "@azure/data-tables": "^13.2.2",
    "@azure/arm-compute": "^22.0.0",
    "@azure/identity": "^4.4.1",
    "@anthropic-ai/sdk": "^0.32.1"
  },
  "devDependencies": {
    "jest": "^29.7.0",
    "azure-functions-core-tools": "^4.0.6610"
  }
}
```

- [ ] **Step 2: Criar `watchdog/host.json`**

```json
{
  "version": "2.0",
  "logging": {
    "applicationInsights": {
      "samplingSettings": {
        "isEnabled": true,
        "excludedTypes": "Request"
      }
    }
  },
  "extensionBundle": {
    "id": "Microsoft.Azure.Functions.ExtensionBundle",
    "version": "[4.*, 5.0.0)"
  }
}
```

- [ ] **Step 3: Criar `watchdog/local.settings.json.example`**

```json
{
  "IsEncrypted": false,
  "Values": {
    "AzureWebJobsStorage": "<connection string da storage account, preenchido no deploy>",
    "FUNCTIONS_WORKER_RUNTIME": "node",
    "SUBSCRIPTION_ID": "c422b625-34dc-4fbd-8dde-a2203d2a23a1",
    "RESOURCE_GROUP": "rg-dt-manager",
    "LB_HEALTH_URL": "https://dt-manager.brazilsouth.cloudapp.azure.com/api/healthz",
    "VM1_NAME": "vm-dt-manager",
    "VM1_HEALTH_URL": "http://10.0.0.4:3847/api/healthz",
    "VM2_NAME": "vm-dt-manager-2",
    "VM2_HEALTH_URL": "http://10.0.0.6:3847/api/healthz",
    "DEBOUNCE_THRESHOLD": "3",
    "AI_DAILY_CAP": "20",
    "GITHUB_REPO": "andreprol/delirio-manager",
    "GITHUB_BRANCH": "master",
    "ANTHROPIC_API_KEY": "<preencher no deploy, nunca commitar>",
    "RESEND_API_KEY": "<preencher no deploy, nunca commitar>",
    "ALERT_EMAIL_TO": "<preencher com o e-mail de destino dos alertas, nunca commitar>",
    "WATCHDOG_AUTO_RECOVER": "false"
  }
}
```

`WATCHDOG_AUTO_RECOVER=false` por padrão — fase 6 do rollout da spec pede rodar só observando
por uma semana antes de confiar na ação automática. Ver Task 7 Step 3.

- [ ] **Step 4: Criar `watchdog/jest.config.js`**

```javascript
module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/test/**/*.test.js'],
};
```

- [ ] **Step 5: Criar `watchdog/.gitignore`**

```
node_modules/
local.settings.json
bin/
obj/
```

- [ ] **Step 6: Instalar dependências**

```bash
cd watchdog && npm install
```
Expected: `node_modules/` criado, sem erros de peer-dependency fatais.

- [ ] **Step 7: Commit**

```bash
git add watchdog/package.json watchdog/host.json watchdog/local.settings.json.example watchdog/jest.config.js watchdog/.gitignore
git commit -m "feat(watchdog): scaffold do projeto Azure Function"
```

---

## Task 2: `healthCheck.js` — checagem de um endpoint

**Files:**
- Create: `watchdog/src/healthCheck.js`
- Test: `watchdog/test/healthCheck.test.js`

- [ ] **Step 1: Escrever o teste que falha**

```javascript
// watchdog/test/healthCheck.test.js
const { checkHealth } = require('../src/healthCheck');

describe('checkHealth', () => {
  afterEach(() => jest.restoreAllMocks());

  test('retorna ok=true quando o endpoint responde 200 com db:true', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, db: true, leader: true }),
    });
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: true, ok: true, db: true, leader: true, status: 200 });
  });

  test('retorna reachable=true, ok=false quando o app responde mas db:false (degradado, nao morto)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ ok: false, db: false, error: 'timeout apos 2000ms' }),
    });
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: true, ok: false, db: false, leader: false, status: 503 });
  });

  test('retorna reachable=false quando a requisicao falha (timeout/conexao recusada)', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    const r = await checkHealth('http://10.0.0.4:3847/api/healthz', { timeoutMs: 2000 });
    expect(r).toEqual({ reachable: false, ok: false, db: false, leader: false, status: null });
  });
});
```

- [ ] **Step 2: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest healthCheck -v
```
Expected: FAIL — `Cannot find module '../src/healthCheck'`

- [ ] **Step 3: Implementar**

```javascript
// watchdog/src/healthCheck.js
'use strict';

// Distingue 3 estados, igual a spec exige:
// - reachable:false  -> processo/VM morto (timeout/conexao recusada) -> dispara recuperacao
// - reachable:true, ok:false -> app vivo, Postgres com problema -> so alerta, nunca restart
// - reachable:true, ok:true  -> saudavel
async function checkHealth(url, { timeoutMs = 2000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.json().catch(() => ({}));
    return {
      reachable: true,
      ok: body.ok === true,
      db: body.db === true,
      leader: body.leader === true,
      status: res.status,
    };
  } catch {
    return { reachable: false, ok: false, db: false, leader: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { checkHealth };
```

- [ ] **Step 4: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest healthCheck -v
```
Expected: PASS (3 testes)

- [ ] **Step 5: Commit**

```bash
git add watchdog/src/healthCheck.js watchdog/test/healthCheck.test.js
git commit -m "feat(watchdog): healthCheck distingue morto/degradado/saudavel"
```

---

## Task 3: `debounceStore.js` — contador de falhas consecutivas

**Files:**
- Create: `watchdog/src/debounceStore.js`
- Test: `watchdog/test/debounceStore.test.js`

**Design:** uma linha por alvo (`vm1`/`vm2`) numa tabela `WatchdogDebounce`, partition key fixa
`"debounce"`, row key = nome do alvo, campo `consecutiveFailures`. Recebe o `TableClient` como
parâmetro (injeção de dependência) — nunca instancia o SDK dentro do módulo, pra poder testar com
um client fake sem rede.

- [ ] **Step 1: Escrever o teste que falha**

```javascript
// watchdog/test/debounceStore.test.js
const { recordResult, getConsecutiveFailures } = require('../src/debounceStore');

function makeFakeTableClient(initialRows = {}) {
  const rows = { ...initialRows };
  return {
    async getEntity(partitionKey, rowKey) {
      const key = `${partitionKey}/${rowKey}`;
      if (!rows[key]) {
        const err = new Error('not found');
        err.statusCode = 404;
        throw err;
      }
      return rows[key];
    },
    async upsertEntity(entity) {
      rows[`${entity.partitionKey}/${entity.rowKey}`] = entity;
    },
    _rows: rows,
  };
}

describe('debounceStore', () => {
  test('recordResult(down) incrementa o contador do zero', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    const count = await getConsecutiveFailures(client, 'vm1');
    expect(count).toBe(1);
  });

  test('recordResult(down) repetido incrementa a cada chamada', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(3);
  });

  test('recordResult(ok) zera o contador', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm1', 'ok');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(0);
  });

  test('alvos diferentes tem contadores independentes', async () => {
    const client = makeFakeTableClient();
    await recordResult(client, 'vm1', 'down');
    await recordResult(client, 'vm2', 'down');
    await recordResult(client, 'vm2', 'down');
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(1);
    expect(await getConsecutiveFailures(client, 'vm2')).toBe(2);
  });

  test('getConsecutiveFailures retorna 0 pra alvo nunca visto', async () => {
    const client = makeFakeTableClient();
    expect(await getConsecutiveFailures(client, 'vm1')).toBe(0);
  });
});
```

- [ ] **Step 2: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest debounceStore -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 3: Implementar**

```javascript
// watchdog/src/debounceStore.js
'use strict';

const PARTITION_KEY = 'debounce';

async function getConsecutiveFailures(tableClient, target) {
  try {
    const entity = await tableClient.getEntity(PARTITION_KEY, target);
    return entity.consecutiveFailures || 0;
  } catch (err) {
    if (err.statusCode === 404) return 0;
    throw err;
  }
}

async function recordResult(tableClient, target, result) {
  const current = await getConsecutiveFailures(tableClient, target);
  const next = result === 'down' ? current + 1 : 0;
  await tableClient.upsertEntity({
    partitionKey: PARTITION_KEY,
    rowKey: target,
    consecutiveFailures: next,
  });
  return next;
}

module.exports = { recordResult, getConsecutiveFailures };
```

- [ ] **Step 4: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest debounceStore -v
```
Expected: PASS (5 testes)

- [ ] **Step 5: Commit**

```bash
git add watchdog/src/debounceStore.js watchdog/test/debounceStore.test.js
git commit -m "feat(watchdog): debounceStore conta falhas consecutivas por alvo"
```

---

## Task 4: `aiCallCapStore.js` — teto diário de chamadas de IA

**Files:**
- Create: `watchdog/src/aiCallCapStore.js`
- Test: `watchdog/test/aiCallCapStore.test.js`

**Design:** uma linha por dia UTC (`YYYY-MM-DD`) numa tabela `WatchdogAiCap`, partition key fixa
`"aicap"`. Sem necessidade de lock/transação atômica — o timer trigger do Azure Functions é
singleton por natureza (só uma execução ativa por vez), então não existe corrida entre leituras e
escritas concorrentes deste contador.

- [ ] **Step 1: Escrever o teste que falha**

```javascript
// watchdog/test/aiCallCapStore.test.js
const { getTodayCount, incrementTodayCount, isUnderCap } = require('../src/aiCallCapStore');

function makeFakeTableClient(initialRows = {}) {
  const rows = { ...initialRows };
  return {
    async getEntity(partitionKey, rowKey) {
      const key = `${partitionKey}/${rowKey}`;
      if (!rows[key]) {
        const err = new Error('not found');
        err.statusCode = 404;
        throw err;
      }
      return rows[key];
    },
    async upsertEntity(entity) {
      rows[`${entity.partitionKey}/${entity.rowKey}`] = entity;
    },
  };
}

describe('aiCallCapStore', () => {
  const today = '2026-11-29';

  test('getTodayCount retorna 0 pra dia nunca visto', async () => {
    const client = makeFakeTableClient();
    expect(await getTodayCount(client, today)).toBe(0);
  });

  test('incrementTodayCount soma 1 por chamada', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, today);
    await incrementTodayCount(client, today);
    expect(await getTodayCount(client, today)).toBe(2);
  });

  test('isUnderCap true quando count < limite', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, today);
    expect(await isUnderCap(client, today, 20)).toBe(true);
  });

  test('isUnderCap false quando count >= limite', async () => {
    const client = makeFakeTableClient();
    for (let i = 0; i < 20; i++) await incrementTodayCount(client, today);
    expect(await isUnderCap(client, today, 20)).toBe(false);
  });

  test('dias diferentes tem contadores independentes', async () => {
    const client = makeFakeTableClient();
    await incrementTodayCount(client, '2026-11-29');
    expect(await getTodayCount(client, '2026-11-30')).toBe(0);
  });
});
```

- [ ] **Step 2: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest aiCallCapStore -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 3: Implementar**

```javascript
// watchdog/src/aiCallCapStore.js
'use strict';

const PARTITION_KEY = 'aicap';

async function getTodayCount(tableClient, dateKey) {
  try {
    const entity = await tableClient.getEntity(PARTITION_KEY, dateKey);
    return entity.count || 0;
  } catch (err) {
    if (err.statusCode === 404) return 0;
    throw err;
  }
}

async function incrementTodayCount(tableClient, dateKey) {
  const current = await getTodayCount(tableClient, dateKey);
  await tableClient.upsertEntity({
    partitionKey: PARTITION_KEY,
    rowKey: dateKey,
    count: current + 1,
  });
  return current + 1;
}

async function isUnderCap(tableClient, dateKey, cap) {
  return (await getTodayCount(tableClient, dateKey)) < cap;
}

module.exports = { getTodayCount, incrementTodayCount, isUnderCap };
```

- [ ] **Step 4: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest aiCallCapStore -v
```
Expected: PASS (5 testes)

- [ ] **Step 5: Commit**

```bash
git add watchdog/src/aiCallCapStore.js watchdog/test/aiCallCapStore.test.js
git commit -m "feat(watchdog): aiCallCapStore limita diagnosticos de IA a N por dia UTC"
```

---

## Task 5: `recovery.js` — escalonamento de recuperação

**Files:**
- Create: `watchdog/src/recovery.js`
- Test: `watchdog/test/recovery.test.js`

**Design:** recebe um `computeClient` (`@azure/arm-compute`'s `ComputeManagementClient`) injetado
— nunca instanciado dentro do módulo. Escalonamento: Run Command (`safe-restart.sh`) → se Run
Command em si falhar (não executou, não é "executou e o app continuou ruim" — isso é decidido
por quem chama, repetindo o health check depois), `beginRestart` → se a VM estiver
deallocated/não existir, `beginStart`.

- [ ] **Step 1: Escrever o teste que falha**

```javascript
// watchdog/test/recovery.test.js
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
      async get(rg, vmName, opts) {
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
```

- [ ] **Step 2: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest recovery -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 3: Implementar**

```javascript
// watchdog/src/recovery.js
'use strict';

const RUN_COMMAND_SCRIPT = 'bash /opt/dt-manager/infra/safe-restart.sh';

async function recoverVm(computeClient, resourceGroup, vmName) {
  try {
    await computeClient.virtualMachines.beginRunCommandAndWait(resourceGroup, vmName, {
      commandId: 'RunShellScript',
      script: [RUN_COMMAND_SCRIPT],
    });
    return { action: 'runCommand', vmName };
  } catch {
    // Run Command nao executou (VM nao responde no nivel do Guest Agent) --
    // escala pro nivel de VM.
  }

  const vm = await computeClient.virtualMachines.get(resourceGroup, vmName, {
    expand: 'instanceView',
  });
  const powerState = (vm.instanceView?.statuses || [])
    .map(s => s.code)
    .find(c => c && c.startsWith('PowerState/'));

  if (powerState === 'PowerState/deallocated' || powerState === 'PowerState/stopped') {
    await computeClient.virtualMachines.beginStartAndWait(resourceGroup, vmName);
    return { action: 'start', vmName };
  }

  await computeClient.virtualMachines.beginRestartAndWait(resourceGroup, vmName);
  return { action: 'restart', vmName };
}

module.exports = { recoverVm, RUN_COMMAND_SCRIPT };
```

- [ ] **Step 4: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest recovery -v
```
Expected: PASS (4 testes)

- [ ] **Step 5: Commit**

```bash
git add watchdog/src/recovery.js watchdog/test/recovery.test.js
git commit -m "feat(watchdog): recovery escalona Run Command -> restart -> start"
```

---

## Task 6: `incidentKnowledgeBase.js` + `aiDiagnosis.js` + `diagnosticGather.js`

**Files:**
- Create: `watchdog/src/incidentKnowledgeBase.js`
- Create: `watchdog/src/diagnosticGather.js`
- Create: `watchdog/src/aiDiagnosis.js`
- Test: `watchdog/test/aiDiagnosis.test.js`

- [ ] **Step 1: Implementar `incidentKnowledgeBase.js`** (sem teste de rede real — mocka `fetch`
  no teste de `aiDiagnosis.js` abaixo, que é quem a consome)

```javascript
// watchdog/src/incidentKnowledgeBase.js
'use strict';

// Repo publico (andreprol/delirio-manager) -- sem token, raw.githubusercontent.com direto.
// Le ao vivo a cada diagnostico, nunca embutido no deploy (ver spec secao E).
async function fetchIncidentDocs(repo, branch) {
  const listUrl = `https://api.github.com/repos/${repo}/contents/docs/incidentes?ref=${branch}`;
  const listRes = await fetch(listUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dt-manager-watchdog' },
  });
  if (!listRes.ok) return [];
  const entries = await listRes.json();
  const mdFiles = entries.filter(e => e.type === 'file' && e.name.endsWith('.md'));

  const docs = await Promise.all(
    mdFiles.map(async (f) => {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/docs/incidentes/${f.name}`;
      const res = await fetch(rawUrl);
      return { name: f.name, content: res.ok ? await res.text() : '' };
    })
  );
  return docs.filter(d => d.content);
}

module.exports = { fetchIncidentDocs };
```

- [ ] **Step 2: Implementar `diagnosticGather.js`**

```javascript
// watchdog/src/diagnosticGather.js
'use strict';

const DIAG_SCRIPT = [
  'echo ===PM2===; pm2 describe dt-manager 2>&1 | head -40',
  'echo ===LOGS===; pm2 logs dt-manager --lines 40 --nostream 2>&1',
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
    return `(nao foi possivel coletar diagnostico: ${err.message})`;
  }
}

module.exports = { gatherDiagnostics, DIAG_SCRIPT };
```

- [ ] **Step 3: Escrever o teste de `aiDiagnosis.js` que falha**

```javascript
// watchdog/test/aiDiagnosis.test.js
const { diagnose } = require('../src/aiDiagnosis');

describe('diagnose', () => {
  test('monta o prompt com diagnostico + base de conhecimento e retorna texto da IA', async () => {
    const fakeAnthropic = {
      messages: {
        create: jest.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Causa provavel: X. Fix proposto: Y.' }],
        }),
      },
    };
    const result = await diagnose(fakeAnthropic, {
      vmName: 'vm-dt-manager',
      diagnosticText: 'EADDRINUSE na porta 3847',
      incidentDocs: [{ name: 'eaddrinuse-processo-fantasma.md', content: 'Padrao conhecido...' }],
    });
    expect(result).toBe('Causa provavel: X. Fix proposto: Y.');
    const callArgs = fakeAnthropic.messages.create.mock.calls[0][0];
    expect(callArgs.messages[0].content).toContain('EADDRINUSE na porta 3847');
    expect(callArgs.messages[0].content).toContain('Padrao conhecido...');
    expect(callArgs.messages[0].content).toContain('vm-dt-manager');
  });
});
```

- [ ] **Step 4: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest aiDiagnosis -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 5: Implementar `aiDiagnosis.js`**

```javascript
// watchdog/src/aiDiagnosis.js
'use strict';

function buildPrompt({ vmName, diagnosticText, incidentDocs }) {
  const kb = incidentDocs.map(d => `### ${d.name}\n${d.content}`).join('\n\n');
  return `Um agente de vigilância detectou e tentou recuperar uma queda na VM "${vmName}" do
Delirio Manager (sistema de gestão de 130+ PCs de uma rede de restaurantes).

Diagnóstico coletado da VM no momento da queda:
${diagnosticText}

Base de conhecimento de incidentes já documentados neste sistema:
${kb || '(nenhum documentado ainda)'}

Com base nisso, dê: 1) a causa raiz mais provável, citando o padrão da base de conhecimento se
bater; 2) um fix proposto em texto, pra uma sessão de desenvolvimento aplicar depois — não gere
código, só a análise e a direção do fix.`;
}

async function diagnose(anthropicClient, { vmName, diagnosticText, incidentDocs }) {
  const response = await anthropicClient.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 1024,
    messages: [{ role: 'user', content: buildPrompt({ vmName, diagnosticText, incidentDocs }) }],
  });
  return response.content.find(b => b.type === 'text')?.text || '(sem resposta da IA)';
}

module.exports = { diagnose, buildPrompt };
```

- [ ] **Step 6: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest aiDiagnosis -v
```
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add watchdog/src/incidentKnowledgeBase.js watchdog/src/diagnosticGather.js watchdog/src/aiDiagnosis.js watchdog/test/aiDiagnosis.test.js
git commit -m "feat(watchdog): diagnostico de IA com base de conhecimento lida ao vivo do GitHub"
```

---

## Task 7: `emailAlert.js` + `watchdogTimer.js` (orquestração)

**Files:**
- Create: `watchdog/src/emailAlert.js`
- Create: `watchdog/src/functions/watchdogTimer.js`
- Test: `watchdog/test/emailAlert.test.js`
- Test: `watchdog/test/watchdogTimer.test.js`

- [ ] **Step 1: Escrever o teste de `emailAlert.js` que falha**

```javascript
// watchdog/test/emailAlert.test.js
const { sendIncidentEmail } = require('../src/emailAlert');

const TEST_RECIPIENT = 'ops-test@example.com'; // endereço de teste, nunca o real

describe('sendIncidentEmail', () => {
  afterEach(() => jest.restoreAllMocks());

  test('envia via Resend com assunto e corpo corretos', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    await sendIncidentEmail({
      apiKey: 'fake-key',
      to: TEST_RECIPIENT,
      vmName: 'vm-dt-manager',
      action: 'runCommand',
      diagnosis: 'Causa provavel: X.',
    });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer fake-key' }),
      })
    );
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.to).toEqual([TEST_RECIPIENT]);
    expect(body.subject).toContain('vm-dt-manager');
    expect(body.html).toContain('Causa provavel: X.');
  });

  test('corpo diz texto generico quando sem diagnostico de IA (teto diario estourado)', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    await sendIncidentEmail({
      apiKey: 'fake-key',
      to: TEST_RECIPIENT,
      vmName: 'vm-dt-manager',
      action: 'restart',
      diagnosis: null,
    });
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.html).toContain('diagnóstico de IA pausado por hoje');
  });
});
```

- [ ] **Step 2: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest emailAlert -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 3: Implementar `emailAlert.js`**

```javascript
// watchdog/src/emailAlert.js
'use strict';

// `to` vem sempre de process.env.ALERT_EMAIL_TO (configurado como app setting da Function,
// nunca hardcoded aqui nem em nenhum arquivo deste projeto).
async function sendIncidentEmail({ apiKey, to, vmName, action, diagnosis }) {
  const diagnosisHtml = diagnosis
    ? `<p><b>Diagnóstico da IA:</b></p><p>${diagnosis}</p>`
    : '<p>N quedas nas últimas 24h, diagnóstico de IA pausado por hoje — ver docs/incidentes/ manualmente.</p>';

  const html = `
    <h2>🚨 Watchdog — incidente em ${vmName}</h2>
    <p><b>Ação de recuperação tomada:</b> ${action}</p>
    ${diagnosisHtml}
  `;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Watchdog Delirio Manager <onboarding@resend.dev>',
      to: [to],
      subject: `🚨 Watchdog — incidente detectado e recuperado em ${vmName}`,
      html,
    }),
  });
  return { sent: res.ok };
}

module.exports = { sendIncidentEmail };
```

- [ ] **Step 4: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest emailAlert -v
```
Expected: PASS (2 testes)

- [ ] **Step 5: Escrever o teste de `watchdogTimer.js` que falha**

```javascript
// watchdog/test/watchdogTimer.test.js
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
      isUnderCap: jest.fn().mockResolvedValue(true),
      incrementTodayCount: jest.fn().mockResolvedValue(1),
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

  test('teto de IA estourado manda email sem diagnostico', async () => {
    const deps = makeDeps({
      checkHealth: jest.fn().mockResolvedValue({ reachable: false, ok: false, db: false, leader: false, status: null }),
      recordResult: jest.fn().mockResolvedValue(3),
      isUnderCap: jest.fn().mockResolvedValue(false),
    });
    await runCheck(deps);
    expect(deps.diagnose).not.toHaveBeenCalled();
    expect(deps.sendIncidentEmail).toHaveBeenCalledWith(expect.objectContaining({ diagnosis: null }));
  });
});
```

- [ ] **Step 6: Rodar e confirmar que falha**

```bash
cd watchdog && npx jest watchdogTimer -v
```
Expected: FAIL — módulo não existe

- [ ] **Step 7: Implementar `watchdogTimer.js`**

```javascript
// watchdog/src/functions/watchdogTimer.js
'use strict';

const { app } = require('@azure/functions');

// runCheck recebe TODAS as dependencias injetadas (nunca instancia SDK aqui dentro) --
// o entry point real (app.timer handler, no fim do arquivo) monta essas dependencias
// a partir das env vars e dos clients reais do Azure SDK.
async function runCheck(deps) {
  const {
    checkHealth, recordResult, getConsecutiveFailures, recoverVm, gatherDiagnostics,
    fetchIncidentDocs, isUnderCap, incrementTodayCount, diagnose, sendIncidentEmail,
    autoRecover, threshold, aiCap, vms, tableClient, computeClient, anthropicClient,
    resourceGroup, repo, branch, emailApiKey, emailTo,
  } = deps;

  for (const vm of vms) {
    const health = await checkHealth(vm.healthUrl);

    if (health.reachable && !health.ok) {
      // App vivo, banco com problema -- nunca reinicia, so o leader-election/alertas
      // de banco ja existentes cuidam disso.
      continue;
    }

    const result = health.reachable && health.ok ? 'ok' : 'down';
    const consecutive = await recordResult(tableClient, vm.name, result);

    if (result === 'ok' || consecutive < threshold) continue;

    // Incidente confirmado (3 falhas seguidas, reachable:false)
    let action = 'nenhuma (modo observacao)';
    if (autoRecover) {
      const recovery = await recoverVm(computeClient, resourceGroup, vm.name);
      action = recovery.action;
    }

    const diagText = autoRecover ? await gatherDiagnostics(computeClient, resourceGroup, vm.name) : '(modo observacao, diagnostico nao coletado)';
    const today = new Date().toISOString().slice(0, 10);
    let diagnosis = null;
    if (await isUnderCap(tableClient, today, aiCap)) {
      const docs = await fetchIncidentDocs(repo, branch);
      diagnosis = await diagnose(anthropicClient, { vmName: vm.name, diagnosticText: diagText, incidentDocs: docs });
      await incrementTodayCount(tableClient, today);
    }

    await sendIncidentEmail({ apiKey: emailApiKey, to: emailTo, vmName: vm.name, action, diagnosis });
  }
}

app.timer('watchdogTimer', {
  schedule: '*/20 * * * * *',
  handler: async (_timer, context) => {
    const { TableClient } = require('@azure/data-tables');
    const { ComputeManagementClient } = require('@azure/arm-compute');
    const { DefaultAzureCredential } = require('@azure/identity');
    const Anthropic = require('@anthropic-ai/sdk');
    const { checkHealth } = require('../healthCheck');
    const { recordResult, getConsecutiveFailures } = require('../debounceStore');
    const { recoverVm } = require('../recovery');
    const { gatherDiagnostics } = require('../diagnosticGather');
    const { fetchIncidentDocs } = require('../incidentKnowledgeBase');
    const { isUnderCap, incrementTodayCount } = require('../aiCallCapStore');
    const { diagnose } = require('../aiDiagnosis');
    const { sendIncidentEmail } = require('../emailAlert');

    const credential = new DefaultAzureCredential();
    const tableClient = TableClient.fromConnectionString(
      process.env.AzureWebJobsStorage, 'WatchdogState'
    );
    const computeClient = new ComputeManagementClient(credential, process.env.SUBSCRIPTION_ID);
    const anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    await runCheck({
      checkHealth, recordResult, getConsecutiveFailures, recoverVm, gatherDiagnostics,
      fetchIncidentDocs, isUnderCap, incrementTodayCount, diagnose, sendIncidentEmail,
      tableClient, computeClient, anthropicClient,
      autoRecover: process.env.WATCHDOG_AUTO_RECOVER === 'true',
      threshold: Number(process.env.DEBOUNCE_THRESHOLD || 3),
      aiCap: Number(process.env.AI_DAILY_CAP || 20),
      resourceGroup: process.env.RESOURCE_GROUP,
      repo: process.env.GITHUB_REPO,
      branch: process.env.GITHUB_BRANCH,
      emailApiKey: process.env.RESEND_API_KEY,
      emailTo: process.env.ALERT_EMAIL_TO,
      vms: [
        { name: process.env.VM1_NAME, healthUrl: process.env.VM1_HEALTH_URL },
        { name: process.env.VM2_NAME, healthUrl: process.env.VM2_HEALTH_URL },
      ],
    });
    context.log('watchdogTimer: ciclo concluido');
  },
});

module.exports = { runCheck };
```

- [ ] **Step 8: Rodar e confirmar que passa**

```bash
cd watchdog && npx jest watchdogTimer -v
```
Expected: PASS (6 testes)

- [ ] **Step 9: Rodar a suíte inteira**

```bash
cd watchdog && npm test
```
Expected: todos os testes (~25) passando.

- [ ] **Step 10: Commit**

```bash
git add watchdog/src/emailAlert.js watchdog/src/functions/watchdogTimer.js watchdog/test/emailAlert.test.js watchdog/test/watchdogTimer.test.js
git commit -m "feat(watchdog): orquestracao do timer trigger, modo observacao via WATCHDOG_AUTO_RECOVER"
```

---

## Task 8: Base de conhecimento inicial (`docs/incidentes/`)

**Files:**
- Create: `docs/incidentes/README.md`
- Create: `docs/incidentes/eaddrinuse-processo-fantasma.md`
- Create: `docs/incidentes/ipsec-tunel-caido.md`
- Create: `docs/incidentes/contencao-io-banco.md`
- Create: `docs/incidentes/lock-lider-orfao.md`

Seed com os 4 padrões de incidente já vividos e documentados na memória do projeto — a IA do
watchdog vai ler esses arquivos ao vivo a cada diagnóstico (Task 6). Novos incidentes reais
corrigidos em sessões futuras devem virar um arquivo novo aqui.

- [ ] **Step 1: `docs/incidentes/README.md`**

```markdown
# Base de conhecimento de incidentes

Um arquivo por padrão de falha já visto em produção no Delirio Manager. O agente de vigilância
(`watchdog/`) lê estes arquivos ao vivo (GitHub API) a cada diagnóstico de IA — nunca editar
esperando que o deploy da Function precise rodar de novo, o conteúdo é sempre atual.

Toda vez que um incidente novo é corrigido de verdade numa sessão de desenvolvimento, a correção
deve virar uma entrada nova aqui.
```

- [ ] **Step 2: `docs/incidentes/eaddrinuse-processo-fantasma.md`**

```markdown
# EADDRINUSE / processo fantasma do PM2

**Sintoma:** `pm2 list` mostra o processo com muitos restarts, uptime baixo, crash loop. Logs:
`EADDRINUSE: address already in use :::3847`.

**Causa raiz:** `pm2 restart` (em vez de delete+start) pode deixar um processo Node antigo
preso segurando a porta, que nunca morre — o novo processo nunca consegue bindar.

**Fix:** nunca `pm2 restart` direto. Usar `infra/safe-restart.sh` (mata processo residual por
nome, `pm2 delete` + `pm2 start ecosystem.config.js`, confirma `exec_mode: fork_mode` antes de
`pm2 save`).
```

- [ ] **Step 3: `docs/incidentes/ipsec-tunel-caido.md`**

```markdown
# Túnel IPsec de loja caído

**Sintoma:** chamada de rede pra um proxy/relógio de loja trava sem timeout, segurando o
event loop do Node até derrubar o processo inteiro (crash loop).

**Causa raiz:** `keyingtries` default do strongSwan (=3) faz o daemon desistir PRA SEMPRE após
3 tentativas de reconexão falhas — o túnel fica morto até intervenção manual (`ipsec up`).

**Fix definitivo (já aplicado)**: `keyingtries=%forever` + `closeaction=restart` no
`ipsec.conf` + watchdog systemd próprio (`ipsec-watchdog-metro.timer`). Ver também: código que
faz chamada de rede pro clock-proxy deve sempre ter timeout de conexão explícito (connect-timeout
+ circuit breaker, commit `727392b`), nunca confiar só no timeout do socket.
```

- [ ] **Step 4: `docs/incidentes/contencao-io-banco.md`**

```markdown
# Contenção de I/O do banco (disco a 90%+, D-state)

**Sintoma:** `/api/healthz` retorna `db:false`/timeout mesmo com o processo Node saudável
(0 restarts, PID estável). `pg_stat_activity` mostra transações `UPDATE`/`INSERT` penduradas por
minutos, não milissegundos.

**Causa raiz histórica:** `UPDATE machines SET id=... WHERE id=...` disparando `ON UPDATE CASCADE`
atomicamente em tabelas grandes com FK (`activity_log` 59M linhas, `nfce_index` 4M linhas) —
saturava o pool de conexões e travava o `/api/healthz` de todo mundo. Corrigido no Plano 4
(redesenho assíncrono "clone-and-swap" do re-key de máquina, PR #22).

**Diagnóstico**: consultar `pg_stat_activity` real da produção (via script Node enviado por Run
Command, lendo `DATABASE_URL` do `ecosystem.config.js` — nunca exibir/logar o valor) procurando
transações com `query_start` muito antigo. Também checar se há autovacuum rodando há horas numa
tabela grande, competindo pelo mesmo I/O.

**Regra pro watchdog**: isto é SEMPRE "app vivo, banco com problema" (`reachable:true,
ok:false`) — nunca reiniciar app nem VM nesse caso, só alertar. Reiniciar um processo saudável não
resolve contenção de banco, só reseta conexões em voo.
```

- [ ] **Step 5: `docs/incidentes/lock-lider-orfao.md`**

```markdown
# Lock de líder preso numa conexão órfã (achado 28/11/2026, Plano 2)

**Sintoma:** as DUAS VMs (ou todas as réplicas) reportam `leader:false` simultaneamente —
nenhuma assume a liderança, mesmo as duas saudáveis (`ok:true`). Jobs de fundo (ZamakDaily, NCR
monitor, RH health monitor, indexação NFCe, DB size monitor) silenciosamente param de rodar em
TODAS as réplicas, sem nenhum erro óbvio.

**Causa raiz:** o advisory lock do Postgres (`pg_try_advisory_lock`, mecanismo do Plano 1 de
eleição de líder) é preso a uma CONEXÃO (sessão), não ao processo que a abriu. Se o processo Node
morre/é morto sem fechar a conexão de leader-election corretamente (ex.: `pkill` sem tempo pro
handler de SIGTERM rodar, OOM, crash abrupto), a conexão fica tecnicamente viva do lado do
Postgres (TCP keepalive da Azure pode levar HORAS pra detectar que o peer sumiu) — e com ela, o
lock, pra sempre, até alguém notar.

**Diagnóstico**: `SELECT locktype, mode, granted, pid FROM pg_locks WHERE locktype='advisory'`
pra achar o pid dono do lock; `SELECT pid, client_addr, state, backend_start FROM
pg_stat_activity WHERE pid=<pid>` pra ver há quanto tempo essa conexão existe e se está `idle`
(órfã) — comparar `backend_start` com o uptime real do processo Node que deveria ser dono dela.

**Fix imediato**: `SELECT pg_terminate_backend(<pid>)` na conexão órfã — libera o lock, a
próxima tentativa de eleição (já rodando em loop no código) assume normalmente.

**Fix na raiz, ainda NÃO implementado**: o código de leader-election (Plano 1) deveria detectar e
se recuperar de um lock próprio órfão sozinho — ex. TCP keepalive mais agressivo
(`keepalives_idle` baixo) na conexão específica de leader-election, ou trocar o mecanismo pra uma
tabela de heartbeat com TTL em vez de advisory lock cru (se o líder não renovar o heartbeat em
N segundos, qualquer réplica pode assumir, sem depender de detecção de conexão morta do Postgres).

**Regra pro watchdog**: se AMBAS as VMs responderem `ok:true` mas NENHUMA reportar `leader:true`
por mais de ~2 minutos (vale um checker adicional, fora do escopo deste arquivo de doc — ver se
cabe numa versão futura do watchdog), isso é um sinal de alerta sozinho, independente de
`reachable`/`ok` — hoje o watchdog só olha reachability, não essa condição.
```

- [ ] **Step 6: Commit**

```bash
git add docs/incidentes/
git commit -m "docs: seed da base de conhecimento de incidentes pro watchdog (4 padroes ja vividos)"
```

---

## Task 9: Provisionar a infraestrutura Azure

**🚨 Native, acompanhada — cada step para e pede confirmação antes de rodar.**

- [ ] **Step 1: Confirmar custo agregado com o André antes de criar qualquer recurso**

Azure Function Consumption: ~$0 (dentro da cota grátis de 1M execuções/mês — a cada 20s dá
~130k execuções/mês, bem dentro). Storage Account: ~$1-2/mês (poucas tabelas pequenas). Chamadas
de IA: ~$5-15/mês, só em incidente real. Total novo: **~$5-17/mês**. Lembrar que o agregado dos 3
planos de HA já passa de $450-500/mês (ver nota no topo deste arquivo).

- [ ] **Step 2: Criar a subnet dedicada pra VNet Integration**

```bash
az network vnet subnet create \
  -g rg-dt-manager --vnet-name vm-dt-managerVNET \
  -n FunctionsSubnet --address-prefix 10.0.2.0/27 \
  --delegations Microsoft.Web/serverFarms
```
Expected: `provisioningState: Succeeded`. Confirma que `10.0.2.0/27` não conflita com
`10.0.0.0/24` (VMs) nem `10.0.1.0/27` (Gateway, Plano 2).

- [ ] **Step 3: Criar a Storage Account da Function**

```bash
az storage account create \
  -g rg-dt-manager -n stdtmanagerwatchdog \
  --sku Standard_LRS --kind StorageV2
```
Expected: `provisioningState: Succeeded`. Nome tem que ser globalmente único — se já existir,
tentar `stdtmanagerwd2` ou similar.

- [ ] **Step 4: Criar o Function App (Consumption, Node 20, Linux)**

```bash
az functionapp create \
  -g rg-dt-manager -n func-dt-manager-watchdog \
  --consumption-plan-location brazilsouth \
  --runtime node --runtime-version 20 --functions-version 4 \
  --os-type Linux \
  --storage-account stdtmanagerwatchdog
```
Expected: `state: Running`. **Confirmar na hora** (builder-check da própria spec) que
`brazilsouth` ainda suporta Regional VNet Integration no plano Consumption — se não suportar,
documentar e escolher a região suportada mais próxima antes de prosseguir pro Step 5.

- [ ] **Step 5: Habilitar Regional VNet Integration**

```bash
az functionapp vnet-integration add \
  -g rg-dt-manager -n func-dt-manager-watchdog \
  --vnet vm-dt-managerVNET --subnet FunctionsSubnet
```
Expected: sucesso, sem erro de capacidade/suporte de região.

- [ ] **Step 6: Habilitar System-assigned Managed Identity**

```bash
az functionapp identity assign -g rg-dt-manager -n func-dt-manager-watchdog \
  --query principalId -o tsv
```
Expected: um GUID — guardar como `<PRINCIPAL_ID>` pro próximo step.

- [ ] **Step 7: Criar o role customizado escopado só às 2 VMs**

```bash
cat > /tmp/watchdog-vm-operator-role.json << 'EOF'
{
  "Name": "dt-manager-watchdog-vm-operator",
  "Description": "Run Command + restart/start/read só nas VMs do Delirio Manager, nada mais.",
  "Actions": [
    "Microsoft.Compute/virtualMachines/read",
    "Microsoft.Compute/virtualMachines/runCommand/action",
    "Microsoft.Compute/virtualMachines/restart/action",
    "Microsoft.Compute/virtualMachines/start/action"
  ],
  "NotActions": [],
  "AssignableScopes": [
    "/subscriptions/c422b625-34dc-4fbd-8dde-a2203d2a23a1/resourceGroups/rg-dt-manager"
  ]
}
EOF
az role definition create --role-definition /tmp/watchdog-vm-operator-role.json
```
Expected: role criado. `AssignableScopes` no nível do resource group (exigência da API), mas a
ATRIBUIÇÃO no Step 8 é escopada só às 2 VMs especificamente — nunca ao resource group inteiro.

- [ ] **Step 8: Atribuir o role à Managed Identity, escopado só às 2 VMs**

```bash
PRINCIPAL_ID="<colar o GUID do Step 6>"
MSYS_NO_PATHCONV=1 az role assignment create \
  --assignee "$PRINCIPAL_ID" \
  --role "dt-manager-watchdog-vm-operator" \
  --scope "/subscriptions/c422b625-34dc-4fbd-8dde-a2203d2a23a1/resourceGroups/rg-dt-manager/providers/Microsoft.Compute/virtualMachines/vm-dt-manager"
MSYS_NO_PATHCONV=1 az role assignment create \
  --assignee "$PRINCIPAL_ID" \
  --role "dt-manager-watchdog-vm-operator" \
  --scope "/subscriptions/c422b625-34dc-4fbd-8dde-a2203d2a23a1/resourceGroups/rg-dt-manager/providers/Microsoft.Compute/virtualMachines/vm-dt-manager-2"
```
Expected: 2 atribuições criadas, uma por VM. Lembrar `MSYS_NO_PATHCONV=1` (ver
[[feedback_azure_runcommand_pitfalls]] #13 — path com `/subscriptions/...` mangla no Git Bash).

- [ ] **Step 9: Configurar as app settings (secrets)**

André precisa fornecer 3 valores que NENHUM arquivo deste repo guarda: a chave da API da Claude
(não há uma já configurada em produção — o `InsightEngine` do server está desabilitado por falta
de chave, confirmado ao vivo nesta mesma sessão), a `RESEND_API_KEY` (mesma do `resendAlert.js`
existente, ler de `/opt/dt-manager/config.json` na VM1 via Run Command, nunca exibir o valor em
texto puro) e o e-mail de destino dos alertas.

```bash
az functionapp config appsettings set -g rg-dt-manager -n func-dt-manager-watchdog --settings \
  SUBSCRIPTION_ID=c422b625-34dc-4fbd-8dde-a2203d2a23a1 \
  RESOURCE_GROUP=rg-dt-manager \
  LB_HEALTH_URL=https://dt-manager.brazilsouth.cloudapp.azure.com/api/healthz \
  VM1_NAME=vm-dt-manager VM1_HEALTH_URL=http://10.0.0.4:3847/api/healthz \
  VM2_NAME=vm-dt-manager-2 VM2_HEALTH_URL=http://10.0.0.6:3847/api/healthz \
  DEBOUNCE_THRESHOLD=3 AI_DAILY_CAP=20 \
  GITHUB_REPO=andreprol/delirio-manager GITHUB_BRANCH=master \
  WATCHDOG_AUTO_RECOVER=false
# ANTHROPIC_API_KEY, RESEND_API_KEY e ALERT_EMAIL_TO: setar em comando SEPARADO, com os valores
# reais só no terminal do André (nunca neste arquivo nem escrito por aqui), ex.:
#   az functionapp config appsettings set -g rg-dt-manager -n func-dt-manager-watchdog \
#     --settings ANTHROPIC_API_KEY=... RESEND_API_KEY=... ALERT_EMAIL_TO=...
```
Expected: settings aplicados. Confirmar `WATCHDOG_AUTO_RECOVER=false` está presente — fase de
observação (Task 11).

- [ ] **Step 10: Confirmar o working tree está limpo**

```bash
git status
```
Nenhum arquivo novo pra commitar nesta task (só comandos `az` e app settings).

---

## Task 10: Deploy do código

**Files:** nenhum arquivo novo, só deploy do que já existe em `watchdog/`.

- [x] **Step 1: Build/publish via Azure Functions Core Tools** — feito 28/11 (comando real: `azure functionapp publish`, não `func publish`)

```bash
cd watchdog
npm install --production
npx azure-functions-core-tools@4 publish func-dt-manager-watchdog --javascript
```
Expected: `Deployment successful`, função `watchdogTimer` listada no final do output.

- [x] **Step 2: Confirmar a função está rodando** — feito 28/11, `isDisabled: false` confirmado

```bash
az functionapp function show -g rg-dt-manager -n func-dt-manager-watchdog \
  --function-name watchdogTimer --query "{name:name, isDisabled:isDisabled}" -o json
```
Expected: `isDisabled: false`.

- [x] **Step 3: Checar os logs da primeira execução (espera até ~20s)** — feito 28/11. `az
  functionapp log tail` não existe nesta versão da CLI (só `az functionapp log deployment`) —
  usado `az monitor app-insights query` como fonte de verdade real dos logs em vez disso.
  Ciclos limpos confirmados depois do fix do ufw (ver Task 9 nota abaixo).

```bash
az functionapp log tail -g rg-dt-manager -n func-dt-manager-watchdog
```
Expected: `watchdogTimer: ciclo concluido` aparecendo a cada ~20s, sem exception stack trace.
Ctrl+C depois de confirmar 2-3 ciclos limpos.

---

## Task 11: Validação — modo observação, depois incidente real

**Fase 6 do rollout da spec**: rodar em modo "só observa e avisa" antes de confiar na ação
automática.

- [ ] **PENDENTE — retomar amanhã**. **Step 1: Confirmar logs limpos por pelo menos algumas
  horas antes de qualquer teste** — parcialmente feito 28/11 (ciclos limpos confirmados em
  janelas curtas após cada fix, não por "algumas horas" seguidas ainda). André pediu pra deixar
  rodando "uns dias" antes do Step 3/4 — isso cobre este step também, só falta reconfirmar
  amanhã que seguiu limpo.

Revisar `az functionapp log tail` outra vez depois de um tempo — zero exception, o ciclo
completando sem erro em ambas as VMs saudáveis.

- [x] **Step 2: Simular um incidente com `WATCHDOG_AUTO_RECOVER=false` (modo observação)** —
  PASSOU 29/11, 00:06 UTC. 3 falhas consecutivas, e-mail "ação: nenhuma (modo observação)" com
  diagnóstico de IA chegou certo. Achados e corrigidos no caminho: `ufw` bloqueando a
  FunctionsSubnet (porta 3847) e `RESEND_API_KEY` nunca setado na Function App (ambos ver
  `.claude/decision.log` e `project_delirio_manager_plano3_ha_watchdog.md` na memória).

```bash
az vm run-command invoke -g rg-dt-manager -n vm-dt-manager --command-id RunShellScript \
  --scripts "pm2 stop dt-manager" --query "value[0].message" -o tsv
```
Esperar ~1min (3 ciclos de 20s). Confirmar por e-mail: chegou um e-mail dizendo
"ação: nenhuma (modo observação)" com diagnóstico de IA (se dentro do teto diário). Religar:

```bash
az vm run-command invoke -g rg-dt-manager -n vm-dt-manager --command-id RunShellScript \
  --scripts "pm2 start dt-manager" --query "value[0].message" -o tsv
```

- [ ] **PENDENTE — retomar amanhã**. **Step 3: Confirmar com o André antes de ligar
  `WATCHDOG_AUTO_RECOVER=true`** — perguntado 29/11, André escolheu "uns dias" de observação
  limpa em vez de testar no mesmo dia. Sem data fixa definida — perguntar de novo quando for
  retomar, não assumir que já passou tempo suficiente.

Só depois de confirmar que o modo observação ficou rodando sem falso-positivo por um tempo
razoável (a spec sugere uma semana — decidir com o André quanto tempo é aceitável antes de
confiar na ação automática).

```bash
az functionapp config appsettings set -g rg-dt-manager -n func-dt-manager-watchdog \
  --settings WATCHDOG_AUTO_RECOVER=true
```

- [ ] **PENDENTE — depende do Step 3**. **Step 4: Teste de incidente real com recuperação automática ligada**

Repetir o Step 2 (derrubar `pm2 stop dt-manager` na VM1) com `WATCHDOG_AUTO_RECOVER=true` agora.
Confirmar: e-mail chega com `action: runCommand`, a VM1 volta sozinha (sem ninguém rodar
`safe-restart.sh` manualmente), e o Load Balancer nunca para de responder (a VM2 cobre o
tráfego, igual ao teste de failover do Plano 2).

- [ ] **PENDENTE — depende do Step 4**. **Step 5: Documentar o resultado**

Se tudo passou, atualizar a memória do projeto (`project_delirio_manager_plano2_ha_vpn_lb.md` ou
um arquivo próprio pro Plano 3) com o resultado real — igual foi feito pro teste de falha do
Plano 2, reportar o número real (tempo até o e-mail chegar, tempo até a VM voltar), não assumir
"zero" sem medir.

---

## Self-Review

**Cobertura da spec (seção D)**: Azure Function Consumption + timer 20s/debounce 3 (Task 1, 7) ·
Regional VNet Integration sem IP público nas VMs (Task 9 Step 2, 5) · Managed Identity + role
custom escopado às 2 VMs (Task 9 Steps 6-8) · checagem LB + cada VM (Task 7, `vms` array — nota:
o LB em si não vira um "alvo" de recuperação, só os 2 nomes de VM; ver limitação abaixo) ·
escalonamento Run Command → restart → start (Task 5) · diagnóstico com IA + KB lida ao vivo do
GitHub (Task 6, 8) · teto de 20 IA/dia (Task 4) · e-mail via Resend (Task 7) · modo observação
antes de confiar na ação automática (Task 1 Step 3 — `WATCHDOG_AUTO_RECOVER`, Task 11).

**Limitação conhecida, fora de escopo deste plano**: o `LB_HEALTH_URL` está nas env vars (Task 1
Step 3) mas `runCheck` (Task 7) só itera sobre `vms` (as 2 VMs via IP privado), não usa o LB
como um alvo de debounce/recuperação separado — porque não há ação de recuperação possível pro
LB em si (não dá pra "reiniciar" um Load Balancer gerenciado). O uso do LB fica pra uma versão
futura do watchdog, só como sinal adicional de severidade (frota afetada vs. 1 VM isolada) — não
implementado nesta primeira versão, YAGNI até aparecer um caso real que precise disso.

**Placeholder scan**: nenhum "TBD"/"implementar depois" — todo step tem código completo ou
comando real com output esperado.

**Consistência de tipos**: `checkHealth` retorna sempre `{reachable, ok, db, leader, status}` —
usado igual em `healthCheck.test.js` e `watchdogTimer.test.js`. `recoverVm` retorna sempre
`{action, vmName}` — usado igual em `recovery.test.js` e `watchdogTimer.js`. Nomes de módulo
(`debounceStore`, `aiCallCapStore`, `recovery`, `aiDiagnosis`, `emailAlert`,
`incidentKnowledgeBase`, `diagnosticGather`) consistentes entre File Structure, cada Task e os
`require()` dentro de `watchdogTimer.js`.
