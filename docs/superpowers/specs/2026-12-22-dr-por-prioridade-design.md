# DR por prioridade — desenho técnico

Data: 22/12/2026. Status: **desenho em validação; execução não iniciada**.
Substitui o desenho de 30/06/2026 (`2026-06-30-bare-metal-recovery-design.md`), que dependia de o
Veeam Agent Free gravar direto no Azure Blob. A edição gratuita não faz isso.

## Objetivo
Voltar a operar no mesmo dia quando o PC mais importante de uma loja morre, com ferramenta gratuita
ou open source. Perda máxima: um dia de dados.

## Grupos (proposta)
| Prioridade | Máquinas | Proteção |
|---|---|---|
| 1 | BOH | Imagem completa diária: cópia na loja + cópia fora dela |
| 2 | Escritório e administrativo das lojas | Arquivos, diário |
| 3 | Terminais | Imagem padrão por modelo + reserva |
| 4 | Demais | Sem backup |

## Como funciona (grupo 1)
1. De madrugada, o Veeam Agent Free grava a imagem em pasta de outro PC da mesma loja.
   Usuário exclusivo do backup, sem uso no dia a dia.
2. Depois, o restic envia só os blocos novos ao repositório central. Criptografado (AES-256) e em modo
   append-only: a origem acrescenta, mas não apaga nem altera. Limpeza de histórico só no lado central.
3. Restauração: pendrive Veeam + PC ou disco reserva, lendo a cópia da loja; se a loja inteira se
   perder, usa a cópia central.

## Abordagens
| Opção | Prós | Contras |
|---|---|---|
| **A. Veeam Free + restic (proposta)** | Restaura rápido na loja; cópia central protegida contra exclusão | Duas ferramentas; configuração manual |
| B. UrBackup para tudo | Uma ferramenta, painel central, AGPL | Relato de Windows 11 restaurado que não inicia; volta depende do link |
| C. Serviço pago | Menos trabalho | Custo |

O piloto testa A. Se A falhar, testar B antes de qualquer opção paga.

## A medir no piloto
- Volume diário que o restic realmente envia: o Veeam altera o arquivo principal ao girar o histórico.
- Tempo de restauração a partir de cada cópia.
- Disco central: teste completo de superfície antes de usar.
- Contrato do Veeam Agent Free para uso interno, e licença do Aloha em outro hardware.

## Aprovado se
- 3 noites completas sem falha.
- Restauração primeiro em máquina virtual, depois em hardware real, sempre sem rede no primeiro boot:
  Windows inicia, programas abrem e a contagem de arquivos confere.
- Restauração funciona a partir da cópia local E da cópia central.
- Tentativa de apagar backup central a partir da origem é recusada.

O primeiro piloto não usa Aloha: antes do restante do grupo 1, repetir em UM BOH, com restauração.

## Fora do escopo
- Microsoft 365: outro problema, outra ferramenta.
- Código no Delirio Manager antes de o piloto passar.

## Depois do piloto
Trocar a aba DR atual do painel por leitura de status e alerta. Passa por `/qa-before-code`.
