-- Up Migration
--
-- Link pessoal da pagina "PC do Escritorio": uma pessoa acorda/reinicia
-- exatamente UMA maquina. So o SHA-256 (hex) do token e guardado, nunca o
-- token. SEM FK pra machines de proposito: o re-key (machineRekeyWorker)
-- apaga a linha antiga de machines; FK com cascade apagaria o link. O
-- re-key migra machine_id desta tabela como as demais filhas sem FK.
CREATE TABLE IF NOT EXISTS self_service_links (
  id           BIGSERIAL PRIMARY KEY,
  label        TEXT NOT NULL,
  machine_id   TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_self_service_links_machine_id ON self_service_links (machine_id);

-- Down Migration
DROP TABLE IF EXISTS self_service_links;
