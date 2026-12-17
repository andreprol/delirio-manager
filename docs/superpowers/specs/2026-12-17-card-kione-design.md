# Página "PC do Escritório" + instalador pro PC de casa da Kione — design

Data: 17/12/2026 · Projeto: Delirio Manager (produção: passa pelo `/qa-before-code` antes de codar)
Status: **aprovado pelo André em 17/12/2026**.

## Por quê

A Kione trabalha de casa acessando a **KIONE-ESC** (Escritório Central) por RDP. A KIONE-ESC está
**sem nobreak** (descoberto 17/12) e caiu 4 vezes entre 03/12 e 11/12 por corte de energia local.
Quando cai, o RDP dela para de conectar e ela depende do André pra religar. Até chegar o nobreak:

- BIOS já ajustada (17/12): `Restore on AC/Power Loss = Power On`, `I219 LAN Power On = Enabled`.
  Ligar via WoL pelo dashboard testado e funcionando.
- Falta: dar à Kione, pessoa leiga, um jeito de **Ligar** e **Reiniciar** a KIONE-ESC sozinha.
- Aproveitar e instalar o **agent normal** no PC de casa dela, que aparece no dashboard igual às
  outras máquinas (métricas, Acesso Remoto, suporte).

## Objetivos

1. Página web simples, "PC do Escritório", com status da KIONE-ESC (ligado/desligado) e dois botões:
   **Ligar** e **Reiniciar**. Funciona no PC de casa e também no celular dela.
2. Um `.exe` que ela abre com dois cliques e que faz tudo sozinho: instala o agent e cria o atalho
   "PC do Escritório" na área de trabalho. Sem PowerShell, sem digitar nada.
3. André consegue revogar o acesso dela a qualquer momento.

## Não-objetivos

- Botão Desligar ou qualquer outro comando (desinstalar, PowerShell etc.).
- Acesso a outras máquinas além da KIONE-ESC.
- Dashboard Electron em modo limitado (descartado: instalador grande e risco de levar o
  `X-Admin-Secret` pro PC dela).
- Assinar o `.exe` com certificado de código (fica o aviso do SmartScreen, ver Restrições).
- Fechar a rota aberta `POST /api/machines/:id/commands` (hoje sem autenticação nenhuma). É trabalho
  separado, logo depois deste; mexe no dashboard também.

## Anti-objetivos (falha mesmo que "funcione")

- O link/token dela permitir qualquer coisa além de status/Ligar/Reiniciar da KIONE-ESC.
- Botão que parece ter funcionado e não funcionou. Toda falha aparece em português simples, com
  "chame o André" quando não há o que ela fazer.
- Reiniciar sem confirmação (derruba o RDP dela e perde trabalho não salvo).

## Abordagens consideradas

| Abordagem | Troca | Decisão |
|---|---|---|
| **A. Página web servida pelo servidor + atalho** | Abre no navegador; corrige sem reinstalar; funciona no celular; não toca o agent da frota | **Escolhida pelo André (17/12)** |
| B. Ícone do agent perto do relógio | Cara de programa; precisa GUI nova no agent que vai pras ~130 máquinas (feature flag), só funciona naquele PC | Descartada |
| C. Dashboard Electron em modo restrito | Reusa `MachineCard`, mas instalador grande e risco de expor admin secret/API inteira | Descartada |

## Como funciona (decidido)

### Acesso: link pessoal, sem senha (decisão do Claude, André pode trocar)

Pessoa leiga esquece senha; então o acesso é um **link pessoal** com token aleatório, sem login.

- Tabela nova (migration) `self_service_links`: `id`, `label` ("Kione"), `machine_id` (KIONE-ESC),
  `token_hash` (SHA-256, mesmo padrão do `employeeAuth.js`; o token em si nunca fica no banco),
  `created_at`, `revoked_at`, `last_used_at`.
- O `machine_id` do link precisa acompanhar o re-key de máquina (`services/machineRekeyWorker.js`):
  incluir a tabela nova na lista de tabelas que o worker atualiza, senão o link morre em silêncio
  quando a KIONE-ESC trocar de id.
- Rota admin (com `adminAuth`) pra criar link (devolve a URL uma única vez), listar e revogar.
- O token vai no **fragmento** da URL: `https://<servidor>/meu-pc/#t=<token>`. Fragmento não é
  enviado ao servidor, então não cai no request logger (`app.js` loga `req.path`). O JS da página lê
  o fragmento e manda o token como `Authorization: Bearer <token>` nas chamadas da API.
