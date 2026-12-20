// server/ecosystem.config.js — versionado no git, DELIBERADAMENTE sem nenhum
// segredo. Os segredos (ADMIN_SECRET, CLOCK_PROXY_TOKEN, CLOCK_PROXY_URL,
// DATABASE_URL) vêm do Azure Key Vault via infra/load-secrets-from-keyvault.sh
// + safe-restart.sh (source /opt/dt-manager/.env.production ANTES de rodar
// 'pm2 start'), e chegam aqui como process.env já setado pelo shell pai.
//
// Incidente 01/12/2026: a versão anterior deste arquivo vivia só na VM, fora
// do git, editada manualmente -- uma edição em 29/11 apagou ADMIN_SECRET sem
// ninguém notar (sem histórico, sem revisão) e derrubou Acesso Remoto em
// silêncio por 2 dias. Versionar a ESTRUTURA (sem segredo) elimina essa classe
// de erro: o deploy pode sobrescrever este arquivo à vontade, não tem nada
// sensível pra perder.
// Guard clause (achado pelo code-reviewer): se alguém rodar 'pm2 start
// ecosystem.config.js' direto, sem passar pelo safe-restart.sh (que faz
// source do .env.production ANTES), os 4 segredos ficam undefined e o
// processo sobe quebrado em SILÊNCIO -- reabrindo a mesma classe do
// incidente de 01/12/2026 por outro caminho. Falha alto e cedo em vez disso.
['ADMIN_SECRET', 'CLOCK_PROXY_TOKEN', 'CLOCK_PROXY_URL', 'DATABASE_URL', 'PFSENSE_ADMIN_PASS'].forEach((k) => {
  if (!process.env[k]) {
    throw new Error(`ecosystem.config.js: segredo ${k} ausente em process.env -- rode via infra/safe-restart.sh (nunca 'pm2 start ecosystem.config.js' direto).`);
  }
});

module.exports = {
  apps: [{
    name:         'dt-manager',
    script:       './server.js',
    cwd:          '/opt/dt-manager',
    instances:    1,
    exec_mode:    'fork',
    autorestart:  true,
    watch:        false,
    max_memory_restart: '1024M',
    kill_timeout:  5000,
    wait_ready:    false,
    env: {
      NODE_ENV: 'production',
      FEATURE_LIVE_ACCESS: 'true',
      FEATURE_PONTO_REMOTO: 'true',
      FEATURE_IP_BLOCK: 'true',
      // Envia a lista do Bloqueio de IPs ao central do IPBan SaaS (services/ipbanSaasSync.js).
      // Kill switch: 'false' + safe-restart para de enviar; nao mexe no que ja foi aplicado.
      FEATURE_IPBAN_SAAS_SYNC: 'true',
      // Pagina "PC do Escritorio" (/meu-pc): Ligar/Reiniciar de UMA maquina por link pessoal
      // (routes/meuPc.js). Kill switch: 'false' + deploy => /meu-pc e /api/meu-pc voltam a 404;
      // os links continuam no banco e voltam a funcionar quando religar.
      FEATURE_MEU_PC: 'true',
      // Botao "Reiniciar relogio" (corte de energia via Shelly, routes/rh.js). 'false' => rota 404
      // e rebootAvailable=false em /api/rh/clocks/status.
      FEATURE_CLOCK_REBOOT: 'false',
      IPBAN_SAAS_URL: 'https://ipban.softwareinovations.com.br',
      PORT:     3847,
      DB_PATH:  '/opt/dt-manager/data/dt-manager.db',
      NCR_MONITOR_ENABLED: 'false',
      // Segredos -- vêm do Key Vault, propagados via process.env (ver nota acima).
      ADMIN_SECRET:       process.env.ADMIN_SECRET,
      CLOCK_PROXY_TOKEN:  process.env.CLOCK_PROXY_TOKEN,
      CLOCK_PROXY_URL:    process.env.CLOCK_PROXY_URL,
      DATABASE_URL:       process.env.DATABASE_URL,
      PFSENSE_ADMIN_PASS: process.env.PFSENSE_ADMIN_PASS,
      // Fora do guard acima de proposito: sem a chave so o envio ao IPBan SaaS
      // para (com aviso no log); o resto do servidor sobe normal.
      IPBAN_SAAS_API_KEY: process.env.IPBAN_SAAS_API_KEY,
    },
    error_file: '/opt/dt-manager/logs/error.log',
    out_file:   '/opt/dt-manager/logs/out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }],
};
