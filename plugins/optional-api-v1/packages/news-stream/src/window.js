import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { allowed, byText, canonical, changes, check, digest, eventRef, integer, kinds, mappingVersions, NEWS_WINDOW, plain, refs, sha } from './normalize.js';
import { jsonBytes, publishFiles } from './storage.js';
import { publishReplayData } from './replay-data.js';

const HOST_BYTES = 32 * 1024 * 1024;
const DEFAULT_BUDGET = { maxBytes: 64 * 1024 * 1024, maxDurationMs: 120000 };
const filterKeys = ['instruments','topics','countries','publisherIds','kinds','changeKinds'];
const actionKeys = { first: ['action','request','page_size'], next: ['action','cursor','page_size'], freeze: ['action','operation_id','request','budget'] };
function fields(value, keys, code) {
  check(plain(value) && Object.keys(value).every(k => keys.includes(k)), code, 'Unrecognized fields in the request.');
}
export function normalizeFilter(input = {}) {
  fields(input, filterKeys, 'INVALID_FILTER');
  return Object.fromEntries(filterKeys.map(key => {
    const values = input[key] ?? [];
    check(Array.isArray(values), 'INVALID_FILTER', 'Filter dimensions must be arrays.');
    const normalized = values.map(value => {
      if (key === 'instruments') {
        fields(value, ['namespace','id'], 'INVALID_FILTER');
        check(typeof value.namespace === 'string' && value.namespace && typeof value.id === 'string' && value.id, 'INVALID_FILTER', 'Instruments require namespace and id.');
        return { namespace: value.namespace, id: value.id };
      }
      check(typeof value === 'string' && value.length > 0, 'INVALID_FILTER', 'Filter entries must be nonempty strings.');
      check(key !== 'kinds' || kinds.includes(value), 'INVALID_FILTER', 'Unknown news kind filter.');
      check(key !== 'changeKinds' || changes.includes(value), 'INVALID_FILTER', 'Unknown revision change filter.');
      return value;
    });
    return [key, [...new Map(normalized.map(v => [canonical(v), v])).entries()].sort(([a],[b]) => byText(a,b)).map(([,v]) => v)];
  }));
}
export function matchesNewsFilter(event, filter = {}) {
  const match = (choices, values) => !choices?.length || choices.some(v => values.includes(v));
  return (!filter.instruments?.length || filter.instruments.some(term => event.entities.some(e => e.namespace === term.namespace && e.id === term.id))) &&
    match(filter.topics, event.topics) && match(filter.countries,event.countries) && match(filter.publisherIds,[event.publisher.id]) &&
    match(filter.kinds,[event.kind]) && match(filter.changeKinds,[event.changeKind]);
}
function normalizeRequest(input, cutoff, context, observedClock = cutoff) {
  fields(input,['channelRefs','window','timeBasis','dataCutoffAt','revisionPolicy','representation','filter'],'INVALID_WINDOW');
  fields(input.window,['startAt','endAt'],'INVALID_WINDOW');
  const {startAt,endAt} = input.window;
  const dataCutoffAt = input.dataCutoffAt ?? cutoff;
  check(integer(startAt) && integer(endAt) && integer(dataCutoffAt) && (startAt < endAt || context.emptyBaseline === true && startAt === endAt) &&
    endAt <= dataCutoffAt && dataCutoffAt <= observedClock,
    'INVALID_WINDOW','The window must end by the data cutoff, and the cutoff cannot be later than the observed clock.');
  const timeBasis = input.timeBasis ?? 'availableAt', revisionPolicy = input.revisionPolicy ?? 'latest_as_of', representation = input.representation ?? 'provider_payload';
  check(['availableAt','publishedAt'].includes(timeBasis) && ['latest_as_of','all_revisions'].includes(revisionPolicy) &&
    ['provider_payload','full_text','structured'].includes(representation), 'INVALID_WINDOW', 'Unrecognized window option.');
  return { channelRefs: refs(input.channelRefs), window: {startAt,endAt}, timeBasis, dataCutoffAt, revisionPolicy, representation, filter: normalizeFilter(input.filter) };
}
function budget(input = {}) {
  fields(input,['maxBytes','maxDurationMs'],'INVALID_BUDGET');
  const value = { ...DEFAULT_BUDGET, ...input };
  check(integer(value.maxBytes) && value.maxBytes >= 2 && integer(value.maxDurationMs) && value.maxDurationMs > 0, 'INVALID_BUDGET','Invalid window byte or duration budget.');
  return value;
}
function freezeManifest(req, barrier, observedEligibleCount, materializedCount, recordSetDigest, missingContent, reconstructed) {
  return { schemaVersion: NEWS_WINDOW, queryHash: digest({ request: req, mappingVersions }), channelRefs: req.channelRefs, window: req.window,
    timeBasis: req.timeBasis, dataCutoffAt: req.dataCutoffAt, barriers: [barrier], revisionPolicy: req.revisionPolicy, representation: req.representation,
    materialization: { observedEligibleCount, materializedCount, trimmedCount: observedEligibleCount - materializedCount, recordSetDigest, missingContent },
    mappingVersions, knowledgeMode: reconstructed ? 'historical_reconstruction' : 'recorded' };
}
function contentPlan(event, rights, representation, context, stored) {
  const operations = ['readStored','freeze',...(context.purpose === 'useInModel' ? ['useInModel'] : [])];
  const can = field => allowed(rights, operations, field);
  const actualText = () => {
    if (!can('text') || !['full_text','excerpt'].includes(event.content.status)) return null;
    if (stored.text_value != null) return { value: stored.text_value };
    if (event.content.textRef) return { ref: event.content.textRef, length: event.content.byteLength, hash: event.content.digest };
    return null;
  };
  const facts = () => can('structuredFacts') && event.structuredFacts.length ? { value: event.structuredFacts } : null;
  let content;
  if (representation === 'full_text') content = event.content.status === 'full_text' && actualText();
  if (representation === 'structured') content = facts();
  if (representation === 'provider_payload') {
    content = actualText() || facts() || (can('title') && event.title ? { value: event.title } : null);
  }
  return content || { value: null, reason: event.content.availabilityReason ?? (representation + '_unavailable') };
}
function digestItems(items) {
  const hash = createHash('sha256').update('[');
  items.forEach((item, index) => { if (index) hash.update(','); hash.update(canonical(item)); });
  return 'sha256:' + hash.update(']').digest('hex');
}
async function externalText(host, planned, signal) {
  check(host?.resources?.read,'RESOURCE_UNAVAILABLE','The resource reader is unavailable.');
  const buffers = [];
  let offset = 0;
  while (offset < planned.length) {
    signal?.throwIfAborted();
    const options = {part:'content',entry:'content.bin',encoding:'base64',offset,length:Math.min(262144,planned.length-offset)};
    const part = await new Promise((resolve,reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      Promise.resolve().then(() => host.resources.read(planned.ref,options))
        .then(resolve,reject).finally(() => signal.removeEventListener('abort',abort));
    });
    signal?.throwIfAborted();
    check(part.total === planned.length && typeof part.content === 'string','CONTENT_UNAVAILABLE','The pinned text resource has changed.');
    const bytes = Buffer.from(part.content,'base64');
    check(bytes.length > 0 && offset + bytes.length <= planned.length,'CONTENT_UNAVAILABLE','Invalid text resource chunk.');
    buffers.push(bytes); offset += bytes.length;
  }
  const bytes = Buffer.concat(buffers);
  check(sha(bytes) === planned.hash,'CONTENT_UNAVAILABLE','The pinned content digest no longer matches.');
  return bytes.toString('utf8');
}

