CREATE TABLE IF NOT EXISTS news_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), stream TEXT NOT NULL, epoch TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, journal_floor INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0,
  last_available INTEGER NOT NULL DEFAULT 0, secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS news_heads (source TEXT NOT NULL, event_id TEXT NOT NULL, revision INTEGER NOT NULL, seq INTEGER NOT NULL,
  first_seen INTEGER NOT NULL, semantic TEXT NOT NULL, PRIMARY KEY(source,event_id));
CREATE TABLE IF NOT EXISTS news_events (seq INTEGER PRIMARY KEY, source TEXT NOT NULL, event_id TEXT NOT NULL, revision INTEGER NOT NULL,
  available INTEGER NOT NULL, published INTEGER, payload TEXT NOT NULL, rights TEXT NOT NULL, priority INTEGER NOT NULL, journal INTEGER NOT NULL DEFAULT 1,
  text_value TEXT, text_artifact TEXT, raw_value BLOB, raw_artifact TEXT, raw_digest TEXT, raw_size INTEGER NOT NULL,
  UNIQUE(source,event_id,revision));
CREATE INDEX IF NOT EXISTS news_events_time ON news_events(available,seq);
CREATE INDEX IF NOT EXISTS news_events_published ON news_events(published,seq);
CREATE TABLE IF NOT EXISTS news_members (seq INTEGER NOT NULL REFERENCES news_events(seq) ON DELETE CASCADE,
  channel TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(seq,channel,revision));
CREATE INDEX IF NOT EXISTS news_members_scope ON news_members(channel,revision,seq);
CREATE TABLE IF NOT EXISTS news_deliveries (fingerprint TEXT PRIMARY KEY, source TEXT NOT NULL,event_id TEXT NOT NULL, revision INTEGER NOT NULL,
  first_received INTEGER NOT NULL,last_received INTEGER NOT NULL, count INTEGER NOT NULL,raw_digest TEXT,adapter_version TEXT);
CREATE TABLE IF NOT EXISTS news_checkpoints (collector TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS news_freezes (operation TEXT PRIMARY KEY, request_hash TEXT NOT NULL, plan TEXT NOT NULL,
  file_rows BLOB, file_window BLOB, receipt TEXT);
CREATE TABLE IF NOT EXISTS news_window_observations (id INTEGER PRIMARY KEY, action TEXT NOT NULL, observed_at INTEGER NOT NULL,
  duration_ms REAL NOT NULL, status TEXT NOT NULL, channel_scope TEXT, query_hash TEXT,
  observed_count INTEGER, materialized_count INTEGER, trimmed_count INTEGER, error_code TEXT);
CREATE INDEX IF NOT EXISTS news_window_observations_range ON news_window_observations(observed_at,action);
