ALTER TABLE connections ADD COLUMN collection_cursor TEXT;
ALTER TABLE connections ADD COLUMN collection_started_at TEXT;
ALTER TABLE connections ADD COLUMN resource_inventory_at TEXT;

CREATE TABLE collection_resources (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  name TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, resource_id)
);

CREATE INDEX collection_resources_by_name ON collection_resources (connection_id, name COLLATE NOCASE, resource_id);
