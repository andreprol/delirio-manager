# Instalador PC do Escritório

Instalador Windows (Go) que a pessoa executa com duplo clique no PC de casa: instala o agente
Delirio (serviço `DelirioAgent`) e cria o atalho "PC do Escritório" na área de trabalho pública,
apontando para o link pessoal dela. Só usa caixas de mensagem do Windows.

Gerar o .exe (o link pessoal é embutido no build; nunca commitar o link nem `dist/`):

```powershell
.\build.ps1 -LinkUrl "https://<servidor>/meu-pc/#t=<token>"
```

Sem `-LinkUrl`, o script pergunta o link com `Read-Host` (o token não fica no histórico do PSReadLine; prefira assim).
O instalador também confere o sha256 do agente baixado contra `/api/update/version` antes de parar o agente antigo.

Saída: `dist\Instalar-PC-Kione.exe`. Rodar duas vezes é seguro (agente reinstalado, atalho sobrescrito).
Testes: `go test ./... && go vet ./...`.
