CREATE TABLE IF NOT EXISTS cleanup_runs (
  id INTEGER PRIMARY KEY,
  scheduled_at INTEGER NOT NULL UNIQUE,
  rows_written TEXT
);
