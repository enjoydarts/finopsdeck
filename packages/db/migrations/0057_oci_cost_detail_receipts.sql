CREATE TABLE oci_cost_detail_receipts (
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  details TEXT CHECK (details IS NULL OR (json_valid(details) AND json_type(details) = 'array')),
  PRIMARY KEY (connection_id, source_record_key),
  FOREIGN KEY (connection_id, source_record_key) REFERENCES cost_records(connection_id, source_record_key) ON DELETE CASCADE
);
