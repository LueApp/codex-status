PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, login TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id, expires_at);
CREATE TABLE IF NOT EXISTS oauth_states (hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pairings (
 id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, poll_hash TEXT NOT NULL,
 device_id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, agent_hash TEXT NOT NULL,
 user_id TEXT REFERENCES users(id), status TEXT NOT NULL CHECK(status IN ('pending','claimed','approved')),
 expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pairings_expiry ON pairings(expires_at);
CREATE TABLE IF NOT EXISTS devices (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
 agent_hash TEXT NOT NULL, pairing_id TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL,
 revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS devices_owner ON devices(owner_id, revoked_at);
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rates_expiry ON rate_limits(expires_at);
