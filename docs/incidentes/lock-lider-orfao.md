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
