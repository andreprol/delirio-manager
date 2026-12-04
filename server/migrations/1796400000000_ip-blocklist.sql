-- Up Migration
--
-- Módulo "Bloqueio de IPs" (Delirio Manager) — cache/auditoria do que a
-- aplicação aplicou no alias "block_range" de cada pfSense. A fonte de
-- verdade continua sendo o próprio pfSense (lido ao vivo pela UI); esta
-- tabela existe pra listar rápido sem bater nos 10 firewalls a cada tela e
-- pra manter histórico de quem/quando bloqueou.
CREATE TABLE IF NOT EXISTS blocked_ips (
  id          BIGSERIAL PRIMARY KEY,
  ip          TEXT NOT NULL,
  store_key   TEXT NOT NULL,
  store_name  TEXT NOT NULL,
  reason      TEXT,
  blocked_by  TEXT,
  blocked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ip, store_key)
);

CREATE INDEX IF NOT EXISTS idx_blocked_ips_ip        ON blocked_ips (ip);
CREATE INDEX IF NOT EXISTS idx_blocked_ips_store_key ON blocked_ips (store_key);

-- Down Migration
DROP TABLE IF EXISTS blocked_ips;
