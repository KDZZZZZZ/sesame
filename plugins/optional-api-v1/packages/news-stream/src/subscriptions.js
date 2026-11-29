import { canonical, check, digest, eventRef, refKey, refs } from './normalize.js';
import { matchesNewsFilter, normalizeFilter } from './window.js';

const SCAN = 256;
const MAX_GAPS = 100;
const actions = {subscribe:['subscription_id','channel_refs','priority','filter','start','coalesce_ms','max_age_ms'],
  read:['limit'],ack:['delivery_ids','result_id'],unsubscribe:['subscription_id'],status:['after_seq','limit']};
const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
const bounded = (value,min,max) => Number.isSafeInteger(value) && value >= min && value <= max;
const pairs = (a,b) => {
  const requested = new Set(b.map(refKey));
  return a.filter(ref => requested.has(refKey(ref)));
};

export class NewsSubscriptions {
  constructor({store,catalog,clock = store.clock}) { Object.assign(this,{store,catalog,clock,db:store.db}); }

  execute(input,signal,execution,hostContext = {}) {
    const now = this.clock(), action = input?.action;
    try {
      signal?.throwIfAborted();
      check(Object.hasOwn(actions,action) && id(input.consumer_id) &&
        Object.keys(input).every(key => ['action','consumer_id',...actions[action]].includes(key)), 'INVALID_ARGUMENT','Invalid inbox request.');
      const caller = execution?.provenance?.caller, agent = execution?.provenance?.agent;
      const session = hostContext.ownerSessionId ?? caller?.sessionId ?? agent?.sessionId ?? hostContext.sessionId;
      check(id(session),'PERMISSION_DENIED','A trusted owner session is required for a durable inbox.');
      const owner = digest(['news-inbox',caller?.pluginId ?? 'agent',session]);
      const scope = [owner,input.consumer_id];
      const result = this.store.transaction(() => {
        let extra = {};
        if (action === 'subscribe') this.subscribe(scope,input,now);
        if (action === 'unsubscribe') {
          check(id(input.subscription_id),'INVALID_ARGUMENT','Missing subscription id.');
          const change = this.db.prepare('UPDATE news_subscriptions SET active=0 WHERE owner=? AND consumer=? AND id=?')
            .run(...scope,input.subscription_id);
          check(change.changes,'NOT_FOUND','Unknown subscription.');
        }
        const subs = this.list(scope);
        if (action === 'ack') extra = this.ack(scope,input,now);
        if (action === 'status') extra=this.history(scope,input,now);
        if (action === 'read') {
          const limit = input.limit ?? 32;
          check(bounded(limit,1,200),'INVALID_LIMIT','Read limit must be between 1 and 200.');
          for (const sub of subs.filter(sub => sub.active)) {
            signal?.throwIfAborted();
            this.catalog.resolveAccess(sub.spec.channelRefs,'readStored');
            this.scan(scope,sub,now);
          }
          extra.items = this.offer(scope,subs,limit,now);
        }
        return {...this.summary(scope,subs,now),...extra};
      });
      return {status:'ok',action,observedAt:now,data:result,errors:[]};
    } catch (err) {
      signal?.throwIfAborted();
      return {status:'blocked',action:action || 'invalid',observedAt:now,data:null,errors:[{code:err.code ?? 'INBOX_FAILED',
        message:err.message,retryable:err.retryable === true || err.code === 'SQLITE_BUSY',fieldErrors:[],nextAction:null,evidenceRefs:[]}]};
    }
  }

  list(scope) {
    return this.db.prepare('SELECT id,spec,cursor,active,opened_at FROM news_subscriptions WHERE owner=? AND consumer=? ORDER BY id')
      .all(...scope).map(row => ({...row,spec:JSON.parse(row.spec),cursor:JSON.parse(row.cursor)}));
  }

