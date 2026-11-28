# Base de conhecimento de incidentes

Um arquivo por padrão de falha já visto em produção no Delirio Manager. O agente de vigilância
(`watchdog/`) lê estes arquivos ao vivo (GitHub API) a cada diagnóstico de IA — nunca editar
esperando que o deploy da Function precise rodar de novo, o conteúdo é sempre atual.

Toda vez que um incidente novo é corrigido de verdade numa sessão de desenvolvimento, a correção
deve virar uma entrada nova aqui.
