CREATE TABLE IF NOT EXISTS previews (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  origin TEXT NOT NULL,
  initial_path TEXT NOT NULL,
  bootstrap_hash TEXT,
  bootstrap_expires_at INTEGER NOT NULL,
  cookie_hash TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS previews_expiry ON previews(expires_at);
CREATE INDEX IF NOT EXISTS previews_session ON previews(session_hash);
