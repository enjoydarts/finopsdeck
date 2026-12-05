CREATE TABLE aws_s3_catalog_prices (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  quote TEXT CHECK (quote IS NULL OR (json_valid(quote) AND json_type(quote) = 'object')),
  observed_at TEXT,
  prior_quote TEXT CHECK (prior_quote IS NULL OR (json_valid(prior_quote) AND json_type(prior_quote) = 'object')),
  prior_observed_at TEXT,
  checked_at TEXT,
  etag TEXT,
  next_refresh_at INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  monitor_enabled INTEGER NOT NULL DEFAULT 0 CHECK (monitor_enabled IN (0, 1)),
  next_monitor_at INTEGER NOT NULL DEFAULT 0,
  monitor_generation INTEGER NOT NULL DEFAULT 0,
  refresh_error INTEGER NOT NULL DEFAULT 0 CHECK (refresh_error IN (0, 1)),
  CHECK ((quote IS NULL) = (observed_at IS NULL)),
  CHECK ((prior_quote IS NULL) = (prior_observed_at IS NULL)),
  CHECK (quote IS NOT NULL OR (prior_quote IS NULL AND checked_at IS NULL AND etag IS NULL))
);

INSERT INTO aws_s3_catalog_prices (id) VALUES (1);
