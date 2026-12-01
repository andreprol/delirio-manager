# Limitação conhecida: só captura chaves cujo valor é string entre aspas (serve
# pros 3 segredos/tokens críticos que o diff existe pra comparar). Uma chave
# numérica/booleana sem aspas (ex. instances: 1) não entra na lista -- se ela
# divergir entre as VMs, este diff não vai detectar.
grep -oE "^[[:space:]]*[A-Z_]+:[[:space:]]*['\"]" /opt/dt-manager/ecosystem.config.js | sed -E "s/[: '\"]//g" | sort -u
