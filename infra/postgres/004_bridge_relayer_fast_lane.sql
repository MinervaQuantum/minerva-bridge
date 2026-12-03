-- Fast lane: which finality path authorised a release, and whether the source block has since
-- become fully final (fast releases count as exposure until it has).
ALTER TABLE bridge_messages ADD COLUMN IF NOT EXISTS lane TEXT CHECK (lane IN ('fast', 'final'));
ALTER TABLE bridge_messages ADD COLUMN IF NOT EXISTS source_fully_final BOOLEAN;
