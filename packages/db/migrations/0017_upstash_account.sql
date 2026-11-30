ALTER TABLE connection_backfills ADD COLUMN after_resource TEXT;

-- Refresh persisted connections from the account inventory on their next scheduled collection.
UPDATE connections SET due_at = 0 WHERE provider_id = 'upstash';
