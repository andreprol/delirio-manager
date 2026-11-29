# Túnel IPsec de loja caído

**Sintoma:** chamada de rede pra um proxy/relógio de loja trava sem timeout, segurando o
event loop do Node até derrubar o processo inteiro (crash loop).

**Causa raiz:** `keyingtries` default do strongSwan (=3) faz o daemon desistir PRA SEMPRE após
3 tentativas de reconexão falhas — o túnel fica morto até intervenção manual (`ipsec up`).

**Fix definitivo (já aplicado)**: `keyingtries=%forever` + `closeaction=restart` no
`ipsec.conf` + watchdog systemd próprio (`ipsec-watchdog-metro.timer`). Ver também: código que
faz chamada de rede pro clock-proxy deve sempre ter timeout de conexão explícito (connect-timeout
+ circuit breaker, commit `727392b`), nunca confiar só no timeout do socket.