export function createWindows(store, { host = store.host, authorize, coverage } = {}) {
  const { db,clock } = store;
  const inflight = new Map();
  const coverageAt = req => coverage?.(req) ?? {state:'unknown',gaps:[],truncated:false};
  let snapshotCount = 0, retainedSnapshotRows = 0;
  db.exec('CREATE TEMP TABLE IF NOT EXISTS news_snapshot_members (snapshot TEXT, ordinal INTEGER, seq INTEGER NOT NULL, PRIMARY KEY(snapshot,ordinal)) WITHOUT ROWID');
  function access(req, context, freeze = false) {
    store.expireErasable?.();
    check(typeof authorize === 'function','PERMISSION_DENIED','A current source access decision is required.');
    for (const op of ['readStored', ...(freeze ? ['freeze'] : []), ...(context.purpose === 'useInModel' ? ['useInModel'] : [])]) {
      const result = authorize(req.channelRefs,op,context);
      check(result !== false && !result?.then,'PERMISSION_DENIED','Access to the requested news scope is unavailable.');
    }
  }
  function checkedContext(context) {
    check(context?.scopeId === undefined || typeof context.scopeId === 'string','PERMISSION_DENIED','Invalid consumer scope.');
    return context ?? {};
  }
  const scopeHash = ctx => digest([ctx.scopeId ?? 'local',ctx.purpose ?? 'readStored',Boolean(ctx.emptyBaseline),...(ctx.replay?['replay-revisions']:[])]);
  const generation = () => db.prepare('SELECT generation FROM news_state').get().generation;
  const signature = value => createHmac('sha256',Buffer.from(store.identity.secret,'hex')).update(value).digest();
  function encode(body) {
    const value = Buffer.from(JSON.stringify(body)).toString('base64url');
    return value + '.' + signature(value).toString('base64url');
  }
  function decode(cursor, context) {
    check(typeof cursor === 'string' && cursor.length <= 1024*1024,'CURSOR_MISMATCH','Invalid news query cursor.');
    const parts = cursor.split('.');
    const mac = Buffer.from(parts[1] ?? '','base64url');
    check(parts.length === 2 && mac.length === 32 && timingSafeEqual(mac,signature(parts[0])),'CURSOR_MISMATCH','Invalid news query cursor signature.');
    const body = JSON.parse(Buffer.from(parts[0],'base64url'));
    check(body.scope === scopeHash(context) && body.barrier.streamId === store.identity.stream && body.barrier.epoch === store.identity.epoch,'CURSOR_MISMATCH','The news cursor belongs to another consumer or journal.');
    check(body.expires > clock() && body.generation === generation(),'CURSOR_EXPIRED','The news cursor is no longer retained.');
    return body;
  }
  function *select(req, barrier, context) {
    const basis = req.timeBasis === 'availableAt' ? 'available' : 'published';
    // Apply the recorded knowledge boundary before choosing a semantic revision, so future corrections cannot leak backwards.
    const matching = `SELECT e.seq,e.source,e.event_id,e.revision,e.available,e.priority FROM news_events e
      WHERE e.available<=? AND e.seq<=? AND e.${basis}>? AND e.${basis}<=? AND EXISTS(
        SELECT 1 FROM news_members m JOIN json_each(?) c ON m.channel=json_extract(c.value,'$.id') AND m.revision=json_extract(c.value,'$.revision')
        WHERE m.seq=e.seq)`;
    const args=[req.dataCutoffAt,BigInt(barrier.seq),req.window.startAt,req.window.endAt,JSON.stringify(req.channelRefs)];
    // A correction or withdrawal can omit the topic that matched the original release.
    // Follow its identity from the first matching observation, never backwards from a future match.
    let firstMatches;
    if(context.replay && Object.values(req.filter).some(list=>list.length)){
      firstMatches=new Map();
      const candidates=db.prepare(`WITH hits AS (${matching}) SELECT e.payload FROM news_events e JOIN hits USING(seq) ORDER BY e.seq`);
      for(const row of candidates.iterate(...args)){
        const event=JSON.parse(row.payload),key=canonical([event.sourceId,event.eventId]);
        if(!firstMatches.has(key) && matchesNewsFilter(event,req.filter)) firstMatches.set(key,BigInt(event.logPosition.seq));
      }
    }
    const effective = req.revisionPolicy === 'latest_as_of'
      ? 'SELECT * FROM (SELECT matching.*, ROW_NUMBER() OVER (PARTITION BY source,event_id ORDER BY revision DESC) AS n FROM matching) WHERE n=1'
      : 'SELECT * FROM matching';
    const rows = db.prepare(`WITH matching AS (${matching}), effective AS (${effective})
      SELECT e.payload,e.rights FROM effective q JOIN news_events e ON e.seq=q.seq
      ORDER BY q.priority DESC,q.available DESC,q.source,q.event_id,q.revision DESC`)
      .iterate(...args);
    for (const row of rows) {
      const event = JSON.parse(row.payload);
      if (req.revisionPolicy === 'latest_as_of' && event.changeKind === 'retracted' && !event.erasure) continue;
      if(firstMatches){
        const start=firstMatches.get(canonical([event.sourceId,event.eventId]));
        if(start===undefined || BigInt(event.logPosition.seq)<start)continue;
      }else if(!matchesNewsFilter(event,req.filter))continue;
      const rights = JSON.parse(row.rights);
      const publicEvent = store.projectEvent(event,context,rights);
      const item = req.revisionPolicy === 'all_revisions' ? { event: publicEvent, inclusion: 'revision' } : { event: publicEvent };
      yield { item, rights };
    }
  }
  function readView(req, barrier, context, limit = Infinity, after) {
    const items = [];
    const hash = createHash('sha256').update('[');
    let total = 0, found = after === undefined, extra = false, reconstructed = false;
    for (const {item} of select(req,barrier,context)) {
      if (total++) hash.update(',');
      hash.update(canonical(item));
      reconstructed ||= req.timeBasis === 'publishedAt' && item.event.ingestMode === 'backfill';
      if (!found) { found = item.event.logPosition.seq === after; continue; }
      if (items.length < limit) items.push(item);
      else extra = true;
    }
    check(found,'CURSOR_EXPIRED','The preceding news page is no longer retained.');
    const manifest = freezeManifest(req,barrier,total,total,'sha256:' + hash.update(']').digest('hex'),[],reconstructed);
    manifest.coverage=coverageAt(req);
    return { items, manifest, extra };
  }
  function snapshot(input, context = {}) {
    checkedContext(context);
    return store.transaction(() => {
      const request = normalizeRequest(input,clock(),context);
      access(request,context);
      const { items, manifest } = readView(request,store.barrier(),context);
      return { items,manifest };
    },{readOnly:true});
  }
  // Pin ordered revision identities once. Each pull reads only its own slice and reapplies the current content grants.
  function openSnapshot(input, context = {}, signal) {
    checkedContext(context); signal?.throwIfAborted();
    check(snapshotCount < 128, 'RESOURCE_EXHAUSTED', 'Too many unfinished news snapshots');
    const id = randomUUID(), started = performance.now();
    const fixed = store.transaction(() => {
      const request = normalizeRequest(input, clock(), context), barrier = store.barrier();
      access(request, context);
      const insert = db.prepare('INSERT INTO temp.news_snapshot_members VALUES(?,?,?)');
      const hash = createHash('sha256').update('[');
      let count = 0, reconstructed = false;
      for (const {item} of select(request, barrier, context)) {
        signal?.throwIfAborted();
        check(retainedSnapshotRows + count < 500_000 && performance.now() - started < 15_000, 'RESOURCE_EXHAUSTED',
          'News snapshot exceeds the active row or setup time budget; narrow the lookback or filter');
        if (count) hash.update(',');
        hash.update(canonical(item));
        insert.run(id, count++, BigInt(item.event.logPosition.seq));
        reconstructed ||= request.timeBasis === 'publishedAt' && item.event.ingestMode === 'backfill';
      }
      const manifest = freezeManifest(request, barrier, count, count, 'sha256:' + hash.update(']').digest('hex'), [], reconstructed);
      manifest.coverage=coverageAt(request);
      return {request, barrier, count, manifest, generation: generation()};
    }, {readOnly: true});
    snapshotCount++; retainedSnapshotRows += fixed.count;
    let next = 0, closed = false, timer;
    function close() {
      if (closed) return;
      db.prepare('DELETE FROM temp.news_snapshot_members WHERE snapshot=?').run(id);
      closed = true; clearTimeout(timer); signal?.removeEventListener('abort', close);
      snapshotCount--; retainedSnapshotRows -= fixed.count - next;
    }
    function renew() {
      clearTimeout(timer);
      timer = setTimeout(close, 300_000); timer.unref();
    }
    function read(limit) {
      signal?.throwIfAborted();
      check(integer(limit) && limit >= 1 && limit <= 200, 'INVALID_LIMIT', 'Invalid news snapshot chunk size');
      check(!closed, 'CURSOR_EXPIRED', 'The unfinished snapshot expired; reconnect to rebuild it');
      try {
        const items = store.transaction(() => {
          access(fixed.request, context);
          check(fixed.generation === generation(), 'CURSOR_EXPIRED', 'News retention changed during the snapshot');
          const result = [];
          let bytes = 0;
          const rows = db.prepare(`SELECT e.payload,e.rights FROM temp.news_snapshot_members m JOIN news_events e ON e.seq=m.seq
            WHERE m.snapshot=? AND m.ordinal>=? ORDER BY m.ordinal LIMIT ?`).iterate(id, next, limit);
          for (const row of rows) {
            const event = store.projectEvent(JSON.parse(row.payload), context, JSON.parse(row.rights));
            const item = fixed.request.revisionPolicy === 'all_revisions' ? {event,inclusion:'revision'} : {event};
            const size = jsonBytes(item);
            check(size <= 8 * 1024 * 1024, 'RESOURCE_EXHAUSTED', 'A single news snapshot item exceeds 8 MiB');
            if (result.length && bytes + size > 8 * 1024 * 1024) break;
            result.push(item); bytes += size;
          }
          check(result.length || next === fixed.count, 'CURSOR_EXPIRED', 'A pinned news revision is no longer retained');
          db.prepare('DELETE FROM temp.news_snapshot_members WHERE snapshot=? AND ordinal<?').run(id, next + result.length);
          return result;
        }, {readOnly: true});
        next += items.length; retainedSnapshotRows -= items.length;
        const last = next === fixed.count;
        if (last) close(); else renew();
        return {items, last};
      } catch (cause) { close(); throw cause; }
    }
    signal?.addEventListener('abort', close, {once:true}); renew();
    return {barrier: fixed.barrier, manifest: fixed.manifest, read, close};
  }
  function page(input, paging = {}, context = {}) {
    checkedContext(context);
    const limit = paging.limit ?? 100;
    check(integer(limit) && limit >= 1 && limit <= 200,'INVALID_LIMIT','Page size must be 1 to 200.');
    return store.transaction(() => {
      const resumed = paging.cursor !== undefined ? decode(paging.cursor,context) : null;
      const request = resumed?.request ?? normalizeRequest(input,clock(),context);
      if (resumed && input !== undefined) check(canonical(normalizeRequest(input,request.dataCutoffAt,context,Math.max(clock(),request.dataCutoffAt))) === canonical(request),'CURSOR_MISMATCH','The cursor is bound to its original query.');
      access(request,context);
      const barrier = resumed?.barrier ?? store.barrier();
      const { items,manifest,extra } = readView(request,barrier,context,limit,resumed?.after);
      const nextCursor = extra ? encode({ request,barrier,scope:scopeHash(context),generation:generation(),expires:resumed?.expires ?? clock()+86400000,after:items.at(-1).event.logPosition.seq }) : null;
      return { items,...(nextCursor ? { nextCursor } : {}),metadata:{manifest} };
    },{readOnly:true});
  }
  function makePlan(req, limits, context) {
    const barrier = store.barrier();
    let total=0, rowBytes=2, artifactBytes=0, reconstructed=false;
    const selected=[], eligibleRefs=context.purpose === 'useInModel' ? [] : null;
    const start = performance.now();
    const read = db.prepare('SELECT text_value FROM news_events WHERE seq=?');
    for (const {item,rights} of select(req,barrier,{...context,freeze:true})) {
      total++;
      eligibleRefs?.push(eventRef(item.event));
      reconstructed ||= req.timeBasis === 'publishedAt' && item.event.ingestMode === 'backfill';
      if (performance.now()-start >= limits.maxDurationMs || rowBytes>=limits.maxBytes) continue;
      const event=item.event;
      const body = contentPlan(event,rights,req.representation,context,read.get(BigInt(event.logPosition.seq)));
      const row = { ref:eventRef(event),title:event.title,availableAt:event.availableAt,kind:event.kind,representation:req.representation,content:body.value ?? null };
      if ((context.purpose === 'useInModel' || event.attribution) && event.publisher?.name) {
        row.publisher = event.publisher.name;
        row.sourceUrl = event.sourceUrl;
      }
      if (event.attribution) row.attribution = event.attribution;
      // External UTF-8 text may need JSON escaping. Its exact cost is verified after reading the pinned digest.
      const size = jsonBytes(row) + (body.ref ? Math.max(0,body.length-2) : 0) + (selected.length ? 1 : 0);
      const itemSize = jsonBytes(item) + 1;
      if (rowBytes+size>limits.maxBytes || rowBytes+size+artifactBytes+itemSize>HOST_BYTES) continue;
      rowBytes+=size; artifactBytes+=itemSize;
      selected.push({item,row,...(body.ref ? {external:body} : {}),...(body.reason ? {reason:body.reason} : {})});
    }
    return { req,barrier,coverage:coverageAt(req),limits,total,reconstructed,selected,eligibleRefs,remainingMs:Math.max(0,limits.maxDurationMs-(performance.now()-start)) };
  }
  async function materialize(plan, signal) {
    const entries = [];
    let used = 2;
    const end = performance.now()+plan.remainingMs;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(),Math.min(2147483647,Math.ceil(plan.remainingMs)));
    const readSignal = signal ? AbortSignal.any([signal,deadline.signal]) : deadline.signal;
    try {
      for (const entry of plan.selected) {
        signal?.throwIfAborted();
        if (performance.now()>=end) break;
        const row = {...entry.row};
        if (entry.external) row.content = await externalText(host,entry.external,readSignal);
        const size = jsonBytes(row)+(entries.length ? 1 : 0);
        if (used+size>plan.limits.maxBytes) continue;
        used+=size;
        entries.push({item:entry.item,row,reason:entry.reason});
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!deadline.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
    }
    function serialize() {
      const items = entries.map(e=>e.item);
      const missing = entries.filter(e=>e.reason).map(e=>({...e.row.ref,reason:e.reason}));
      const manifest = freezeManifest(plan.req,plan.barrier,plan.total,items.length,digestItems(items),missing,plan.reconstructed);
      manifest.coverage=plan.coverage ?? {state:'unknown',gaps:[],truncated:false};
      const rows = Buffer.from(JSON.stringify(entries.map(e=>e.row)));
      const window = Buffer.from(JSON.stringify({manifest,items}));
      return {rows,window};
    }
    let result=serialize();
    // Account for the complete UTF-8 files including manifests and JSON escaping.
    while (result.rows.length+result.window.length>HOST_BYTES && entries.length) {
      let excess=result.rows.length+result.window.length-HOST_BYTES;
      while (entries.length && excess>0) { const removed=entries.pop(); excess-=jsonBytes(removed.row)+jsonBytes(removed.item); }
      result=serialize();
    }
    if (plan.eligibleRefs && entries.length !== plan.total) {
      const included=new Set(entries.map(entry=>canonical(entry.row.ref)));
      const statistics={observedEligibleCount:plan.total,materializedCount:entries.length,
        omittedRefs:plan.eligibleRefs.filter(ref=>!included.has(canonical(ref)))};
      throw Object.assign(new Error('The complete model window exceeds its byte or time budget.'),{code:'MODEL_INPUT_BUDGET',statistics});
    }
    return result;
  }
  async function freeze(input,signal,context) {
    const op=input.operation_id;
    check(typeof op==='string' && op.length>=1 && op.length<=128,'INVALID_OPERATION_ID','Freeze requires a stable operation_id of 1 to 128 characters.');
    const limits=budget(input.budget);
    const operation=digest([scopeHash(context),op]).slice(7);
    const fixed = store.transaction(() => {
      const existing=db.prepare('SELECT request_hash,plan,receipt FROM news_freezes WHERE operation=?').get(operation);
      const oldPlan=existing && JSON.parse(existing.plan);
      const now=clock();
      const req=normalizeRequest(input.request,oldPlan?.req.dataCutoffAt ?? now,context,Math.max(now,oldPlan?.req.dataCutoffAt ?? 0));
      const requestHash=digest({ request:{...req,dataCutoffAt:input.request.dataCutoffAt ?? null},budget:limits });
      if (existing) check(requestHash===existing.request_hash,'IDEMPOTENCY_CONFLICT','The operation_id is bound to different input.');
      access(req,context,true);
      if (existing) return { plan:oldPlan,receipt:existing.receipt && JSON.parse(existing.receipt) };
      const plan=makePlan(req,limits,context);
      db.prepare('INSERT INTO news_freezes(operation,request_hash,plan) VALUES(?,?,?)').run(operation,requestHash,JSON.stringify(plan));
      return {plan};
    });
    const checkBudget = manifest => {
      const counts=manifest.materialization;
      if(context.purpose==='useInModel' && counts.observedEligibleCount!==counts.materializedCount) {
        const members=new Set(db.prepare('SELECT source,event_id,revision FROM news_freeze_refs WHERE operation=?').all(operation)
          .map(r=>canonical({sourceId:r.source,eventId:r.event_id,revision:r.revision})));
        const omittedRefs=[];
        if(members.size) for(const {item} of select(fixed.plan.req,manifest.barriers[0],context)) {
          const ref=eventRef(item.event);
          if(!members.has(canonical(ref))) omittedRefs.push(ref);
        }
        throw Object.assign(new Error('The earlier freeze contains a partial model window. Request a smaller complete window.'),{
          code:'MODEL_INPUT_BUDGET',statistics:{observedEligibleCount:counts.observedEligibleCount,materializedCount:counts.materializedCount,omittedRefs}});
      }
    };
    const checkErasures = () => {
      check(!db.prepare(`SELECT 1 FROM news_freeze_refs f JOIN news_erasures x ON f.source=x.source AND f.event_id=x.event_id
        WHERE f.operation=? LIMIT 1`).get(operation),'CONTENT_UNAVAILABLE','A frozen event has since been erased at its source.');
    };
    const verifyReceipt = async receipt => {
      if(!db.prepare('SELECT 1 FROM news_freeze_ref_sets WHERE operation=?').get(operation) && host?.resources?.read) {
        // Older local databases pinned only the artifact. Recover exact identities from its durable window file.
        try {
          let offset=0,total;const chunks=[];
          do {
            signal?.throwIfAborted();
            const p=await host.resources.read(receipt.windowRef,{part:'content',entry:'window.json',offset,length:262144,encoding:'base64'},{signal});
            check(Number.isSafeInteger(p.total) && p.total<=HOST_BYTES && p.total>0 && (total===undefined || total===p.total) && p.offset===offset,'CONTENT_UNAVAILABLE','Invalid frozen window range.');
            total=p.total;
            const b=Buffer.from(p.content,'base64');
            check(b.length===p.length && b.length>0 && offset+b.length<=total,'CONTENT_UNAVAILABLE','Incomplete frozen window range.');
            chunks.push(b);offset+=b.length;
          } while(offset<total);
          const frozen=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          check(frozen.manifest.materialization.recordSetDigest===receipt.manifest.materialization.recordSetDigest && Array.isArray(frozen.items),'CONTENT_UNAVAILABLE','The frozen membership does not match the receipt.');
          store.indexFrozenRefs(operation,frozen.items);
        } catch { signal?.throwIfAborted(); }
      }
      access(fixed.plan.req,context,true);
      checkErasures();
      checkBudget(receipt.manifest);
      // A later correction is operational evidence for a reader inspecting this freeze. Never add future information to model/backtest inputs.
      return context.purpose==='useInModel' ? receipt : {...receipt,revisionNotices:store.revisionNotices(operation)};
    };
    if (fixed.receipt) return verifyReceipt(fixed.receipt);
    if (inflight.has(operation)) return inflight.get(operation);
    const work = (async () => {
      const persisted=() => db.prepare('SELECT file_rows,file_window,receipt FROM news_freezes WHERE operation=?').get(operation);
      let saved=persisted();
      if (!saved.file_rows && !saved.receipt) {
        const built=await materialize(fixed.plan,signal);
        // Two hosts may race after recovery. The first completed serialization fixes the exact bytes for every publish retry.
        db.prepare('UPDATE news_freezes SET file_rows=?,file_window=? WHERE operation=? AND file_rows IS NULL AND receipt IS NULL')
          .run(built.rows,built.window,operation);
        saved=persisted();
      }
      access(fixed.plan.req,context,true);
      if (saved.receipt) return verifyReceipt(JSON.parse(saved.receipt));
      const rows=Buffer.from(saved.file_rows),window=Buffer.from(saved.file_window);
      const {manifest,items}=JSON.parse(window);
      store.indexFrozenRefs(operation,items);
      checkErasures();
      checkBudget(manifest);
      const revisionCount=items.length,eventCount=new Set(items.map(i=>canonical([i.event.sourceId,i.event.eventId]))).size;
      const content={type:'news.window',path:'window.json',rowsPath:'rows.json',recordSetDigest:manifest.materialization.recordSetDigest,
        representation:manifest.representation,byteLength:rows.length,channelRefs:manifest.channelRefs,dataCutoffAt:manifest.dataCutoffAt};
      const ref=await publishFiles(host,{kind:'news.window',schemaVersion:NEWS_WINDOW,operation:'news-window-'+operation,signal,content,
        beforePublish:()=>{access(fixed.plan.req,context,true);checkErasures();},
        files:[{name:'window.json',bytes:window,mediaType:'application/json'},{name:'rows.json',bytes:rows,mediaType:'application/json'}]});
      access(fixed.plan.req,context,true);
      const receipt={windowRef:ref,manifest,eventCount,revisionCount,byteLength:rows.length};
      // An overlapping retry on a second process reuses the resource host's identical operation.
      db.prepare('UPDATE news_freezes SET receipt=?,plan=?,file_rows=NULL,file_window=NULL WHERE operation=? AND receipt IS NULL')
        .run(JSON.stringify(receipt),JSON.stringify({req:fixed.plan.req}),operation);
      return verifyReceipt(JSON.parse(db.prepare('SELECT receipt FROM news_freezes WHERE operation=?').get(operation).receipt));
    })();
    inflight.set(operation,work);
    try { return await work; } finally { inflight.delete(operation); }
  }
  async function query(input,signal,context={}) {
    const action=['freeze','backtest'].includes(input?.action)?input.action:'query';
    const started=performance.now();
    let result;
    try {
      checkedContext(context);
      signal?.throwIfAborted();
      check(['query','freeze','backtest'].includes(input?.action),'INVALID_ARGUMENT','Choose query, freeze or backtest.');
      let data;
      if (action==='query') {
        fields(input,input.cursor!==undefined?actionKeys.next:actionKeys.first,'INVALID_ARGUMENT');
        check(input.request !== undefined || input.cursor !== undefined,'INVALID_ARGUMENT','Supply a window or a query cursor.');
        const result=page(input.request,{limit:input.page_size,cursor:input.cursor},context);
        data={items:result.items,nextCursor:result.nextCursor??null,manifest:result.metadata.manifest};
      } else {
        fields(input,actionKeys.freeze,'INVALID_ARGUMENT');
        if(action==='backtest'){
          check((input.request?.timeBasis ?? 'availableAt')==='availableAt' && (input.request?.revisionPolicy ?? 'all_revisions')==='all_revisions',
            'INVALID_ARGUMENT','A semantic backtest needs local availability times and the complete revision chain.');
          const strict={...context,purpose:'useInModel',replay:true},request={...input.request,timeBasis:'availableAt',revisionPolicy:'all_revisions'};
          const receipt=await freeze({...input,request},signal,strict);
          const recheck=()=>{
            access(request,strict,true);
            const op=digest([scopeHash(strict),input.operation_id]).slice(7);
            check(!db.prepare('SELECT 1 FROM news_freeze_refs f JOIN news_erasures x USING(source,event_id) WHERE f.operation=? LIMIT 1').get(op),
              'CONTENT_UNAVAILABLE','A replay revision was erased before publication.');
          };
          data={...receipt,dataRef:await publishReplayData(host,receipt,signal,recheck)};
        }else data=await freeze(input,signal,context);
      }
      result={status:'ok',action,observedAt:clock(),data,errors:[]};
    } catch (error) {
      const code=error.code ?? 'NEWS_QUERY_FAILED';
      const retryable=['RESOURCE_UNAVAILABLE','CONTENT_UNAVAILABLE','SQLITE_BUSY','NEWS_QUERY_FAILED'].includes(code);
      result={status:'blocked',action,observedAt:clock(),data:null,errors:[{code:String(code),message:error.message,retryable,fieldErrors:[],nextAction:null,evidenceRefs:[],
        ...(code==='MODEL_INPUT_BUDGET' && error.statistics ? {statistics:error.statistics} : {})}]};
    }
    // Local observability must not invalidate a completed resource publication or change a read result.
    try { store.observeWindow(result,performance.now()-started); } catch {}
    return result;
  }
  return {query,page,snapshot,openSnapshot};
}
