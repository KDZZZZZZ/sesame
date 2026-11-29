CREATE TABLE IF NOT EXISTS news_subscriptions (
  owner TEXT NOT NULL, consumer TEXT NOT NULL, id TEXT NOT NULL, spec TEXT NOT NULL,
  cursor TEXT NOT NULL, opened_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(owner,consumer,id)
);
CREATE TABLE IF NOT EXISTS news_inbox_deliveries (
  owner TEXT NOT NULL, consumer TEXT NOT NULL, receipt TEXT NOT NULL,
  source TEXT NOT NULL, event_id TEXT NOT NULL, revision INTEGER NOT NULL, seq INTEGER NOT NULL,
  available INTEGER NOT NULL, offered INTEGER, result TEXT, ack_at INTEGER,
  PRIMARY KEY(owner,consumer,receipt), UNIQUE(owner,consumer,source,event_id,revision)
);
CREATE INDEX IF NOT EXISTS news_inbox_pending ON news_inbox_deliveries(owner,consumer,result,seq);
CREATE TABLE IF NOT EXISTS news_inbox_matches (
  owner TEXT NOT NULL, consumer TEXT NOT NULL, receipt TEXT NOT NULL, subscription TEXT NOT NULL,
  channel_refs TEXT NOT NULL, priority INTEGER NOT NULL, ready_at INTEGER NOT NULL, expires_at INTEGER,
  PRIMARY KEY(owner,consumer,receipt,subscription),
  FOREIGN KEY(owner,consumer,receipt) REFERENCES news_inbox_deliveries(owner,consumer,receipt) ON DELETE CASCADE,
  FOREIGN KEY(owner,consumer,subscription) REFERENCES news_subscriptions(owner,consumer,id)
);
CREATE TABLE IF NOT EXISTS news_inbox_gaps (
  owner TEXT NOT NULL, consumer TEXT NOT NULL, subscription TEXT NOT NULL, start_seq TEXT NOT NULL,
  end_seq TEXT NOT NULL, detected INTEGER NOT NULL,
  PRIMARY KEY(owner,consumer,subscription,start_seq)
);
