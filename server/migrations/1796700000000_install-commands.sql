-- Up Migration
--
-- Janela "Comandos de instalação" do dashboard. O texto dos comandos mora só
-- aqui: o repositório é público e eles não podem ir para o código (pedido do
-- André, 30/12/2026). Uma linha por comando; a lista de chaves válidas fica em
-- routes/installCommands.js. Tabela nova: não toca em nada que já existe.
CREATE TABLE IF NOT EXISTS install_commands (
  key        TEXT PRIMARY KEY,
  command    TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE IF EXISTS install_commands;