  subscribe(scope,input,now) {
    check(id(input.subscription_id),'INVALID_ARGUMENT','Missing subscription id.');
    const channelRefs = refs(input.channel_refs);
    this.catalog.resolveAccess(channelRefs,'readStored');
    const {classificationLabels=[],ingestModes=[],...standard}=input.filter ?? {};
    check(Array.isArray(classificationLabels) && classificationLabels.length<=256 && classificationLabels.every(id) &&
      Array.isArray(ingestModes) && ingestModes.every(mode=>['live','backfill'].includes(mode)),'INVALID_FILTER','Invalid classification or ingestion filter.');
    const spec = {channelRefs,classificationLabels:[...new Set(classificationLabels)].sort(),ingestModes:[...new Set(ingestModes)].sort(),filter:normalizeFilter(standard),priority:input.priority ?? 0,coalesce:input.coalesce_ms ?? 0,
      maxAge:input.max_age_ms ?? null,start:input.start ?? 'now'};
    check(bounded(spec.priority,-1000,1000) && bounded(spec.coalesce,0,86400000) &&
      (spec.maxAge === null || bounded(spec.maxAge,1,31536000000)) && ['now','retained'].includes(spec.start),
    'INVALID_ARGUMENT','Invalid subscription scheduling limits.');
    const prev = this.db.prepare('SELECT spec,active FROM news_subscriptions WHERE owner=? AND consumer=? AND id=?').get(...scope,input.subscription_id);
    if (prev) {
      check(prev.active && prev.spec === canonical(spec),'IDEMPOTENCY_CONFLICT','This subscription id is already bound. Use a new id to change scope.');
      return;
    }
    check(this.list(scope).filter(sub => sub.active).length < 64,'RESOURCE_EXHAUSTED','At most 64 active subscriptions per consumer.');
    const cursor = this.store.barrier();
    if (spec.start === 'retained') cursor.seq = this.db.prepare('SELECT CAST(journal_floor AS TEXT) AS floor FROM news_state').get().floor;
    this.db.prepare('INSERT INTO news_subscriptions(owner,consumer,id,spec,cursor,opened_at) VALUES(?,?,?,?,?,?)')
      .run(...scope,input.subscription_id,canonical(spec),JSON.stringify(cursor),now);
  }

  scan(scope,sub,now) {
    const head = this.store.barrier();
    const floor = this.db.prepare('SELECT CAST(journal_floor AS TEXT) AS floor FROM news_state').get().floor;
    check(sub.cursor.streamId === head.streamId && sub.cursor.epoch === head.epoch,'CURSOR_MISMATCH','Subscription journal identity changed.');
    if (BigInt(sub.cursor.seq) < BigInt(floor)) {
      this.db.prepare('INSERT OR IGNORE INTO news_inbox_gaps VALUES(?,?,?,?,?,?)').run(...scope,sub.id,sub.cursor.seq,floor,now);
      sub.cursor = {...head,seq:floor};
    }
    const events = this.store.scanJournal(sub.cursor,SCAN);
    const delivery = this.db.prepare('INSERT OR IGNORE INTO news_inbox_deliveries(owner,consumer,receipt,source,event_id,revision,seq,available) VALUES(?,?,?,?,?,?,?,?)');
    const match = this.db.prepare('INSERT OR IGNORE INTO news_inbox_matches VALUES(?,?,?,?,?,?,?,?)');
    for (const event of events) {
      const channelRefs = pairs(event.channelRefs,sub.spec.channelRefs);
      if (!channelRefs.length || !matchesNewsFilter(event,sub.spec.filter) ||
        sub.spec.ingestModes?.length && !sub.spec.ingestModes.includes(event.ingestMode) ||
        sub.spec.classificationLabels?.length && !event.classifications?.some(c=>c.availableAt<=now && sub.spec.classificationLabels.includes(c.label))) continue;
      const receipt = digest([...scope,head.streamId,head.epoch,eventRef(event)]);
      delivery.run(...scope,receipt,event.sourceId,event.eventId,event.revision,BigInt(event.logPosition.seq),event.availableAt);
      const delay=sub.spec.coalesce,ready=delay?(Math.floor(event.availableAt/delay)+1)*delay:event.availableAt;
      match.run(...scope,receipt,sub.id,JSON.stringify(channelRefs),sub.spec.priority,ready,
        sub.spec.maxAge === null ? null : event.availableAt+sub.spec.maxAge);
    }
    sub.cursor = events.length === SCAN ? events.at(-1).logPosition : head;
    this.db.prepare('UPDATE news_subscriptions SET cursor=? WHERE owner=? AND consumer=? AND id=?').run(JSON.stringify(sub.cursor),...scope,sub.id);
  }

