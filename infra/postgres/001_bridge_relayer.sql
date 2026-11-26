CREATE TABLE IF NOT EXISTS bridge_messages (
  message_hash TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('minerva_to_sepolia', 'sepolia_to_minerva')),
  source_chain_id BIGINT NOT NULL,
  destination_chain_id BIGINT NOT NULL,
  source_tx_hash TEXT NOT NULL,
  encoded_source_tx_hash TEXT NOT NULL,
  source_block_hash TEXT,
  source_block_number BIGINT NOT NULL,
  source_log_index INTEGER,
  source_finalized BOOLEAN NOT NULL DEFAULT FALSE,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount NUMERIC(78, 0) NOT NULL,
  fee NUMERIC(78, 0) NOT NULL,
  nonce NUMERIC(78, 0) NOT NULL,
  deadline BIGINT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  destination_tx_hash TEXT,
  error TEXT,
  first_observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bridge_messages_status_idx ON bridge_messages (status);
CREATE INDEX IF NOT EXISTS bridge_messages_source_idx ON bridge_messages (source_chain_id, source_block_number);
CREATE INDEX IF NOT EXISTS bridge_messages_sender_idx ON bridge_messages (sender);
CREATE INDEX IF NOT EXISTS bridge_messages_recipient_idx ON bridge_messages (recipient);

CREATE TABLE IF NOT EXISTS bridge_scanner_cursors (
  cursor_key TEXT PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  contract_address TEXT NOT NULL,
  event_name TEXT NOT NULL,
  last_scanned_block BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bridge_chain_heads (
  chain_id BIGINT PRIMARY KEY,
  latest_block BIGINT NOT NULL,
  finalized_block BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bridge_relayer_jobs (
  job_id BIGSERIAL PRIMARY KEY,
  message_hash TEXT NOT NULL REFERENCES bridge_messages (message_hash) ON DELETE CASCADE,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (message_hash, job_type)
);
