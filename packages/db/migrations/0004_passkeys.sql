CREATE TABLE passkey_accounts (
  admin_id INTEGER PRIMARY KEY REFERENCES admin(id) ON DELETE CASCADE,
  user_handle TEXT NOT NULL UNIQUE
);

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES passkey_accounts(admin_id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL
);

CREATE TABLE passkey_challenges (
  flow TEXT NOT NULL CHECK (flow IN ('login', 'register')),
  binding_hash TEXT NOT NULL,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL,
  label TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (flow, binding_hash)
);
CREATE INDEX passkey_challenges_expiry ON passkey_challenges(expires_at);