  offer(scope,subs,limit,now) {
    const active = subs.filter(sub => sub.active);
    if (!active.length) return [];
    // Wait until overlapping subscriptions have considered the same revision before offering it.
    const through = active.reduce((min,sub) => BigInt(sub.cursor.seq) < min ? BigInt(sub.cursor.seq) : min,BigInt(this.store.barrier().seq));
    const rows = this.db.prepare(`SELECT d.receipt,d.source,d.event_id,d.revision,CAST(d.seq AS TEXT) AS sequence,d.available,
      MIN(9007199254740991,MAX(-9007199254740991,MAX(m.priority)+e.priority)) AS priority FROM news_inbox_deliveries d JOIN news_inbox_matches m USING(owner,consumer,receipt)
      JOIN news_subscriptions s ON s.owner=m.owner AND s.consumer=m.consumer AND s.id=m.subscription AND s.active=1
      JOIN news_events e ON e.seq=d.seq WHERE d.owner=? AND d.consumer=? AND d.result IS NULL AND d.seq<=? AND (m.expires_at IS NULL OR m.expires_at>?)
      GROUP BY d.receipt HAVING MIN(m.ready_at)<=? ORDER BY (d.offered IS NOT NULL AND d.offered>?),priority DESC,(d.offered IS NOT NULL),d.offered,d.seq LIMIT ?`).all(...scope,through,now,now,now-1000,limit);
    const details = this.db.prepare(`SELECT m.subscription,m.channel_refs FROM news_inbox_matches m JOIN news_subscriptions s ON
      s.owner=m.owner AND s.consumer=m.consumer AND s.id=m.subscription WHERE m.owner=? AND m.consumer=? AND m.receipt=? AND s.active=1
      AND (m.expires_at IS NULL OR m.expires_at>?) ORDER BY m.subscription`);
    const offered = this.db.prepare('UPDATE news_inbox_deliveries SET offered=? WHERE owner=? AND consumer=? AND receipt=?');
    return rows.map(row => {
      const matches = details.all(...scope,row.receipt,now);
      const channels = [...new Map(matches.flatMap(match => JSON.parse(match.channel_refs)).map(ref => [refKey(ref),ref])).values()];
      this.catalog.resolveAccess(channels,'readStored');
      offered.run(now,...scope,row.receipt);
      return {deliveryId:row.receipt,sourceId:row.source,eventId:row.event_id,revision:row.revision,availableAt:row.available,
        journalPosition:{...active[0].cursor,seq:row.sequence},channelRefs:channels,subscriptionIds:matches.map(match => match.subscription),priority:row.priority};
    });
  }

  ack(scope,input,now) {
    const ids = input.delivery_ids;
    check(id(input.result_id) && Array.isArray(ids) && bounded(ids.length,1,200) && ids.every(id) && new Set(ids).size === ids.length,
      'INVALID_ARGUMENT','Acknowledgement needs distinct delivery ids and a persisted result id.');
    for (const receipt of ids) {
      const entry = this.db.prepare('SELECT offered,result FROM news_inbox_deliveries WHERE owner=? AND consumer=? AND receipt=?').get(...scope,receipt);
      check(entry?.offered != null,'NOT_DELIVERED','The delivery was never offered to this consumer.');
      check(entry.result == null || entry.result === input.result_id,'IDEMPOTENCY_CONFLICT','The delivery already has a different result.');
      if (entry.result == null) this.db.prepare('UPDATE news_inbox_deliveries SET result=?,ack_at=? WHERE owner=? AND consumer=? AND receipt=?')
        .run(input.result_id,now,...scope,receipt);
    }
    return {acknowledged:ids,resultId:input.result_id};
  }

  history(scope,input,now) {
    const after=input.after_seq ?? '0', limit=input.limit ?? 50;
    check(typeof after==='string' && /^(0|[1-9][0-9]{0,18})$/.test(after) && BigInt(after)<=9223372036854775807n &&
      bounded(limit,1,200),'INVALID_ARGUMENT','History requires a valid sequence and a limit between 1 and 200.');
    const rows=this.db.prepare(`SELECT d.receipt AS deliveryId,CAST(d.seq AS TEXT) AS seq,d.result AS resultId,
      CASE WHEN d.result IS NOT NULL THEN 'acknowledged' WHEN EXISTS(SELECT 1 FROM news_events e WHERE e.seq=d.seq)
      AND EXISTS(SELECT 1 FROM news_inbox_matches m JOIN news_subscriptions s ON s.owner=m.owner AND s.consumer=m.consumer AND s.id=m.subscription
      WHERE m.owner=d.owner AND m.consumer=d.consumer AND m.receipt=d.receipt AND s.active=1 AND (m.expires_at IS NULL OR m.expires_at>?))
      THEN 'outstanding' ELSE 'expired' END AS state FROM news_inbox_deliveries d
      WHERE d.owner=? AND d.consumer=? AND d.seq>? ORDER BY d.seq LIMIT ?`).all(now,...scope,BigInt(after),limit+1);
    return {history:rows.slice(0,limit),nextAfterSeq:rows.length>limit ? rows[limit-1].seq : null};
  }

