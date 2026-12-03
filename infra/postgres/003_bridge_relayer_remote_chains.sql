-- Remote-chain directions (robinhood_testnet_to_minerva, minerva_to_robinhood, ...) replaced the
-- Sepolia-only pair. Any `<chain>_to_<chain>` direction key is valid; bridge-config owns the list.
ALTER TABLE bridge_messages DROP CONSTRAINT IF EXISTS bridge_messages_direction_check;
ALTER TABLE bridge_messages ADD CONSTRAINT bridge_messages_direction_check
  CHECK (direction ~ '^[a-z0-9_]+_to_[a-z0-9_]+$');