- O mesmo link pode ser mandado pro celular dela pelo André (WhatsApp).

### API pública (nova, só com o token)

- `GET  /api/meu-pc/status` → `{ nome, online, ligando }` da máquina do link. Nada mais.
- `POST /api/meu-pc/ligar` → só se offline.
- `POST /api/meu-pc/reiniciar` → só se online.
- Token inválido/revogado: 401. Limite de tentativas inválidas por IP (mesmo espírito do login do
  ponto remoto). **Atenção:** o servidor roda atrás do nginx (`infra/configurar-vm.sh`) e o `app.js`
  não liga `trust proxy`, então `req.ip` é sempre `127.0.0.1`. A rota nova pega o IP real do
  `X-Forwarded-For` só quando a conexão vem do loopback (helper local, sem mudar `trust proxy` global
  nesta tarefa). Senão o limite travaria todo mundo, a Kione inclusive. (Decisão do Claude. Efeito
  colateral achado: o limite de login do ponto remoto hoje é, na prática, global; anotar como
  pendência separada.) Limite por link: Ligar no máx. 1 a cada 2 min, Reiniciar 1 a cada 10 min.
- Cada ação gera evento na máquina (`addEvent`), ex.: "Reinício pedido pela Kione (PC do
  Escritório)", pra aparecer no histórico do card no dashboard.
- Atrás de feature flag `FEATURE_MEU_PC` (convenção do projeto), igual o `FEATURE_PONTO_REMOTO`.

### Ligar: escolha do relay no servidor

Hoje a escolha da máquina que retransmite o WoL é feita **no dashboard** (`useMachines.js:131`):
qualquer máquina online do mesmo grupo (`location`). Aqui a escolha vai pro servidor, com uma regra a
mais: **mesma `location` E mesma rede /24 do `ip_interno`** (ex.: `192.168.17.x`). A coluna `subnet`
não serve: o agent nunca a preenche (só `PUT /api/machines/:id` grava, e o dashboard não usa). O
`ip_interno` o agent reporta (aparece no card). Se a KIONE-ESC não tiver `ip_interno` conhecido, a
rota recusa o Ligar com "chame o André" em vez de chutar. (Decisão do Claude, achada na revisão.)
Motivo: o PC de casa da Kione vai pro grupo "Escritório Central" (como o PNANDO-ESC, que já está lá
e fica na casa do Paulo). Só por grupo, qualquer um dos dois pode ser escolhido como relay, e o WoL
sairia da casa deles sem chegar no escritório, falhando em silêncio.

**Regra geral, decidida pelo André (17/12), vale pro dashboard também:** pra acordar qualquer PC, o
relay tem que estar na **mesma rede /24 do alvo** (no Escritório Central, `192.168.17.x`). PCs que
ficam em casa mas estão no grupo, hoje o **PNANDO-ESC** e o novo PC de casa da Kione (nome ainda
desconhecido), têm que ser ignorados sempre que o Wake-on-LAN for acionado. A regra é pela rede, não
por nome de máquina, então pega PCs de casa futuros sem lista fixa. Relay sem `ip_interno` conhecido
também fica de fora.

O botão Ligar do dashboard (`useMachines.js:131`) hoje escolhe só pelo grupo e pode cair no
PNANDO-ESC. **Faz parte desta entrega** aplicar a mesma regra lá (de preferência a mesma função de
escolha do relay usada no servidor, ou o dashboard passa a pedir ao servidor que escolha). Mexe em
`dashboard/src/**`, então termina em `release:auto` (regra do projeto). Depois de escolher o relay, reaproveita
o caminho existente (`db.createCommand` + `handleWolSetup`). Sem relay disponível: mensagem "Nenhum
computador do escritório está ligado pra acordar o seu. Chame o André."

### Reiniciar

Usa o comando `reboot` existente. Se a máquina estiver marcada `critica`, a rota pública **não**
contorna a proteção: responde erro "chame o André" (KIONE-ESC hoje não deve ser crítica; confirmar).

### Página (`server/meu-pc-web/index.html`, estática, sem build, como `ponto-remoto-web`)

