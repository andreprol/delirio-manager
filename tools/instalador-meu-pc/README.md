# Instalador PC do Escritório

Instalador Windows (Go) que a pessoa executa com duplo clique no PC de casa: instala o agente
Delirio (serviço `DelirioAgent`) e cria o atalho "PC do Escritório" na área de trabalho pública,
apontando para o link pessoal dela. Só usa caixas de mensagem do Windows.

Gerar o .exe (o link pessoal é embutido no build; nunca commitar o link nem `dist/`):

```powershell
.\build.ps1 -LinkUrl "https://<servidor>/meu-pc/#t=<token>"
```

Só o agente, sem link nem atalho (ex.: PC de casa que só precisa entrar no Delirio Manager):

```powershell
.\build.ps1 -SoAgente -Saida "Instalar-Bruno-Casa.exe"
```

O instalador para antes de instalar se já existir um cadastro com o mesmo nome no servidor (que casa PC
novo pelo hostname e juntaria os dois). Se for outro PC, renomeie um deles. Se for este mesmo PC depois
de formatado, instale pelo `/install.ps1`, que mantém o cadastro antigo.

Sem `-LinkUrl`, o script pergunta o link com `Read-Host` (o token não fica no histórico do PSReadLine; prefira assim).
O instalador também confere o sha256 do agente baixado contra `/api/update/version` antes de parar o agente antigo.

Saída: `dist\<Saida>` (padrão `Instalar-PC-Kione.exe`). Rodar duas vezes é seguro (agente reinstalado, atalho sobrescrito).
Testes: `go test ./... && go vet ./...`.
