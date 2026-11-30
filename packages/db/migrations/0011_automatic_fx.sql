CREATE TABLE fx_ecb_days (
  rate_date TEXT PRIMARY KEY CHECK (length(rate_date) = 10),
  rates TEXT NOT NULL CHECK (json_valid(rates) AND json_type(rates) = 'object')
);

CREATE TABLE fx_ecb_refresh (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_at INTEGER NOT NULL
);