```
 ┌───────────────────────────────┐
 │  Seu PC do Escritório         │
 │  ● Desligado                  │
 │                               │
 │  [   LIGAR   ]                │
 │  [ REINICIAR ]  (cinza)       │
 │                               │
 │  Depois de ligar, espere uns  │
 │  2 minutos e entre no RDP.    │
 └───────────────────────────────┘
```

- Botões grandes, texto simples, funciona no celular.
- Ligar habilitado só com a máquina desligada; Reiniciar só com ela ligada.
- Depois de Ligar: mostra "Ligando..." e consulta o status a cada 5 s por até ~3 min. Se não ligar,
  "Não consegui ligar. Chame o André."
- Reiniciar abre confirmação: "O PC vai reiniciar e o seu acesso remoto vai cair. Salve o que estiver
  aberto. Reiniciar agora?"
- Sem token no fragmento ou token recusado: "Link inválido. Peça um novo ao André."

### Instalador (`Instalar-PC-Kione.exe`)

- Feito em Go (mesmo toolchain do agent), em pasta própria (ex.: `tools/instalador-meu-pc/`).
- Gerado **por pessoa**: URL do servidor e link pessoal embutidos no build via `-ldflags`. O `.exe`
  vira tão sigiloso quanto o link: entregar em privado e não commitar o binário.
- Manifest pede administrador (o Windows mostra "Deseja permitir...?", ela clica Sim).
- Passos (espelham o `install.ps1` servido em `/install.ps1`): testa conexão com o servidor → para o
  serviço se já existir → baixa `/downloads/delirio-agent.exe` pra `C:\Program Files\DelirioAgent` →
  `-server <url>` → `-install` → confere serviço rodando → cria atalho `PC do Escritório.url` na área
  de trabalho apontando pro link pessoal.
- Pode rodar de novo sem quebrar nada (reinstala/atualiza o atalho).
- Interface: só caixas de mensagem do Windows ("Instalando, aguarde..." / "Pronto! Use o atalho PC do
  Escritório na área de trabalho." / erro em português + "Chame o André"). Sem console visível.
- O PC de casa entra no dashboard no grupo "Temporário" (comportamento atual do registro). André move
  pro grupo **"Escritório Central"**, igual ao PNANDO-ESC (PC do Paulo, que também fica em casa).
  Card igual a qualquer outro, sem exclusão de ações da frota (decisão do André, 17/12).

## Restrições

- `.exe` sem assinatura: o Windows mostra "O Windows protegeu o computador". Ela precisa clicar em
  "Mais informações" e depois "Executar assim mesmo". André fica no telefone com ela na instalação.
  Antivírus pode reclamar também.
- O PC de casa precisa de usuário administrador (normal em PC doméstico).
- Hook de segurança: comandos que leem `.secrets/admin-secret.txt` e chamam a API (ex.: criar o link
  da Kione) rodam no terminal do André, não pelo Claude Code.
- Deploy do servidor pelo caminho normal (PM2 via `safe-restart.sh`, nunca `pm2 restart`). O agent
  não muda, então não há release do agent. O dashboard MUDA (`useMachines`/`api`), então
  `release:auto` é obrigatório, DEPOIS do deploy do servidor.
- Ordem de deploy:
  1. `migrate:up` ANTES do `safe-restart.sh` (rekey/dedup referenciam `self_service_links`
     independente da flag).
  2. Deploy do servidor (`bash /opt/dt-manager/infra/safe-restart.sh`).
  3. Verificar um `POST /api/machines/<id>/wol` real (relay escolhido no servidor) antes do release.
  4. Só então `npm run release:auto` do dashboard.

## Fica a critério de quem construir

- Nomes exatos de rotas, arquivos e colunas; valores finos de rate limit.
- Ícone do atalho.
- Forma de criar o link (rota admin + comando curl/PowerShell documentado pro André).
- Testes: jest nas rotas novas (token válido/revogado/inválido, máquina errada, offline/online,
  relay por subnet, rate limit) e teste do instalador onde der.

## Teste ponta a ponta antes de entregar pra Kione

1. Criar o link dela; abrir no navegador do André: status bate com o dashboard.
2. Com a KIONE-ESC desligada (fim do expediente): Ligar pela página e ver ligar de verdade.
3. Reiniciar pela página com a KIONE-ESC ligada (horário combinado com ela).
4. Rodar o instalador numa máquina de teste: agent aparece no dashboard, atalho funciona.
5. Revogar um link de teste e ver a página recusar.
