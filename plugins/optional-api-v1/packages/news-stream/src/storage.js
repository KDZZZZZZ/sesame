import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { allowed, canonical, check, digest, integer, prepareEnvelope, refs, sha } from './normalize.js';

const INLINE_LIMIT = 64 * 1024;
const PUBLISH_LIMIT = 32 * 1024 * 1024;
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

/** Publish through the host so only the host can issue an immutable ArtifactRef. */
export async function publishFiles(host, { kind, schemaVersion, content, files, operation, dependencies = [], signal, beforePublish }) {
  check(host?.resources?.publish && host.resources.create, 'RESOURCE_UNAVAILABLE', 'The resource publisher is unavailable.');
  const bytes = files.reduce((count, file) => count + file.bytes.length, 0);
  check(bytes <= PUBLISH_LIMIT, 'RESOURCE_BUDGET_EXCEEDED', 'The artifact exceeds the host publication limit.');
  const step = suffix => ({ operationId: operation + '-' + suffix, ...(signal ? { signal } : {}) });
  const root = await host.resources.create({ kind: 'directory', lifetime: 'durable', name: operation }, step('directory'));
  const blobs = [];
  for (const file of files) {
    signal?.throwIfAborted();
    await host.resources.create({ kind: 'blob', parent: root, name: file.name, lifetime: 'durable',
      source: { content: file.bytes.toString('base64'), encoding: 'base64' } }, step(file.name));
    blobs.push({ entry: file.name, path: file.name, mediaType: file.mediaType });
  }
  signal?.throwIfAborted();
  beforePublish?.();
  const { ref } = await host.resources.publish(root, { kind, schemaVersion, content, dependencies, blobs }, step('publish'));
  check(ref?.kind === kind && ref.schemaVersion === schemaVersion && ref.id && ref.revision && ref.digest, 'RESOURCE_UNAVAILABLE', 'The host did not confirm publication.');
  if (host.resources.remove) await host.resources.remove(root,{expectedVersion:root.version,mode:'permanent'},step('cleanup'));
  return ref;
}

const migrations=['001_initial.sql','002_tombstones.sql','003_subscriptions.sql','004_revision_notices.sql'].map(file=>readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));

