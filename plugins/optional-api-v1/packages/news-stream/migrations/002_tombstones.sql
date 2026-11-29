CREATE TABLE news_erasable(source TEXT NOT NULL,event_id TEXT NOT NULL,checked_at INTEGER NOT NULL,PRIMARY KEY(source,event_id));
CREATE INDEX news_erasable_due ON news_erasable(checked_at,source,event_id);
CREATE TABLE news_erasures(source TEXT NOT NULL,event_id TEXT NOT NULL,erased_at INTEGER NOT NULL,reason TEXT NOT NULL,audit_digest TEXT NOT NULL,PRIMARY KEY(source,event_id));
CREATE TABLE news_fetch_requests(operation TEXT PRIMARY KEY,request_hash TEXT NOT NULL);
