CREATE TABLE news_freeze_ref_sets(operation TEXT PRIMARY KEY);
CREATE TABLE news_freeze_refs(operation TEXT NOT NULL REFERENCES news_freeze_ref_sets(operation),source TEXT NOT NULL,event_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(operation,source,event_id,revision));
CREATE INDEX news_freeze_refs_event ON news_freeze_refs(source,event_id);
ALTER TABLE news_erasable ADD COLUMN domain TEXT;
CREATE INDEX news_erasable_domain ON news_erasable(domain,event_id);
CREATE TABLE news_domain_erasures(domain TEXT NOT NULL,event_id TEXT NOT NULL,reason TEXT NOT NULL,erased_at INTEGER NOT NULL,PRIMARY KEY(domain,event_id));
