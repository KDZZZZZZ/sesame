import { canonical, digest, NewsError } from './connectors/registry.js';

// A multi-selector HTTP connector shares a request budget. Each selected endpoint keeps its own read position.
export class SelectorPolls {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS news_selector_reads (
      collector TEXT NOT NULL, scope TEXT NOT NULL, selector TEXT NOT NULL, checkpoint TEXT,
      next_at INTEGER NOT NULL DEFAULT 0, attempted_at INTEGER, successful_at INTEGER,
      failures INTEGER NOT NULL DEFAULT 0, error TEXT, has_gap INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(collector,scope,selector)
    )`);
  }

  next(def, channels, legacyCheckpoint) {
    const groups = new Map();
    for (const channel of channels) {
      const key = canonical(channel.spec.selector);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(channel);
    }
    if (groups.size < 2) return null;
    const keys = [def.ref.id, digest(def.spec.channelRefs)];
    const first = this.db.prepare('SELECT * FROM news_selector_reads WHERE collector=? AND scope=? ORDER BY next_at,selector LIMIT 1');
    let state = first.get(...keys);
    if (!state) {
      const put = this.db.prepare('INSERT INTO news_selector_reads(collector,scope,selector,checkpoint) VALUES(?,?,?,?)');
      const checkpoint = legacyCheckpoint == null ? null : JSON.stringify(legacyCheckpoint);
      for (const key of groups.keys()) put.run(...keys,key,checkpoint);
      state = first.get(...keys);
    }
    return {channels:groups.get(state.selector), keys:[...keys,state.selector], state,
      checkpoint:state.checkpoint === null ? null : JSON.parse(state.checkpoint)};
  }

  success(part, now, nextAt, checkpoint, gap) {
    this.db.prepare(`UPDATE news_selector_reads SET checkpoint=?,next_at=?,attempted_at=?,successful_at=?,
      error=NULL,failures=0,has_gap=MAX(has_gap,?) WHERE collector=? AND scope=? AND selector=?`)
      .run(JSON.stringify(checkpoint ?? null),nextAt,now,now,gap ? 1 : 0,...part.keys);
  }

  failure(part, now, nextAt, issue) {
    this.db.prepare(`UPDATE news_selector_reads SET next_at=?,attempted_at=?,failures=failures+1,error=?
      WHERE collector=? AND scope=? AND selector=?`).run(nextAt,now,JSON.stringify(issue),...part.keys);
  }

  runtime(def, base, channel) {
    if (!base || def.spec.channelRefs.length < 2 || def.desiredState !== 'running' || base.observedState === 'unknown') return base;
    const keys = [def.ref.id,digest(def.spec.channelRefs)];
    if (!channel) {
      const failing = this.db.prepare('SELECT error FROM news_selector_reads WHERE collector=? AND scope=? AND error IS NOT NULL LIMIT 1').get(...keys);
      return failing ? {...base,observedState:'degraded',blockers:[...base.blockers,JSON.parse(failing.error)]} : base;
    }
    const row = this.db.prepare('SELECT * FROM news_selector_reads WHERE collector=? AND scope=? AND selector=?')
      .get(...keys,canonical(channel.spec.selector));
    if (!row) return base;
    const blockers = row.error ? [JSON.parse(row.error)] : [];
    if (row.has_gap) blockers.push(new NewsError('HISTORY_UNAVAILABLE','This channel had disjoint upstream windows.').detail);
    return {...base,observedState:row.error ? 'backing_off' : row.successful_at === null ? 'starting' : 'running',
      observedAt:row.attempted_at ?? base.observedAt, lastSuccessfulReadAt:row.successful_at,heartbeatAt:row.successful_at,
      nextAttemptAt:row.next_at || null,blockers};
  }
}
