-- Up Migration
--
-- Selo "IPBan OK/OFF" no card da máquina. O agent (>= 1.10.10) manda no
-- heartbeat o estado dos serviços Windows "IPBan" e "IPBanCompanion" (produto
-- IPBan SaaS, separado do Delirio Manager -- aqui só se exibe o estado).
--   ipban_status: 'ok' (os 2 rodando) | 'off' (instalado, algum parado) |
--                 'absent' (não instalado) | NULL (agent antigo, nunca reportou)
--   ipban_detail: texto curto pro tooltip, ex. "IPBan: running, Companion: stopped"
-- Só ADD COLUMN nullable: não reescreve a tabela nem toca dado existente.
-- lock_timeout: o ALTER pede ACCESS EXCLUSIVE em machines; se alguma
-- transação longa segurar a tabela, falha em 3s (pode rodar de novo) em vez
-- de enfileirar e travar todos os heartbeats atrás dele.
SET LOCAL lock_timeout = '3s';
ALTER TABLE machines ADD COLUMN IF NOT EXISTS ipban_status TEXT;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS ipban_detail TEXT;

-- Down Migration
ALTER TABLE machines DROP COLUMN IF EXISTS ipban_detail;
ALTER TABLE machines DROP COLUMN IF EXISTS ipban_status;
