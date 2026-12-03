CREATE TABLE openrouter_catalog_refresh (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_at INTEGER NOT NULL,
  lease TEXT
);

INSERT INTO openrouter_catalog_refresh (id, next_at) VALUES (1, 0);

CREATE TABLE openrouter_catalog_prices (
  model TEXT PRIMARY KEY,
  quote TEXT NOT NULL CHECK (json_valid(quote) AND json_type(quote) = 'array' AND json_array_length(quote) = 3),
  observed_at TEXT NOT NULL,
  prior_quote TEXT CHECK (prior_quote IS NULL OR (
    json_valid(prior_quote) AND json_type(prior_quote) = 'array' AND json_array_length(prior_quote) = 3
  )),
  prior_observed_at TEXT,
  CHECK ((prior_quote IS NULL) = (prior_observed_at IS NULL))
) WITHOUT ROWID;
