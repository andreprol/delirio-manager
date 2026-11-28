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
