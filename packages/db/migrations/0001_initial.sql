CREATE TABLE admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_hash TEXT NOT NULL,
  canonical_origin TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('en','ja','zh-CN','zh-TW','es','it','fr','de','ko','pt')),
  time_zone TEXT NOT NULL,
  display_currency TEXT NOT NULL CHECK (length(display_currency) = 3),
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admin(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 1)
);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','connected','partial','paused')),
  generation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_collected_at TEXT,
  last_error TEXT,
  due_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_token TEXT,
  processing_until INTEGER,
  last_attempt_at INTEGER
);
CREATE INDEX connections_due ON connections(due_at) WHERE status <> 'paused';

CREATE TABLE credentials (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  encrypted TEXT NOT NULL
);

CREATE TABLE observations (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('api','fixture')),
  quality TEXT NOT NULL,
  coverage TEXT NOT NULL,
  completeness TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  provider_updated_at TEXT,
  reset_at TEXT,
  PRIMARY KEY (connection_id, resource_id, metric_id, currency, observed_at)
);
CREATE INDEX observations_recent ON observations(observed_at DESC);

CREATE TABLE metric_current (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('api','fixture')),
  quality TEXT NOT NULL,
  coverage TEXT NOT NULL,
  completeness TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  provider_updated_at TEXT,
  reset_at TEXT,
  PRIMARY KEY (connection_id, resource_id, metric_id, currency)
);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('connection_failed','low_balance','no_data')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE UNIQUE INDEX open_alert ON alerts(connection_id, kind) WHERE resolved_at IS NULL;

CREATE TABLE queue_budget (
  day TEXT PRIMARY KEY,
  reserved_operations INTEGER NOT NULL CHECK (reserved_operations >= 0)
);

CREATE TABLE access_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('read')),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
