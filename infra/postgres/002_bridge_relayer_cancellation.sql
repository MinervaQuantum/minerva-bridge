-- Minerva bridge safety model: source-side settlement, destination expiry and
-- guardian-attested cancellation are recorded per message.
ALTER TABLE bridge_messages ADD COLUMN IF NOT EXISTS source_confirm_tx_hash TEXT;
ALTER TABLE bridge_messages ADD COLUMN IF NOT EXISTS expiry_tx_hash TEXT;
ALTER TABLE bridge_messages ADD COLUMN IF NOT EXISTS cancel_tx_hash TEXT;