  summary(scope,subs,now) {
    const active = subs.filter(sub => sub.active);
    const counts = this.db.prepare(`WITH rows AS (SELECT d.result, EXISTS(SELECT 1 FROM news_inbox_matches m JOIN news_subscriptions s ON
      s.owner=m.owner AND s.consumer=m.consumer AND s.id=m.subscription WHERE m.owner=d.owner AND m.consumer=d.consumer AND m.receipt=d.receipt
      AND s.active=1 AND (m.expires_at IS NULL OR m.expires_at>?)) AND EXISTS(SELECT 1 FROM news_events e WHERE e.seq=d.seq) AS valid
      FROM news_inbox_deliveries d WHERE d.owner=? AND d.consumer=?)
      SELECT COUNT(result) AS acknowledged,COUNT(*) FILTER (WHERE result IS NULL AND valid) AS outstanding,
      COUNT(*) FILTER (WHERE result IS NULL AND NOT valid) AS expired FROM rows`).get(now,...scope);
    const gaps = this.db.prepare(`SELECT subscription AS subscriptionId,start_seq AS startSeq,end_seq AS endSeq
      FROM news_inbox_gaps WHERE owner=? AND consumer=? ORDER BY detected DESC LIMIT ?`).all(...scope,MAX_GAPS+1)
      .map(gap => ({...gap,kind:'retention',state:'expired'}));
    const query = this.db.prepare(`SELECT g.collector_id AS source,g.state,g.start_at AS startAt,g.end_at AS endAt FROM news_collection_gaps g
      JOIN news_definitions d ON d.kind='collector' AND d.id=g.collector_id AND d.revision=g.revision
      WHERE (g.end_at>=? OR g.state='pending') AND EXISTS (SELECT 1 FROM json_each(d.value,'$.spec.channelRefs') c JOIN json_each(?) s
      ON json_extract(c.value,'$.id')=json_extract(s.value,'$.id') AND json_extract(c.value,'$.revision')=json_extract(s.value,'$.revision'))
      ORDER BY g.start_at DESC LIMIT ?`);
    let observed = active.length > 0;
    for (const sub of active) {
      if (gaps.length <= MAX_GAPS) gaps.push(...query.all(sub.spec.start === 'retained' ? 0 : sub.opened_at,
        JSON.stringify(sub.spec.channelRefs),MAX_GAPS+1-gaps.length).map(gap => ({...gap,kind:'collection',subscriptionId:sub.id})));
      const collectors = this.catalog.covering(sub.spec.channelRefs).filter(def =>
        def.desiredState === 'running' && this.catalog.runtime(def)?.observedState === 'running');
      observed &&= sub.spec.channelRefs.every(ref => collectors.some(def => pairs([ref],def.spec.channelRefs).length));
    }
    const head = this.store.barrier();
    const unfinished=this.db.prepare(`SELECT CAST(MIN(d.seq) AS TEXT) AS seq FROM news_inbox_matches m JOIN news_inbox_deliveries d
      USING(owner,consumer,receipt) JOIN news_events e ON e.seq=d.seq WHERE m.owner=? AND m.consumer=? AND m.subscription=?
      AND d.result IS NULL AND (m.expires_at IS NULL OR m.expires_at>?)`);
    return {consumerId:scope[1],subscriptions:subs.map(sub => {
      const first=sub.active && unfinished.get(...scope,sub.id,now).seq;
      return {subscriptionId:sub.id,active:Boolean(sub.active),through:sub.cursor,settledThrough:{...sub.cursor,
        seq:first ? String(BigInt(first)-1n) : sub.cursor.seq},channelRefs:sub.spec.channelRefs,openedAt:sub.opened_at};}),counts,catchingUp:active.some(sub => sub.cursor.seq !== head.seq),
      coverage:gaps.length ? 'gaps_reported' : observed ? 'no_reported_gaps' : 'unknown',gaps:gaps.slice(0,MAX_GAPS),moreGaps:gaps.length>MAX_GAPS};
  }
}
