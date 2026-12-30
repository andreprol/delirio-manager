# Todas as portas USB param: serviços desativados pelo msconfig (30/12/2026)

**Sintoma:** teclado, mouse e outros dispositivos USB param em TODAS as portas ao mesmo tempo, e
parece defeito da placa-mãe. No mesmo PC: antivírus parado, WMI e log de eventos sem responder,
temperatura da CPU sem leitura no dashboard. O agent continua online e aceita comandos.

**Causa raiz:** alguém usou o `msconfig` (aba Serviços, "Desativar tudo", ou Inicialização
seletiva) e desativou 237 serviços do Windows, entre eles o `DeviceInstall`, que instala
dispositivo novo. As portas estavam boas: o mesmo receptor tinha sido reconhecido em 7 delas.

**Por que engana:** o defeito apareceu 7 dias depois da mudança. Com a Inicialização Rápida,
"Desligar" e ligar de novo mantém os serviços como estavam; só "Reiniciar" aplica a mudança.
Por isso ninguém liga uma coisa à outra. Perguntar "o que mudou ontem?" não basta.

**Diagnóstico** (PowerShell, no PC que tem o admin secret; só leitura):

    cd F:\RichClub\deploy
    .\diag-usb.ps1 -Hostname PC-EXEMPLO
    .\restaurar-servicos-msconfig.ps1 -Hostname PC-EXEMPLO

O segundo comando, sem `-Acao`, só mostra. `FALTA RELIGAR` maior que zero confirma a causa. O
valor original de cada serviço fica em `HKLM\SOFTWARE\Microsoft\Shared Tools\MSConfig\services`.

**Fix:**

1. `.\restaurar-servicos-msconfig.ps1 -Hostname PC-EXEMPLO -Acao Aplicar`. Devolve só o que o
   msconfig desativou, com o valor original, e anota tudo para o `-Acao Desfazer`.
2. **Reiniciar** o PC. Desligar e ligar não resolve.
3. Rodar de novo sem `-Acao`: tem que dar `FALTA RELIGAR: 0`.
4. Pedir para quem usa o PC testar o teclado. O antivírus leva alguns minutos para subir.

Quem estiver na frente do PC pode fazer o mesmo em `msconfig` > Geral > Inicialização normal >
Reiniciar. Aqui isso foi pedido e não pegou; o script resolveu (208 de 208 serviços religados).

**Conferir depois do reinício:** voltam também coisas que estavam escondidas. Neste caso a
temperatura da CPU voltou a ser lida e marcava 100°C, e surgiu um segundo endereço de rede. O PC
perdeu contato com o servidor cerca de 14 minutos depois de ligar; quem usa relatou internet
instável, mas a causa dessa queda não foi confirmada.

**Regra pra diagnóstico:** todas as portas USB paradas ao mesmo tempo, com o PC ligando
normalmente, é software até prova em contrário. Olhar serviços desativados antes de trocar peça.
**Não confundir** com um único dispositivo ou uma única porta sem funcionar.