export function openNewsStore(storageRoot, { clock = Date.now, host } = {}) {
  if (storageRoot !== ':memory:') mkdirSync(storageRoot, { recursive: true });
  const db = new DatabaseSync(storageRoot === ':memory:' ? storageRoot : join(storageRoot, 'news.sqlite3'));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS news_schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const version = db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM news_schema_migrations').get().version;
    check(version <= migrations.length,'SCHEMA_VERSION_UNSUPPORTED','This news database requires a newer plugin.');
    for(let i=version;i<migrations.length;i++) {
      db.exec(migrations[i]);
      db.prepare('INSERT INTO news_schema_migrations VALUES(?,?)').run(i+1,clock());
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
  db.prepare('INSERT OR IGNORE INTO news_state(singleton,stream,epoch,secret) VALUES(1,?,?,?)')
    .run(randomUUID(), randomUUID(), randomBytes(32).toString('hex'));
  const identity = db.prepare('SELECT stream,epoch,secret FROM news_state').get();
  const position = seq => ({ streamId: identity.stream, epoch: identity.epoch, seq: String(seq) });
  const barrier = () => position(db.prepare('SELECT CAST(seq AS TEXT) AS seq FROM news_state').get().seq);
  const subscribers = new Set();
  let depth = 0;
  function transaction(fn, { readOnly = false } = {}) {
    const outer = depth === 0;
    const savepoint = 'news_sp_' + depth;
    db.exec(outer ? readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE' : 'SAVEPOINT ' + savepoint);
    depth++;
    try {
      const result = fn();
      check(!result?.then, 'ASYNC_TRANSACTION', 'A SQLite transaction must finish synchronously.');
      db.exec(outer ? 'COMMIT' : 'RELEASE ' + savepoint);
      return result;
    } catch (error) {
      // SQLITE_FULL and some I/O errors roll the transaction back inside SQLite.
      if (db.isTransaction) {
        if (outer) db.exec('ROLLBACK');
        else db.exec('ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint);
      }
      if ((error.errcode & 255) === 13) throw Object.assign(new Error('The news database has no free pages.', {cause:error}), {code:'STORAGE_FULL',retryable:true});
      throw error;
    } finally { depth--; }
  }
  function checkedFence(input) {
    check(typeof input.fence === 'function', 'FENCE_LOST', 'Event commits require a live collector fence.');
    const checked = input.fence();
    check(checked !== false && !checked?.then, 'FENCE_LOST', 'The collecting owner no longer holds the lease.');
  }
  function validatePosition(after) {
    check(after && after.streamId === identity.stream && after.epoch === identity.epoch, 'CURSOR_MISMATCH', 'The cursor belongs to a different journal.');
    check(typeof after.seq === 'string' && /^(0|[1-9]\d{0,18})$/.test(after.seq), 'CURSOR_MISMATCH', 'Invalid journal sequence.');
    const bounds = db.prepare('SELECT CAST(seq AS TEXT) AS seq, CAST(journal_floor AS TEXT) AS floor FROM news_state').get();
    const seq = BigInt(after.seq);
    check(seq <= BigInt(bounds.seq), 'CURSOR_MISMATCH', 'The cursor is ahead of this journal.');
    check(seq >= BigInt(bounds.floor), 'CURSOR_EXPIRED', 'The journal no longer retains the resume position.');
    return seq;
  }
  function scanJournal(after, limit = 200) {
    expireErasable();
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 2048, 'INVALID_LIMIT', 'Invalid journal scan limit.');
    return transaction(() => db.prepare('SELECT payload FROM news_events WHERE journal=1 AND seq>? ORDER BY seq LIMIT ?')
      .all(validatePosition(after), limit).map(row => JSON.parse(row.payload)), { readOnly: true });
  }
  async function blob(bytes, mediaType, signal, beforePublish) {
    if (!bytes || bytes.length < INLINE_LIMIT) return null;
    const hash = sha(bytes), operation = 'news-blob-' + digest([hash,mediaType]).slice(7);
    if (bytes.length <= PUBLISH_LIMIT) {
      return publishFiles(host, {kind:'resource',schemaVersion:'1.0.0',operation,signal,beforePublish,
        content:{type:'news.evidence',path:'content.bin',digest:hash,byteLength:bytes.length},
        files:[{name:'content.bin',bytes,mediaType}]});
    }
    // Every host artifact has a 32 MiB ceiling. Pin the full stream through ordered, individually verifiable parts.
    const parts = [];
    for (let offset=0; offset<bytes.length; offset+=PUBLISH_LIMIT) {
      signal?.throwIfAborted();
      const part=bytes.subarray(offset,offset+PUBLISH_LIMIT);
      const partHash=sha(part);
      const ref=await publishFiles(host,{kind:'resource',schemaVersion:'1.0.0',operation:'news-part-'+partHash.slice(7),signal,beforePublish,
        content:{type:'news.evidence.part',path:'content.bin',digest:partHash,byteLength:part.length},
        files:[{name:'content.bin',bytes:part,mediaType:'application/octet-stream'}]});
      parts.push({offset,byteLength:part.length,digest:partHash,ref});
    }
    return publishFiles(host,{kind:'resource',schemaVersion:'1.0.0',operation,signal,beforePublish,dependencies:parts.map(p=>p.ref),
      content:{type:'news.evidence.parts',path:'parts.json',mediaType,digest:hash,byteLength:bytes.length},
      files:[{name:'parts.json',bytes:Buffer.from(JSON.stringify(parts)),mediaType:'application/json'}]});
  }
  const headFor = db.prepare('SELECT revision,first_seen,semantic,CAST(seq AS TEXT) AS seq FROM news_heads WHERE source=? AND event_id=?');
  const oldEvent = db.prepare('SELECT payload FROM news_events WHERE seq=?');
  const deliveryFor = db.prepare('SELECT revision FROM news_deliveries WHERE fingerprint=?');
  const record = db.prepare(`INSERT INTO news_deliveries(fingerprint,source,event_id,revision,first_received,last_received,count,raw_digest,adapter_version)
    VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT(fingerprint) DO UPDATE SET count=count+1,last_received=MAX(last_received,excluded.last_received)`);
  const next = db.prepare('UPDATE news_state SET seq=seq+1,last_available=MAX(last_available,?) WHERE singleton=1 RETURNING CAST(seq AS TEXT) AS seq,last_available');
  const insert = db.prepare(`INSERT INTO news_events(seq,source,event_id,revision,available,published,payload,rights,priority,text_value,text_artifact,raw_value,raw_artifact,raw_digest,raw_size)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const member = db.prepare('INSERT INTO news_members(seq,channel,revision) VALUES(?,?,?)');
  const putHead = db.prepare(`INSERT INTO news_heads(source,event_id,revision,seq,first_seen,semantic) VALUES(?,?,?,?,?,?)
    ON CONFLICT(source,event_id) DO UPDATE SET revision=excluded.revision,seq=excluded.seq,semantic=excluded.semantic`);
  const erased = db.prepare('SELECT erased_at,reason,audit_digest FROM news_erasures WHERE source=? AND event_id=?');
  const recordErasable = db.prepare('INSERT INTO news_erasable(source,event_id,checked_at,domain) VALUES(?,?,?,?) ON CONFLICT(source,event_id) DO UPDATE SET checked_at=MAX(checked_at,excluded.checked_at)');
  const domainErased=db.prepare('SELECT 1 FROM news_domain_erasures WHERE domain=? AND event_id=?');
  function scrub(event,audit) {
    const {attribution,...kept}=event;
    return {...kept,title:'',providerRevision:null,changeKind:'retracted',language:null,sourceUrl:null,
      publisher:{id:null,name:null,verification:null},publishedAt:null,sourceUpdatedAt:null,occurredAt:null,
      sourceTime:{raw:null,timezone:null,precision:null,parserVersion:null},
      content:{status:'unavailable',mediaType:null,textRef:null,rawRef:null,digest:null,byteLength:0,transformationVersion:null,availabilityReason:'erased'},
      entities:[],countries:[],topics:[],classifications:[],structuredFacts:[],clusterId:null,provenanceRefs:[],
      erasure:{at:audit.erased_at,reason:audit.reason,auditDigest:audit.audit_digest}};
  }
  function eraseHistory(source,id,at,reason) {
    const audit={erased_at:at,reason,audit_digest:digest([source,id,at,reason])};
    db.prepare('INSERT INTO news_erasures VALUES(?,?,?,?,?)').run(source,id,at,reason,audit.audit_digest);
    const update=db.prepare('UPDATE news_events SET published=NULL,payload=?,text_value=NULL,raw_value=NULL,text_artifact=NULL,raw_artifact=NULL,raw_digest=NULL,raw_size=0 WHERE seq=?');
    for (const row of db.prepare('SELECT seq,payload FROM news_events WHERE source=? AND event_id=?').all(source,id)) {
      update.run(JSON.stringify(scrub(JSON.parse(row.payload),audit)),row.seq);
    }
    db.prepare('DELETE FROM news_deliveries WHERE source=? AND event_id=?').run(source,id);
    db.prepare('DELETE FROM news_erasable WHERE source=? AND event_id=?').run(source,id);
    db.exec('UPDATE news_state SET generation=generation+1');
  }
  function indexFrozenRefs(operation,items) {
    transaction(()=>{
      if(db.prepare('SELECT 1 FROM news_freeze_ref_sets WHERE operation=?').get(operation)) return;
      db.prepare('INSERT INTO news_freeze_ref_sets VALUES(?)').run(operation);
      const add=db.prepare('INSERT OR IGNORE INTO news_freeze_refs VALUES(?,?,?,?)');
      for(const {event} of items) add.run(operation,event.sourceId,event.eventId,event.revision);
    });
  }
  function revisionNotices(operation) {
    if(!db.prepare('SELECT 1 FROM news_freeze_ref_sets WHERE operation=?').get(operation)) return {coverage:'membership_unavailable',items:[],omittedCount:0};
    const later=`WITH pinned AS (SELECT source,event_id,MAX(revision) AS revision FROM news_freeze_refs WHERE operation=? GROUP BY source,event_id)
      SELECT p.source AS sourceId,p.event_id AS eventId,p.revision AS frozenRevision,h.revision AS revision,
        COALESCE(json_extract(e.payload,'$.changeKind'),'unknown') AS changeKind,e.available AS availableAt
      FROM pinned p JOIN news_heads h ON h.source=p.source AND h.event_id=p.event_id AND h.revision>p.revision LEFT JOIN news_events e ON e.seq=h.seq`;
    const total=db.prepare('SELECT COUNT(*) AS n FROM ('+later+')').get(operation).n;
    const items=db.prepare(later+' ORDER BY availableAt DESC,p.source,p.event_id LIMIT 200').all(operation).map(row=>({...row}));
    return {coverage:total>items.length?'partial':'complete',items,omittedCount:total-items.length};
  }

  function auditCandidates(sourceRef,channelRef,limit=50) {
    return db.prepare(`SELECT a.event_id FROM news_erasable a JOIN news_heads h ON h.source=a.source AND h.event_id=a.event_id
      JOIN news_members m ON m.seq=h.seq AND m.channel=? AND m.revision=? WHERE a.source=?
      ORDER BY a.checked_at,a.event_id LIMIT ?`).all(channelRef.id,channelRef.revision,sourceRef.id,Math.min(100,limit)).map(row=>row.event_id);
  }
  function expireErasable() {
    const due=db.prepare('SELECT a.source,a.event_id,a.domain,e.payload FROM news_erasable a JOIN news_heads h ON h.source=a.source AND h.event_id=a.event_id JOIN news_events e ON e.seq=h.seq WHERE a.checked_at<=?').all(clock()-48*3600000);
    if(!due.length) return;
    transaction(()=>{
      for(const row of due) {
        const event=JSON.parse(row.payload), input={sourceRef:{id:row.source,revision:1},channelRefs:event.channelRefs,ingestMode:'recovery'};
        const item=prepareEnvelope({event:{providerEventId:row.event_id,changeKind:'retracted'},rights:{freeze:false,useInModel:false}},input,clock());
        item.erasure='verification_expired';
        item.erasureDomain=row.domain;
        saveEvent(item,input,clock());
      }
    });
    flushErasure();
    for(const notify of subscribers) {try{notify(barrier());}catch{}}
  }
  function flushErasure() {
    if(!db.isTransaction) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  function saveEvent(item, input, now) {
    const { sourceId, eventId, receivedAt } = item;
    if (erased.get(sourceId,eventId) || item.erasureDomain && !item.erasure && domainErased.get(item.erasureDomain,eventId)) return false;
    if (item.erasable && !item.erasure) recordErasable.run(sourceId,eventId,now,item.erasureDomain??null);
    const head = headFor.get(sourceId, eventId);
    const duplicate = deliveryFor.get(item.delivery)?.revision ?? (head?.semantic === item.semanticHash ? head.revision : null);
    const revision = duplicate ?? (head?.revision ?? 0) + 1;
    record.run(item.delivery, sourceId, eventId, revision, receivedAt, receivedAt, item.rawDigest, item.adapterVersion);
    if (duplicate != null) return false;
    const previous = head && oldEvent.get(BigInt(head.seq));
    const old = previous && JSON.parse(previous.payload);
    const { seq, last_available: availableAt } = next.get(now);
    const data = item.publicData;
    const firstSeenAt = head?.first_seen ?? receivedAt;
    const event = {
      schemaVersion: 'sesame.news.event/1', sourceId, eventId, revision, channelRefs: item.channelRefs,
      providerEventId: item.providerEventId, providerRevision: item.providerRevision, identityQuality: item.identityQuality,
      changeKind: item.change === 'published' && head ? 'updated' : (item.change ?? (head ? 'updated' : 'published')),
      supersedesRevision: head?.revision ?? null, ingestMode: input.ingestMode,
      ...data, title: data.title ?? '',
      kind: data.kind ?? old?.kind ?? 'news', firstSeenAt, receivedAt, availableAt, logPosition: position(seq),
    };
    if (item.change === 'retracted' && old) {
      event.publishedAt ??= old.publishedAt;
      if (!event.publisher.id && !event.publisher.name) event.publisher = old.publisher;
    }
    event.content = { ...event.content, rawRef: item.rawRef, textRef: item.textRef };
    insert.run(BigInt(seq), sourceId, eventId, revision, availableAt, event.publishedAt, JSON.stringify(event), JSON.stringify(item.rights), item.priority,
      item.textRef ? null : item.text, item.textRef ? JSON.stringify(item.textRef) : null,
      item.rawRef ? null : item.raw, item.rawRef ? JSON.stringify(item.rawRef) : null, item.rawDigest, item.raw?.length ?? 0);
    for (const r of item.channelRefs) member.run(BigInt(seq), r.id, r.revision);
    putHead.run(sourceId,eventId,revision,BigInt(seq),firstSeenAt,item.semanticHash);
    if (item.erasure) {
      const domain=item.erasureDomain;
      eraseHistory(sourceId,eventId,now,item.erasure);
      if(domain && !domainErased.get(domain,eventId)) {
        db.prepare('INSERT INTO news_domain_erasures VALUES(?,?,?,?)').run(domain,eventId,item.erasure,now);
        const mirrors=db.prepare(`SELECT a.source,e.payload FROM news_erasable a JOIN news_heads h ON h.source=a.source AND h.event_id=a.event_id
          JOIN news_events e ON e.seq=h.seq WHERE a.domain=? AND a.event_id=?`).all(domain,eventId);
        for(const mirror of mirrors) {
          const prior=JSON.parse(mirror.payload);
          const scope={sourceRef:{id:mirror.source,revision:1},channelRefs:prior.channelRefs,ingestMode:'recovery'};
          const copy=prepareEnvelope({event:{providerEventId:eventId,changeKind:'retracted'},rights:{freeze:false,useInModel:false}},scope,now);
          saveEvent({...copy,erasure:item.erasure,erasureDomain:domain},scope,now);
        }
      }
    }
    return true;
  }
  const checkpoint = id => {
    const row = db.prepare('SELECT payload FROM news_checkpoints WHERE collector=?').get(id);
    return row ? JSON.parse(row.payload) : null;
  };
  async function ingestBatch(input) {
    check(input?.sourceRef?.id && integer(input.sourceRef.revision) && input.sourceRef.revision >= 1 &&
      typeof input.collectorId === 'string' && input.collectorId && Array.isArray(input.envelopes) &&
      ['live','recovery','backfill'].includes(input.ingestMode), 'INVALID_BATCH', 'A batch requires a collector, pinned source, envelopes and ingest mode.');
    refs(input.channelRefs);
    checkedFence(input);
    const observed = clock();
    const items = input.envelopes.map(envelope => {
      const item=prepareEnvelope(envelope,input,observed);
      if(envelope.eraseOnRetraction) {
        check(item.identityQuality==='strong' && item.rights.freeze===false && item.rights.useInModel===false &&
          !item.raw && item.text===null && !item.publicData.provenanceRefs.length,'INVALID_EVENT','Erasable records need a strong upstream ID and a local-only headline policy.');
        item.erasable=true;
        item.erasureDomain=envelope.erasureDomain??null;
        check(!item.erasureDomain || typeof item.erasureDomain==='string' && /^[a-z][a-z0-9-]{1,63}$/.test(item.erasureDomain),'INVALID_EVENT','Invalid provider erasure domain.');
        if (item.change==='retracted') {
          check(['provider_deleted','provider_removed','no_longer_available'].includes(envelope.erasureReason),'INVALID_EVENT','The deletion must have a supported reason.');
          item.erasure=envelope.erasureReason;
        }
      }
      return item;
    });
    const verified = new Set();
    // Large evidence is issued by the resource host first. Its association to an event and checkpoint is fenced below.
    for (const item of items) {
      input.signal?.throwIfAborted();
      for (const ref of item.publicData.provenanceRefs) {
        const key = canonical(ref);
        if (verified.has(key)) continue;
        check(host?.resources?.read,'RESOURCE_UNAVAILABLE','Evidence requires a host resource reader.');
        const metadata = await host.resources.read(ref,{part:'metadata'});
        input.signal?.throwIfAborted();
        check(metadata?.ref && canonical(metadata.ref)===key,'CONTENT_UNAVAILABLE','The supplied evidence does not match a host artifact.');
        verified.add(key);
      }
      const beforePublish = () => checkedFence(input);
      item.rawRef = await blob(item.raw, item.publicData.content.mediaType ?? 'application/octet-stream', input.signal, beforePublish);
      const textBytes = item.text === null ? null : Buffer.from(item.text);
      item.textRef = textBytes?.equals(item.raw ?? Buffer.alloc(0)) ? item.rawRef : await blob(textBytes, 'text/plain; charset=utf-8', input.signal, beforePublish);
    }
    const result = transaction(() => {
      checkedFence(input);
      input.signal?.throwIfAborted();
      const now = clock();
      check(integer(now), 'INVALID_TIME', 'The storage clock must return integer epoch milliseconds.');
      let insertedVersionCount = 0;
      for (const item of items) if (saveEvent(item, input, now)) insertedVersionCount++;
      if (input.checkpoint !== undefined) {
        db.prepare('INSERT INTO news_checkpoints(collector,payload) VALUES(?,?) ON CONFLICT(collector) DO UPDATE SET payload=excluded.payload')
          .run(input.collectorId, JSON.stringify(input.checkpoint));
      }
      const result = { readCount: items.length, insertedVersionCount, duplicateCount: items.length - insertedVersionCount, rejectedCount: 0,
        checkpoint: checkpoint(input.collectorId), lastCommittedPosition: barrier() };
      if (input.onCommit) check(!input.onCommit(result)?.then, 'ASYNC_TRANSACTION', 'The checkpoint callback must finish synchronously.');
      checkedFence(input);
      return result;
    });
    if(items.some(item=>item.erasure)) flushErasure();
    if (result.insertedVersionCount) for (const fn of subscribers) { try { fn(result.lastCommittedPosition); } catch {} }
    return result;
  }
  function projectEvent(event, context = {}, rightsInput) {
    const row = rightsInput ? null : db.prepare('SELECT rights,raw_size,raw_artifact,text_artifact FROM news_events WHERE seq=?').get(BigInt(event.logPosition.seq));
    check(rightsInput || row, 'CURSOR_EXPIRED', 'The event was removed by retention.');
    const rights = rightsInput ?? JSON.parse(row.rights);
    const operations = ['readStored', ...(context.freeze ? ['freeze'] : []), ...(context.purpose === 'useInModel' ? ['useInModel'] : [])];
    check(operations.every(op => rights[op] !== false), 'PERMISSION_DENIED', 'The event is restricted for this use.');
    const deletion = erased.get(event.sourceId,event.eventId);
    if(deletion) return scrub(event,deletion);
    const copy = { ...event, content: { ...event.content } };
    // Earlier journals may contain a withdrawal that inherited the previous title across grants.
    if (!allowed(rights, operations, 'title') || event.changeKind==='retracted' &&
      (context.purpose==='useInModel' || event.content.status==='unavailable')) copy.title = '';
    if (!allowed(rights, operations, 'sourceUrl')) copy.sourceUrl = null;
    if (!allowed(rights, operations, 'provenance') || !allowed(rights, operations, 'sourceUrl')) {
      delete copy.attribution;
      if (copy.clusterId?.startsWith('article-url:')) copy.clusterId = null;
    }
    if (!allowed(rights, operations, 'structuredFacts')) copy.structuredFacts = [];
    // A raw envelope or provenance resource can include every field in its original form.
    const complete = ['raw','title','text','structuredFacts','sourceUrl'].every(field => allowed(rights, operations, field));
    if (!complete || row?.raw_size === 0) copy.content.rawRef = null;
    if (!allowed(rights, operations, 'text')) copy.content.textRef = null;
    if (!complete || !allowed(rights, operations, 'provenance')) copy.provenanceRefs = [];
    if ((['full_text','excerpt'].includes(copy.content.status) && !allowed(rights, operations, 'text')) ||
        (copy.content.status === 'structured' && !allowed(rights, operations, 'structuredFacts')) ||
        (copy.content.status === 'headline_only' && !allowed(rights, operations, 'title'))) {
      copy.content = { ...copy.content, status: 'unavailable', digest: null, byteLength: 0, textRef: null, availabilityReason: 'field_access_denied' };
    }
    return copy;
  }
  function prune({ channelRefs, eventBefore = 0, rawBefore = 0, journalBefore = 0 }) {
    const selected = refs(channelRefs,Infinity);
    check([eventBefore,rawBefore,journalBefore].every(v => Number.isSafeInteger(v)), 'INVALID_RETENTION', 'Invalid retention boundary.');
    return transaction(() => {
      // Shared revisions survive until every pinned channel using that revision qualifies.
      const eligible = `NOT EXISTS (SELECT 1 FROM news_members m WHERE m.seq=news_events.seq AND NOT EXISTS (
        SELECT 1 FROM json_each(?) c WHERE json_extract(c.value,'$.id')=m.channel AND json_extract(c.value,'$.revision')=m.revision))`;
      const scope = JSON.stringify(selected);
      const cut = db.prepare('SELECT CAST(MAX(seq) AS TEXT) AS floor FROM news_events WHERE journal=1 AND available<? AND ' + eligible)
        .get(Math.max(journalBefore,eventBefore), scope).floor;
      if (cut !== null) db.prepare('UPDATE news_state SET journal_floor=MAX(journal_floor,?)').run(BigInt(cut));
      const raw = db.prepare(`UPDATE news_events SET raw_value=NULL,raw_artifact=NULL,raw_size=0,
        payload=json_set(payload,'$.content.rawRef',NULL) WHERE raw_size>0 AND available<? AND ` + eligible).run(rawBefore, scope);
      db.prepare('UPDATE news_events SET journal=0 WHERE journal=1 AND available<? AND ' + eligible).run(journalBefore, scope);
      const deleted = db.prepare('DELETE FROM news_events WHERE available<? AND ' + eligible).run(eventBefore, scope);
      if (deleted.changes || raw.changes) db.exec('UPDATE news_state SET generation=generation+1');
      return { removedEvents: Number(deleted.changes), removedRaw: Number(raw.changes) };
    });
  }
  function historyRange(channelRef) {
    const [ref] = refs([channelRef]);
    const range = db.prepare('SELECT MIN(e.available) AS startAt, MAX(e.available) AS endAt FROM news_events e JOIN news_members m ON m.seq=e.seq WHERE m.channel=? AND m.revision=?').get(ref.id,ref.revision);
    return range.startAt === null ? null : {startAt:range.startAt,endAt:range.endAt};
  }
  function observeWindow(result, durationMs) {
    const manifest = result.data?.manifest, counts = manifest?.materialization;
    db.prepare(`INSERT INTO news_window_observations(action,observed_at,duration_ms,status,channel_scope,query_hash,
      observed_count,materialized_count,trimmed_count,error_code) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(result.action,
      result.observedAt, durationMs, result.status, manifest ? JSON.stringify(manifest.channelRefs) : null, manifest?.queryHash ?? null,
      counts?.observedEligibleCount ?? null, counts?.materializedCount ?? null, counts?.trimmedCount ?? null, result.errors[0]?.code ?? null);
  }
  function windowStats({startAt=0,endAt=clock(),action,channelRefs} = {}) {
    check(integer(startAt) && integer(endAt) && startAt<=endAt && (action===undefined || ['query','freeze'].includes(action)), 'INVALID_ARGUMENT','Invalid metrics range.');
    const where = ['observed_at>=?','observed_at<=?'], args = [startAt,endAt];
    if (action) { where.push('action=?'); args.push(action); }
    if (channelRefs) { where.push('channel_scope=?'); args.push(JSON.stringify(refs(channelRefs))); }
    const sql = `SELECT action,channel_scope AS channels,COUNT(*) AS samples,
      SUM(status='ok') AS succeeded, SUM(status='blocked') AS blocked, AVG(duration_ms) AS meanDurationMs,MAX(duration_ms) AS maxDurationMs,
      SUM(observed_count) AS observedEligibleCount,SUM(materialized_count) AS materializedCount,SUM(trimmed_count) AS trimmedCount
      FROM news_window_observations WHERE ` + where.join(' AND ') + ' GROUP BY action,channel_scope ORDER BY action,channel_scope';
    return {startAt,endAt,durationClock:'local_monotonic_ms',groups:db.prepare(sql).all(...args).map(({channels,...row})=>({...row,channelRefs:channels ? JSON.parse(channels) : null}))};
  }
  expireErasable();
  // Reads retry expiry before exposing rows even if a background cleanup encounters a busy database.
  const retentionTimer=setInterval(()=>{try { expireErasable(); } catch {}},60000);
  retentionTimer.unref();
  return { db, clock, host, identity, transaction, barrier, validatePosition, scanJournal, checkpoint, ingestBatch, projectEvent, indexFrozenRefs, revisionNotices, auditCandidates, expireErasable, prune, historyRange, observeWindow, windowStats,
    onCommit(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    close() { clearInterval(retentionTimer); subscribers.clear(); db.close(); } };
}
