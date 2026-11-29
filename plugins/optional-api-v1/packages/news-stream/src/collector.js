import { installCoverage } from './coverage.js';
import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { NewsCatalog, sameRef } from './catalog.js';
import { pageEvidence } from './page-evidence.js';
import { SelectorPolls } from './selector-polls.js';
import { canonical, closed, connectorRegistry, digest, entity, identifier, integer, NewsError, normalizeAccess, object, requireThat } from './connectors/registry.js';
import { adapterFailure, boundedCall, remoteFailure } from './transport.js';

const max = Number.MAX_SAFE_INTEGER;
const day = 86400000;
const desiredStates = ['running','paused','retired'];
const countNames = ['requests','successfulRequests','failedRequests','rateLimitedCount','retryCount','reconnectCount',
  'overlapPollCount','recoveryPages','readCount','insertedVersionCount','duplicateCount','rejectedCount','rejectedBatches'];
const fields = {
  setup: [['source_id','source_spec','channel_id','channel_spec'], ['collector_id','collector_spec','auto_start']],
  source_put: [['source_id','source_spec'], ['expected_version']],
  channel_put: [['channel_id','channel_spec'], ['expected_version']],
  create: [['spec'], ['auto_start']],
  update: [['collector_id','spec'], ['expected_version']],
  set_state: [['collector_id','desired_state'], ['expected_version']],
  backfill: [['channel_refs','window','resource_budget'], ['time_basis','resume_token']],
};
const receipt = (clock, action, data, errors = [], status = 'ok') => ({status,action,observedAt:clock(),data,errors});
const details = error => (error instanceof NewsError ? error : remoteFailure(error)).detail;
const conflict = () => new NewsError('IDEMPOTENCY_CONFLICT', 'This operation ID already belongs to a different request.');
const lost = () => new NewsError('LEASE_LOST', 'The task no longer owns this commit.', {retryable:true});
const missing = ids => new NewsError('MISSING_CONFIGURATION', 'Required host configuration fields are missing.',
  {nextAction:{kind:'configure',target:ids[0],reason:'Configure the declared fields in the host.'}});
const leaseKey = id => 'live:' + id;
const refillKey = id => 'backfill:' + id;
const timer = (fn, delay) => { const t = setTimeout(fn, Math.max(0,Math.min(2147483647, delay))); t.unref?.(); return t; };

function validRefs(refs) {
  requireThat(Array.isArray(refs) && refs.length > 0 && refs.length <= 256, 'INVALID_INPUT', 'Select between one and 256 pinned channels.');
  refs.forEach(entity);
  requireThat(new Set(refs.map(r => canonical(r))).size === refs.length, 'INVALID_INPUT', 'Channel references may not repeat.');
}

function defaultSpec(d) {
  const intervalMs = Math.max(60000, d.minPollIntervalMs ?? 0);
  const mode = d.transports.includes('poll') ? 'poll' : 'push';
  return {mode, poll:mode === 'poll' ? {intervalMs,maxBackoffMs:Math.max(intervalMs,900000)} : null,
    retention:{eventMs:90*day,rawMs:7*day,journalMs:30*day}, recovery:{backfillWhenSupported:true}};
}

function named(source, channels) {
  const first = channels[0];
  requireThat(channels.every(ch => sameRef(ch.spec.sourceRef, first.spec.sourceRef)), 'INVALID_INPUT', 'A collector must pin one source revision.');
  return source(first.spec.sourceRef);
}

function durableCursor(value, configuration) {
  if (value == null) return;
  const secrets = Object.values(configuration).map(String).filter(Boolean);
  const walk = (item, depth) => {
    requireThat(depth < 24,'SOURCE_UNAVAILABLE','The connector checkpoint is too deeply nested.');
    if (typeof item === 'string') {
      requireThat(!secrets.some(secret => item === secret || (secret.length >= 4 && item.includes(secret)))
        && !/^\s*(Bearer|Basic)\s+\S+/i.test(item) && !/[?&](?:api[_-]?key|access_token|password|signature)=/i.test(item),
        'SOURCE_UNAVAILABLE','Credentials must not be included in durable checkpoints.');
    } else if (Array.isArray(item)) item.forEach(v => walk(v,depth+1));
    else if (object(item)) {
      for (const [key,v] of Object.entries(item)) {
        requireThat(!/authorization|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie/i.test(key),
          'SOURCE_UNAVAILABLE','Authentication fields cannot be persisted in checkpoints.');
        walk(v,depth+1);
      }
    } else requireThat(item === null || Number.isFinite(item) || typeof item === 'boolean','SOURCE_UNAVAILABLE','Expected a JSON checkpoint.');
  };
  walk(value,0);
  requireThat(Buffer.byteLength(JSON.stringify(value)) <= 65536,'SOURCE_UNAVAILABLE','Checkpoint exceeds 64 KiB.');
}

function inputShape(input) {
  requireThat(object(input) && Object.hasOwn(fields,input.action), 'INVALID_INPUT', 'Unknown control action.');
  const [needs, optional] = fields[input.action];
  closed(input, ['action','operation_id',...needs,...optional], ['action','operation_id',...needs]);
  identifier(input.operation_id,'operation_id',128);
  if (Object.hasOwn(input,'auto_start')) requireThat(typeof input.auto_start === 'boolean', 'INVALID_INPUT', 'auto_start must be boolean.');
}

export class CollectorController {
  constructor(store, {registry = connectorRegistry, clock = Date.now, configuration, bindingUsage = () => ({count:0,maxLookbackMs:0}),
    leaseMs = 30000, requestTimeoutMs = 30000, accessTtlMs = 60000, maintenanceMs = 60000} = {}) {
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.clock = clock;
    this.owner = randomUUID();
    this.leaseMs = integer(leaseMs, 30, 2147483647,'leaseMs');
    this.requestTimeoutMs = integer(requestTimeoutMs,1,2147483647,'requestTimeoutMs');
    this.accessTtlMs = integer(accessTtlMs,1,2147483647,'accessTtlMs');
    this.maintenanceMs = integer(maintenanceMs,1,2147483647,'maintenanceMs');
    this.lastMaintenance = -Infinity;
    this.workers = new Map();
    this.backfills = new Map();
    this.probes = new Map();
    this.active = false;
    this.selectorPolls = new SelectorPolls(this.db);
    this.catalog = new NewsCatalog(store,registry,{clock,configuration,bindingUsage,runtime:(def,ch) => this.runtime(def,ch),
      historyRange:ref => this.store.historyRange?.(ref)});
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS news_collector_leases (
        id TEXT PRIMARY KEY, owner TEXT, epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_control_receipts (
        operation TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_collector_runtime (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_request_limits (
        id TEXT PRIMARY KEY, next_request INTEGER NOT NULL, throttled_until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_quota_windows (id TEXT PRIMARY KEY, remaining INTEGER NOT NULL, reset_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS news_connector_blocks (id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS news_pending_ack (id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS news_live_scopes (id TEXT PRIMARY KEY, scope TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS news_collection_gaps (
        id INTEGER PRIMARY KEY, collector_id TEXT NOT NULL, revision INTEGER NOT NULL,
        start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, state TEXT NOT NULL, progress TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS news_collection_gap_open ON news_collection_gaps(collector_id,revision) WHERE state='pending';
      CREATE TABLE IF NOT EXISTS news_gap_errors (gap_id INTEGER PRIMARY KEY, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS news_page_observations (
        id INTEGER PRIMARY KEY, operation TEXT NOT NULL, mode TEXT NOT NULL,
        expires_at INTEGER NOT NULL, evidence TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS news_page_expiry ON news_page_observations(expires_at);
      CREATE TABLE IF NOT EXISTS news_collection_metrics (
        id TEXT NOT NULL, metric TEXT NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY(id,metric)
      );
      CREATE TABLE IF NOT EXISTS news_backfill_runs (
        operation TEXT PRIMARY KEY, hash TEXT NOT NULL, scope TEXT NOT NULL, lineage TEXT NOT NULL,
        run_id TEXT NOT NULL, channels TEXT NOT NULL, progress TEXT NOT NULL, resume_token TEXT UNIQUE,
        resumed_by TEXT, finished INTEGER NOT NULL DEFAULT 0
      );`);
    installCoverage(this);
  }

  discover(input) {
    try { return receipt(this.clock,'discover',this.store.transaction(() => this.catalog.discover(input),{readOnly:true})); }
    catch (error) { return receipt(this.clock,'discover',null,[details(error)],'blocked'); }
  }

  async collect(input, signal, execution) {
    const action = input?.action;
    try {
      if (action === 'list' || action === 'read') {
        return receipt(this.clock,action,this.store.transaction(() => action === 'list' ? this.list(input) : this.read(input),{readOnly:true}));
      }
      inputShape(input);
      const hash = digest(input);
      const prior = this.prior(input.operation_id, hash);
      if (prior) return prior;
      if (action === 'backfill') return await this.backfill(input, hash, signal, execution);
      const result = this.store.transaction(() => {
        const previous = this.prior(input.operation_id, hash);
        if (previous) return previous;
        requireThat(!this.db.prepare('SELECT 1 FROM news_backfill_runs WHERE operation=?').get(input.operation_id),
          'IDEMPOTENCY_CONFLICT','This operation ID already belongs to a backfill.');
        if (signal?.aborted) throw new NewsError('CANCELLED','The request was cancelled.');
        const response = receipt(this.clock, action, this.command(input));
        this.save(input.operation_id, hash, response);
        return response;
      });
      if (this.active) this.kick();
      return result;
    } catch (error) { return receipt(this.clock,action ?? 'invalid',null,[details(error)],'blocked'); }
  }

  prior(id, hash) {
    const row = this.db.prepare('SELECT hash,result FROM news_control_receipts WHERE operation=?').get(id);
    if (!row) return null;
    if (row.hash !== hash) throw conflict();
    return JSON.parse(row.result);
  }

  save(id, hash, response) {
    this.db.prepare('INSERT INTO news_control_receipts VALUES (?,?,?)').run(id,hash,JSON.stringify(response));
  }

  read(input) {
    closed(input,['action','collector_id']);
    const definition = this.catalog.collector(identifier(input.collector_id));
    return {definition,runtime:this.runtime(definition),activeBackfillRuns:this.activeBackfills(definition.spec.channelRefs)};
  }

  list(input) {
    closed(input,['action','desired_state','page_size','cursor'],['action']);
    let desired = input.desired_state ?? null;
    if (input.cursor !== undefined) {
      closed(input,['action','cursor','page_size'],['action','cursor']);
      const cur = this.catalog.decode(input.cursor);
      requireThat(cur.kind === 'collectors','CURSOR_MISMATCH','Expected a collector list cursor.');
      desired = cur.filter.desired;
    }
    requireThat(desired === null || desiredStates.includes(desired),'INVALID_INPUT','Unknown desired state.');
    const items = this.catalog.all('collector').filter(d => desired === null || d.desiredState === desired);
    const page = this.catalog.page(items,input,{desired},this.catalog.catalogRevision(),'collectors');
    return {items:page.items.map(definition => ({definition,runtime:this.runtime(definition)})),nextCursor:page.nextCursor};
  }

  activeBackfills(refs) {
    const rows = this.db.prepare(`SELECT b.run_id,b.channels FROM news_backfill_runs b JOIN news_collector_leases l
      ON l.id=('backfill:' || b.operation) WHERE b.finished=0 AND l.owner IS NOT NULL AND l.expires_at>? ORDER BY b.operation`).all(this.clock());
    return rows.filter(r => JSON.parse(r.channels).some(ch => refs.some(ref => sameRef(ref,ch)))).map(r => r.run_id);
  }

  dependencies(refs) {
    if (!refs.length) return {affectedCollectorRefs:[],affectedBindingCount:0};
    const active = this.catalog.covering(refs);
    return {affectedCollectorRefs:active.map(c => c.ref),affectedBindingCount:this.catalog.bindingUsage(refs).count};
  }

  putSource(id, spec, expectedVersion) {
    identifier(id);
    this.catalog.validateSource(spec);
    const prev = this.catalog.find('source',id);
    requireThat(!prev || (prev.spec.connectorId === spec.connectorId && prev.spec.configurationProfileId === spec.configurationProfileId),
      'VERSION_CONFLICT','A change of connector or profile requires a new source ID.');
    const source = this.catalog.put('source',id,{spec},expectedVersion);
    const affected = prev && !sameRef(prev.ref,source.ref) ? this.historicalChannels(id, true) : [];
    return {source,created:!prev,...this.dependencies(affected)};
  }

  historicalChannels(id, bySource = false) {
    return this.db.prepare('SELECT * FROM news_definitions WHERE kind=?').all('channel').filter(row =>
      bySource ? JSON.parse(row.value).spec.sourceRef.id === id : row.id === id).map(row => ({id:row.id,revision:row.revision}));
  }

  putChannel(id, spec, expectedVersion) {
    identifier(id);
    this.catalog.validateChannel(spec);
    const prev = this.catalog.find('channel',id);
    requireThat(!prev || prev.spec.sourceRef.id === spec.sourceRef.id,'VERSION_CONFLICT','A different source requires a new channel ID.');
    const affected = prev ? this.historicalChannels(id) : [];
    const channel = this.catalog.put('channel',id,{spec},expectedVersion);
    return {channel,created:!prev,...this.dependencies(prev && !sameRef(prev.ref,channel.ref) ? affected : [])};
  }

  inspectSpec(spec) {
    closed(spec,['channelRefs','mode','poll','retention','recovery']);
    validRefs(spec.channelRefs);
    const channels = spec.channelRefs.map(r => this.catalog.channel(r));
    const source = named(r => this.catalog.source(r),channels);
    const {description} = this.registry.get(source.spec.connectorId);
    requireThat(description.transports.includes(spec.mode),'UNSUPPORTED_TRANSPORT','The selected connector does not implement this transport.');
    requireThat(channels.every(c => c.spec.state === 'active' && this.catalog.channel(c.ref.id).spec.state === 'active'),
      'PERMISSION_DENIED','A selected channel is retired.');
    if (spec.mode === 'poll') {
      closed(spec.poll,['intervalMs','maxBackoffMs']);
      integer(spec.poll.intervalMs,description.minPollIntervalMs ?? 1,2147483647,'poll.intervalMs');
      integer(spec.poll.maxBackoffMs,spec.poll.intervalMs,2147483647,'poll.maxBackoffMs');
    } else requireThat(spec.poll === null,'INVALID_INPUT','Push collectors require poll=null.');
    closed(spec.retention,['eventMs','rawMs','journalMs']);
    Object.entries(spec.retention).forEach(([key,n]) => integer(n,1,max,'retention.'+key));
    closed(spec.recovery,['backfillWhenSupported']);
    requireThat(typeof spec.recovery.backfillWhenSupported === 'boolean','INVALID_INPUT','Invalid recovery policy.');
    return {channels,source,description};
  }

  keepCommitments(old, newSpec, desiredState) {
    const refs = [...(old?.spec.channelRefs ?? []), ...newSpec.channelRefs];
    for (const ref of refs) {
      const lookback = this.catalog.bindingUsage([ref]).maxLookbackMs;
      if (!lookback) continue;
      const other = this.catalog.covering([ref]).filter(c => c.ref.id !== old?.ref.id).map(c => c.spec.retention.eventMs);
      const included = desiredState !== 'retired' && newSpec.channelRefs.some(r => sameRef(r,ref));
      requireThat(Math.max(0,...other,included ? newSpec.retention.eventMs : 0) >= lookback,
        'RETENTION_CONFLICT','The change would break an existing binding lookback.',{path:'retention.eventMs'});
    }
  }

  checks(spec) {
    const {source,description} = this.inspectSpec(spec);
    this.checkContract(description);
    const {missing:ids} = this.catalog.sourceSettings(source);
    const right = this.catalog.sourceAccess(source).collect;
    requireThat(right.status !== 'denied','PERMISSION_DENIED','The selected source denies collection.');
    if (ids.length) {
      const error = missing(ids);
      error.detail.fieldErrors = ids.map(id => ({path:id,message:'Missing required host configuration.'}));
      return [error.detail];
    }
    if (right.status === 'unknown' && typeof this.registry.get(description.id).adapter.checkAccess !== 'function') {
      return [new NewsError('PERMISSION_DENIED','The connector has no verified collection grant.').detail];
    }
    return [];
  }

  command(i) {
    if (i.action === 'source_put') return this.putSource(i.source_id,i.source_spec,i.expected_version);
    if (i.action === 'channel_put') return this.putChannel(i.channel_id,i.channel_spec,i.expected_version);
    let source, channel, old;
    let spec = i.spec;
    const id = identifier(i.collector_id ?? ('collector-' + digest(i.operation_id).slice(0,24)), 'collector_id');
    let desired = i.auto_start === false ? 'paused' : 'running';
    if (i.action === 'setup') {
      ({source} = this.putSource(i.source_id,i.source_spec));
      closed(i.channel_spec,['label','selector','state']);
      ({channel} = this.putChannel(i.channel_id,{...i.channel_spec,sourceRef:source.ref}));
      const config = i.collector_spec ?? defaultSpec(this.registry.get(source.spec.connectorId).description);
      closed(config,['mode','poll','retention','recovery']);
      spec = {...config,channelRefs:[channel.ref]};
    }
    if (i.action === 'create' || i.action === 'setup') {
      requireThat(!this.catalog.find('collector',id),'VERSION_CONFLICT','This collector ID already exists.');
    } else {
      old = this.catalog.collector(id);
      desired = i.desired_state ?? old.desiredState;
      requireThat(desiredStates.includes(desired),'INVALID_INPUT','Unknown desired state.');
      requireThat(old.desiredState !== 'retired' || (i.action === 'set_state' && desired === 'retired'),
        'VERSION_CONFLICT','A retired collector is terminal.');
      if (i.action === 'set_state') spec = old.spec;
    }
    if (i.action !== 'set_state' && desired !== 'retired') {
      const {source,description} = this.inspectSpec(spec);
      if (description.exclusivePollProfile) {
        const another = this.catalog.all('collector').some(other => {
          if (other.ref.id === id || other.desiredState === 'retired') return false;
          const ref = this.catalog.channel(other.spec.channelRefs[0]).spec.sourceRef;
          const configured = this.catalog.source(ref).spec;
          return configured.connectorId === source.spec.connectorId && configured.configurationProfileId === source.spec.configurationProfileId;
        });
        requireThat(!another,'SOURCE_CONFLICT','This configuration profile already has a collector owning its upstream cursor.');
      }
    }
    const checks = desired !== 'running' && i.action === 'set_state' ? [] : this.checks(spec);
    this.keepCommitments(old,spec,desired);
    const collector = this.catalog.put('collector',id,{spec,desiredState:desired},i.expected_version);
    if (!old || !sameRef(old.ref,collector.ref)) {
      const observedState = desired === 'running' ? (checks.length ? 'auth_blocked' : 'starting') : desired;
      const changedScope = old && canonical(old.spec.channelRefs) !== canonical(spec.channelRefs);
      this.record(collector,{observedState,blockers:checks,nextAttemptAt:null,ownerEpoch:null,effectiveIntervalMs:spec.poll?.intervalMs ?? null,
        ...(changedScope ? {lastSuccessfulReadAt:null,heartbeatAt:null,lastCommittedPosition:null,lastPageEvidence:null} : {})});
      if (changedScope) {
        this.db.prepare('DELETE FROM news_pending_ack WHERE id=?').run(leaseKey(id));
        this.db.prepare('DELETE FROM news_selector_reads WHERE collector=?').run(id);
      }
    }
    const runtime = this.runtime(collector);
    if (i.action === 'setup') return {source,channel,collector,runtime,checks};
    if (i.action === 'update') return {collector,runtime,checks,reconfigurationState:desired === 'running' ? 'reconciling' : 'applied'};
    if (i.action === 'set_state') return {collector,runtime,activeBackfillRuns:this.activeBackfills(spec.channelRefs),checks};
    return {collector,runtime,checks};
  }

  recorded(id) {
    const row = this.db.prepare('SELECT value FROM news_collector_runtime WHERE id=?').get(id);
    return row ? JSON.parse(row.value) : null;
  }

  metric(job, changes, replace = false) {
    this.store.transaction(() => {
      this.assertLease(job);
      const update = replace ? 'excluded.amount' : 'amount+excluded.amount';
      const stmt = this.db.prepare('INSERT INTO news_collection_metrics VALUES (?,?,?) ON CONFLICT(id,metric) DO UPDATE SET amount=' + update);
      for (const [key,amount] of Object.entries(changes)) if (Number.isSafeInteger(amount) && amount >= 0) stmt.run(job.id,key,amount);
    });
  }

  metrics(def) {
    const entries = this.db.prepare('SELECT metric,amount FROM news_collection_metrics WHERE id=?').all(leaseKey(def.ref.id));
    const values = Object.fromEntries(entries.map(e => [e.metric,e.amount]));
    const result = Object.fromEntries(countNames.map(name => [name,values[name] ?? 0]));
    const completed = result.successfulRequests + result.failedRequests;
    const databaseBytes = this.db.prepare('SELECT page_count*page_size AS bytes FROM pragma_page_count,pragma_page_size').get().bytes;
    return {...result,databaseBytes,requestSuccessRate:completed ? result.successfulRequests/completed : null,
      lastRequestDurationMs:values.lastRequestDurationMs ?? null,checkpointLagMs:values.checkpointAt == null ? null : Math.max(0,this.clock()-values.checkpointAt)};
  }

  record(def, patch) {
    const prior = this.recorded(def.ref.id);
    const value = {observedState:def.desiredState === 'running' ? 'starting' : def.desiredState,
      heartbeatAt:null,lastSuccessfulReadAt:null,ownerEpoch:null,lastCommittedPosition:null,effectiveIntervalMs:def.spec.poll?.intervalMs ?? null,
      nextAttemptAt:null,blockers:[],...prior,...patch,observedAt:this.clock()};
    this.db.prepare(`INSERT INTO news_collector_runtime VALUES (?,?,?) ON CONFLICT(id)
      DO UPDATE SET revision=excluded.revision,value=excluded.value`).run(def.ref.id,def.ref.revision,JSON.stringify(value));
    return value;
  }

  runtime(def,channel) {
    const prior = this.recorded(def.ref.id);
    const r = prior ? {...prior,metrics:this.metrics(def)} : null;
    if (r && def.desiredState === 'running' && ['starting','running','recovering','backing_off','degraded','auth_blocked'].includes(r.observedState)) {
      const l = this.lease(leaseKey(def.ref.id));
      if ((!l?.owner || l.expires_at <= this.clock()) && this.clock() - r.observedAt >= this.leaseMs)
        return {...r,observedState:'unknown',ownerEpoch:null,blockers:[new NewsError('RUNTIME_NOT_RESIDENT','No current collection lease.').detail]};
    }
    const gap = this.db.prepare("SELECT g.state,e.detail FROM news_collection_gaps g LEFT JOIN news_gap_errors e ON e.gap_id=g.id WHERE g.collector_id=? AND g.revision=? AND g.state IN ('pending','unknown') ORDER BY g.id DESC LIMIT 1")
      .get(def.ref.id,def.ref.revision);
    if (r && gap) {
      const issue = gap.detail ? JSON.parse(gap.detail) : new NewsError('HISTORY_UNAVAILABLE',
        gap.state === 'unknown' ? 'A recorded collection gap has no verified replay.' : 'A recorded collection gap is awaiting enumeration.').detail;
      return this.selectorPolls.runtime(def,{...r,blockers:[...r.blockers,issue]},channel);
    }
    return this.selectorPolls.runtime(def,r,channel);
  }
lease(id) { return this.db.prepare('SELECT * FROM news_collector_leases WHERE id=?').get(id); }

  claim(id) {
    return this.store.transaction(() => {
      const now = this.clock();
      const current = this.lease(id);
      if (current?.owner && current.expires_at > now) return null;
      const epoch = (current?.epoch ?? 0) + 1;
      this.db.prepare(`INSERT INTO news_collector_leases VALUES (?,?,?,?) ON CONFLICT(id)
        DO UPDATE SET owner=excluded.owner,epoch=excluded.epoch,expires_at=excluded.expires_at`).run(id,this.owner,epoch,now + this.leaseMs);
      return {id,epoch};
    });
  }

  assertLease(job, checkScope = false) {
    if (job.abort.signal.aborted) throw lost();
    const l = this.lease(job.id);
    if (l?.owner !== this.owner || l.epoch !== job.epoch || l.expires_at <= this.clock()) throw lost();
    if (job.def) {
      const current = this.catalog.collector(job.def.ref.id);
      if (current.desiredState !== 'running' || !sameRef(job.def.ref,current.ref)) throw lost();
    }
    if (checkScope) this.catalog.resolveAccess(job.refs,'collect');
  }

  renew(job) {
    this.assertLease(job);
    this.db.prepare('UPDATE news_collector_leases SET expires_at=? WHERE id=? AND epoch=? AND owner=?')
      .run(this.clock()+this.leaseMs,job.id,job.epoch,this.owner);
  }

  release(job) {
    this.db.prepare('UPDATE news_collector_leases SET owner=NULL,expires_at=0 WHERE id=? AND epoch=? AND owner=?').run(job.id,job.epoch,this.owner);
  }

  updateRuntime(job, patch) {
    this.store.transaction(() => {
      this.assertLease(job);
      this.record(job.def,{ownerEpoch:job.epoch,...patch});
    });
  }

  activate() {
    if (this.active) return {active:true,restoredCollectorCount:0,blockers:[]};
    this.active = true;
    this.activation = new AsyncResource('news-collector-lifecycle');
    this.unsubscribe = this.registry.subscribe(() => { if (this.active) this.kick(); });
    const restoredCollectorCount = this.reconcile();
    this.heartbeat = setInterval(() => this.activation.runInAsyncScope(() => this.kick()),
      Math.max(10,Math.min(Math.floor(this.leaseMs/3),10000)));
    this.heartbeat.unref?.();
    return {active:true,restoredCollectorCount,blockers:[]};
  }

  kick() {
    try { return this.reconcile(); }
    catch { return 0; } // An unavailable SQLite writer is retried on the next lifecycle heartbeat.
  }

  reconcile() {
    if (!this.active) return 0;
    const definitions = this.catalog.all('collector');
    for (const job of this.workers.values()) {
      const current = definitions.find(def => def.ref.id === job.def.ref.id);
      const registered = this.registry.list().find(e => e.description.id === job.entry?.description.id);
      if (!current || !sameRef(current.ref,job.def.ref) || current.desiredState !== 'running' || registered !== job.entry) {
        this.stopWorker(job);
        continue;
      }
      try {
        this.store.transaction(() => this.renew(job));
        if (job.settings) {
          const currentSettings = this.catalog.sourceSettings(job.settings.source);
          const changed = currentSettings.missing.length || Object.keys(currentSettings.values).some(k => currentSettings.values[k] !== job.settings.values[k]);
          const retired = job.refs.some(r => this.catalog.channel(r.id).spec.state === 'retired');
          if (changed || retired) { this.stopWorker(job); continue; }
        }
        if (job.startedReading) this.queueRecovery(job);
      }
      catch { this.stopWorker(job); }
    }
    let restored = 0;
    for (const def of definitions) {
      if (def.desiredState !== 'running' || this.workers.has(def.ref.id)) continue;
      const source = this.catalog.source(this.catalog.channel(def.spec.channelRefs[0]).spec.sourceRef);
      let entry;
      try { entry = this.registry.get(source.spec.connectorId); }
      catch (error) {
        if (this.recorded(def.ref.id)?.observedState !== 'failed') this.record(def,{observedState:'failed',ownerEpoch:null,blockers:[details(error)]});
        continue;
      }
      const lease = this.claim(leaseKey(def.ref.id));
      if (!lease) continue;
      const job = {...lease,def,entry,refs:def.spec.channelRefs,abort:new AbortController(),failures:0,task:null,timer:null};
      this.workers.set(def.ref.id,job);
      const previous = this.recorded(def.ref.id);
      if (previous?.lastSuccessfulReadAt !== null && previous?.lastSuccessfulReadAt !== undefined && previous.lastSuccessfulReadAt < this.clock()) {
        this.noteGap(job,previous.lastSuccessfulReadAt);
      }
      this.schedule(job,0);
      restored++;
    }
    if (this.clock() - this.lastMaintenance >= this.maintenanceMs) {
      this.lastMaintenance = this.clock();
      this.prune();
    }
    return restored;
  }

  prune() {
    this.db.prepare('DELETE FROM news_page_observations WHERE expires_at<=?').run(this.clock());
    if (!this.store.prune) return;
    // Remember the final policy on a revision even after its collector switches to another scope.
    const byCollector = new Map();
    for (const row of this.db.prepare("SELECT id,value FROM news_definitions WHERE kind='collector' ORDER BY id,revision").iterate()) {
      const {spec} = JSON.parse(row.value);
      for (const ref of spec.channelRefs) byCollector.set(canonical([row.id,ref]),{ref,...spec.retention});
    }
    const policies = new Map();
    for (const entry of byCollector.values()) {
      const key = canonical(entry.ref);
      const policy = policies.get(key) ?? {ref:entry.ref,eventMs:0,rawMs:0,journalMs:0};
      for (const name of ['eventMs','rawMs','journalMs']) policy[name] = Math.max(policy[name],entry[name]);
      policies.set(key,policy);
    }
    const all = [...policies.values()];
    for (const p of all) p.eventMs = Math.max(p.eventMs,this.catalog.bindingUsage([p.ref]).maxLookbackMs);
    for (const [duration,before] of [['eventMs','eventBefore'],['rawMs','rawBefore'],['journalMs','journalBefore']]) {
      // An event which belongs to several channels can expire only when every applicable policy permits it.
      for (const age of new Set(all.map(p => p[duration]))) {
        const cutoff = this.clock() - age;
        if (cutoff <= 0) continue;
        const refs = all.filter(p => p[duration] <= age).map(p => p.ref);
        this.store.prune({channelRefs:refs,[before]:cutoff});
      }
    }
  }

  stopWorker(job) {
    clearTimeout(job.timer);
    clearTimeout(job.recoveryTimer);
    job.abort.abort(lost());
    if (!job.task) this.dropWorker(job);
  }

  dropWorker(job) {
    this.release(job);
    if (this.workers.get(job.def.ref.id) === job) this.workers.delete(job.def.ref.id);
  }

  schedule(job, delay) {
    if (!this.active || job.abort.signal.aborted) return;
    this.activation.runInAsyncScope(() => {
      job.timer = timer(() => {
        job.task = this.cycle(job).then(wait => {
          job.task = null;
          if (job.abort.signal.aborted || !this.active) {
            this.dropWorker(job);
            if (this.active) this.kick();
          } else this.schedule(job,wait);
        }).catch(() => {
          job.task = null;
          this.dropWorker(job);
        });
      },delay);
    });
  }

  async dispose() {
    this.active = false;
    clearInterval(this.heartbeat);
    this.unsubscribe?.();
    const pending = [];
    for (const job of this.workers.values()) {
      this.stopWorker(job);
      if (job.task) pending.push(job.task);
      if (job.recoveryTask) pending.push(job.recoveryTask);
    }
    for (const job of this.backfills.values()) {
      job.abort.abort(new NewsError('CANCELLED','The host is closing.'));
      pending.push(job.task);
    }
    await Promise.allSettled(pending);
    this.probes.clear();
    this.activation?.emitDestroy();
    this.activation = null;
  }

  reserve(d, rateScope) {
    this.store.transaction(() => {
      const now = this.clock();
      if (rateScope) {
        const scoped = this.db.prepare('SELECT throttled_until FROM news_request_limits WHERE id=?').get(rateScope);
        if (scoped?.throttled_until > now) {
          const error = new NewsError('RATE_LIMITED','This publisher requested a pause.',{retryable:true});
          error.retryAfterMs = scoped.throttled_until-now;
          error.local = true;
          error.rateScope = rateScope;
          throw error;
        }
      }
      const current = this.db.prepare('SELECT * FROM news_request_limits WHERE id=?').get(d.id);
      const quota = this.db.prepare('SELECT remaining,reset_at FROM news_quota_windows WHERE id=? AND reset_at>?').get(d.id,now);
      const available = Math.max(current?.throttled_until ?? 0,current?.next_request ?? 0,quota?.remaining === 0 ? quota.reset_at : 0);
      if (available > now) {
        const wait = new NewsError('RATE_LIMITED','Waiting for the shared source quota.',{retryable:true});
        wait.retryAfterMs = available - now;
        wait.local = true;
        throw wait;
      }
      let spacing = d.maxRequestsPerMinute ? Math.ceil(60000/d.maxRequestsPerMinute) : 0;
      if (quota) {
        this.db.prepare('UPDATE news_quota_windows SET remaining=remaining-1 WHERE id=?').run(d.id);
        spacing = Math.max(spacing,Math.ceil((quota.reset_at-now)/quota.remaining));
      }
      this.db.prepare(`INSERT INTO news_request_limits VALUES (?,?,0) ON CONFLICT(id)
        DO UPDATE SET next_request=excluded.next_request`).run(d.id,now + spacing);
    });
  }

  limit(d, wait) {
    this.db.prepare(`INSERT INTO news_request_limits VALUES (?,0,?) ON CONFLICT(id)
      DO UPDATE SET throttled_until=MAX(throttled_until,excluded.throttled_until)`).run(d.id,this.clock()+wait);
  }

  observeQuota(d, report) {
    if (!object(report) || !Number.isSafeInteger(report.remaining) || report.remaining < 0 || !Number.isSafeInteger(report.resetAt)) return;
    const now = this.clock();
    const untilReset = report.resetAt-now;
    if (untilReset <= 0) return;
    // Spread the remaining requests over the rest of the quota window before the upstream starts rejecting calls.
    this.store.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM news_quota_windows WHERE id=?').get(d.id);
      if (previous && previous.reset_at > report.resetAt) return;
      const remaining = previous?.reset_at === report.resetAt ? Math.min(previous.remaining,report.remaining) : report.remaining;
      const spacing = remaining === 0 ? untilReset : Math.ceil(untilReset/(remaining+1));
      this.db.prepare('INSERT OR REPLACE INTO news_quota_windows VALUES (?,?,?)').run(d.id,remaining,report.resetAt);
      this.db.prepare('INSERT INTO news_request_limits VALUES (?,?,0) ON CONFLICT(id) DO UPDATE SET next_request=MAX(next_request,excluded.next_request)')
        .run(d.id,now+spacing);
    });
  }

  async reserveAdditional(description,signal) {
    for(;;) {
      signal.throwIfAborted();
      try {this.reserve(description);return;}
      catch(error) {
        if(error.code!=='RATE_LIMITED' || !(error.retryAfterMs>0)) throw error;
        await sleep(error.retryAfterMs,undefined,{signal});
      }
    }
  }

  checkContract(d) {
    if (d.isolateSelectors) return;
    requireThat(!this.db.prepare('SELECT 1 FROM news_connector_blocks WHERE id=? AND version=?').get(d.id,d.version),
      'CONTRACT_CHANGED','This adapter version is blocked because the verified upstream schema changed.');
  }

  noteGap(job,startAt) {
    const now = this.clock();
    if (startAt >= now) return;
    this.recordCoverage(job,job.def.spec.channelRefs,startAt,now,'disconnected');
    this.db.prepare(`INSERT OR IGNORE INTO news_collection_gaps(collector_id,revision,start_at,end_at,state)
      VALUES (?,?,?,?,'pending')`).run(job.def.ref.id,job.def.ref.revision,startAt,now);
    this.db.prepare(`UPDATE news_collection_gaps SET end_at=MAX(end_at,?) WHERE collector_id=? AND revision=? AND state='pending'
      AND progress IS NULL`).run(now,job.def.ref.id,job.def.ref.revision);
  }

  async measured(job,entry,fn,rateScope) {
    try { this.reserve(entry.description,rateScope); }
    catch (error) {
      if (error.code === 'RATE_LIMITED') this.metric(job,{rateLimitedCount:1});
      throw error;
    }
    this.metric(job,{requests:1});
    const start = performance.now();
    try {
      const result = await fn();
      this.assertLease(job);
      this.observeQuota(entry.description,result?.rateLimit);
      this.metric(job,{successfulRequests:1});
      return result;
    } catch (error) {
      if (job.abort.signal.aborted) throw job.abort.signal.reason;
      const failure = adapterFailure(error);
      if (failure.code === 'CONTRACT_CHANGED' && !entry.description.isolateSelectors) {
        this.db.prepare('INSERT OR IGNORE INTO news_connector_blocks VALUES (?,?)').run(entry.description.id,entry.description.version);
      }
      this.metric(job,{failedRequests:1,rateLimitedCount:failure.code === 'RATE_LIMITED' ? 1 : 0});
      if (failure.code === 'RATE_LIMITED') {
        failure.rateScope = rateScope;
        this.limit(rateScope ? {id:rateScope} : entry.description,Math.max(1000,failure.retryAfterMs ?? 0));
      }
      throw failure;
    } finally {
      if (!job.abort.signal.aborted) this.metric(job,{lastRequestDurationMs:Math.max(0,Math.round(performance.now()-start))},true);
    }
  }

  async permission(source, entry, job, timeout) {
    const {values,missing:ids} = this.catalog.sourceSettings(source);
    if (ids.length) { this.probes.delete(source.ref.id); throw missing(ids); }
    const cached = this.probes.get(source.ref.id);
    const same = cached && Object.keys(values).every(k => values[k] === cached.values[k]) && cached.entry === entry;
    if (typeof entry.adapter.checkAccess === 'function' && (!same || this.clock()-cached.at >= this.accessTtlMs)) {
      let result;
      try {
        result = await this.measured(job,entry,() => boundedCall(s => entry.adapter.checkAccess({source,configuration:values,signal:s}),job.abort.signal,timeout));
      } catch (e) {
        const error = remoteFailure(e);
        if (error.code === 'PERMISSION_DENIED') this.store.transaction(() => {
          this.assertLease(job);
          this.catalog.setAccess(source,{...this.catalog.sourceAccess(source),collect:{status:'denied',basis:'Authorization rejected by the source.'}},values);
        });
        throw error;
      }
      // Only retain rights, never the other content of an authentication response.
      const rights = normalizeAccess(result?.access ?? result);
      this.store.transaction(() => { this.assertLease(job); this.catalog.setAccess(source,rights,values); });
      this.probes.set(source.ref.id,{values,at:this.clock(),entry});
    }
    return values;
  }

  async context(job, refs, timeout) {
    validRefs(refs);
    const channels = refs.map(ref => this.catalog.channel(ref));
    const source = named(ref => this.catalog.source(ref),channels);
    requireThat(channels.every(c => c.spec.state === 'active' && this.catalog.channel(c.ref.id).spec.state === 'active'),
      'PERMISSION_DENIED','The channel has been retired.');
    const entry = this.registry.get(source.spec.connectorId);
    this.checkContract(entry.description);
    const configuration = await this.permission(source,entry,job,timeout);
    this.catalog.resolveAccess(refs,'collect');
    if (job.def) job.settings = {source,values:configuration};
    return {source,channels,configuration,entry};
  }

  async call(job, ctx, method, input, timeout = this.requestTimeoutMs, late) {
    this.assertLease(job,true);
    const fn = ctx.entry.adapter[method];
    requireThat(typeof fn === 'function','UNSUPPORTED_TRANSPORT','The connector method is unavailable.');
    const publisher = ['poll','onDemandFetch'].includes(method) && ctx.entry.adapter.quotaScope?.(ctx.channels[0].spec.selector);
    const rateScope = publisher ? JSON.stringify([ctx.entry.description.id,publisher]) : null;
    try {
      return await this.measured(job,ctx.entry,() => boundedCall(signal => fn.call(ctx.entry.adapter,{source:ctx.source,channels:ctx.channels,
        configuration:ctx.configuration,retainedIds:ctx.entry.description.erasurePolicy ? this.store.auditCandidates(ctx.source.ref,ctx.channels[0].ref) : [],
        reserveAdditional: signal=>this.reserveAdditional(ctx.entry.description,signal),
        ...input,signal:input.streamSignal ? AbortSignal.any([signal,input.streamSignal,job.abort.signal]) : signal}),job.abort.signal,timeout,late),rateScope);
    } catch (error) {
      if (job.abort.signal.aborted) throw job.abort.signal.reason;
      const safe = remoteFailure(error);
      if (safe.code === 'PERMISSION_DENIED') {
        if (ctx.entry.description.accessRequirements.authentication === 'none' && !ctx.entry.adapter.checkAccess) {
          // A public endpoint can refuse this network today and serve the same anonymous request later.
          throw new NewsError('SOURCE_UNAVAILABLE','The public endpoint refused the anonymous request.',{retryable:true});
        }
        this.store.transaction(() => {
          this.assertLease(job);
          this.catalog.setAccess(ctx.source,{...this.catalog.sourceAccess(ctx.source),collect:{status:'denied',basis:'The source rejected authorization.'}},ctx.configuration);
          this.probes.delete(ctx.source.ref.id);
        });
      }
      throw safe;
    }
  }

  async commit(job, ctx, batch, ingestMode, checkpoint, collectorId, onCommit) {
    requireThat(object(batch) && Array.isArray(batch.envelopes),'SOURCE_UNAVAILABLE','The connector returned an invalid batch.');
    durableCursor(checkpoint,ctx.configuration);
    const permitted = ctx.channels.map(c => c.ref);
    const polled = ctx.part?.channels ?? ctx.channels;
    const defaultRefs = polled.map(ch => ch.ref);
    const observation = pageEvidence(batch,polled,this.clock());
    const envelopes = batch.envelopes.map(envelope => {
      requireThat(object(envelope) && (!envelope.sourceRef || sameRef(envelope.sourceRef,ctx.source.ref)),
        'SOURCE_UNAVAILABLE','An upstream envelope has a different source.');
      const refs = envelope.channelRefs ?? defaultRefs;
      validRefs(refs);
      requireThat(refs.every(r => permitted.some(v => sameRef(r,v))),'SOURCE_UNAVAILABLE','An upstream envelope lies outside the requested channel scope.');
      return {...envelope,sourceRef:ctx.source.ref,channelRefs:refs,adapterVersion:ctx.entry.description.version};
    });
    try {
      return await this.store.ingestBatch({collectorId,sourceRef:ctx.source.ref,channelRefs:permitted,ownerEpoch:job.epoch,
        ingestMode,envelopes,checkpoint,signal:job.abort.signal,fence:() => this.assertLease(job,true),onCommit:result => {
          if (observation) {
            const keep = job.def?.spec.retention.journalMs ?? 30*day;
            this.db.prepare('INSERT INTO news_page_observations(operation,mode,expires_at,evidence) VALUES (?,?,?,?)')
              .run(collectorId,ingestMode,Math.min(max,observation.observedAt + keep),JSON.stringify(observation));
          }
          this.metric(job,{readCount:result.readCount,insertedVersionCount:result.insertedVersionCount,duplicateCount:result.duplicateCount,
            rejectedCount:result.rejectedCount,recoveryPages:ingestMode === 'recovery' ? 1 : 0});
          if (ingestMode === 'live' && Number.isSafeInteger(batch.checkpointAt) && batch.checkpointAt >= 0 && batch.checkpointAt <= this.clock())
            this.metric(job,{checkpointAt:batch.checkpointAt},true);
          onCommit?.(result,observation);
        }});
    } catch (error) {
      if (job.abort.signal.aborted || error instanceof NewsError) throw job.abort.signal.reason ?? error;
      if (['INVALID_EVENT','INVALID_BATCH','INVALID_CHANNEL_REFS'].includes(error?.code)) {
        this.metric(job,{rejectedBatches:1});
        throw new NewsError('INVALID_EVENT','A malformed envelope prevented this batch from advancing its checkpoint.',{retryable:true});
      }
      if (error?.code === 'STORAGE_FULL') throw new NewsError('STORAGE_FULL','The workspace SQLite volume is full.',{retryable:true});
      throw new NewsError('STORAGE_UNAVAILABLE','The event batch could not be durably committed.',{retryable:true});
    }
  }

  async acknowledge(job,ctx,checkpoint) {
    if (ctx.entry.adapter.acknowledge && checkpoint !== null && checkpoint !== undefined) {
      // A committed checkpoint remains pending until upstream acknowledges it, including across a restart.
      await this.call(job,ctx,'acknowledge',{checkpoint});
      this.store.transaction(() => {
        this.assertLease(job,true);
        this.db.prepare('DELETE FROM news_pending_ack WHERE id=?').run(job.id);
      });
    }
  }

  async poll(job,ctx) {
    const def = job.def;
    const legacy = this.liveCheckpoint(def);
    const part = ctx.entry.description.isolateSelectors && !ctx.entry.adapter.acknowledge
      ? this.store.transaction(() => this.selectorPolls.next(def,ctx.channels,legacy)) : null;
    if (part && part.state.next_at > this.clock()) return part.state.next_at - this.clock();
    if (part) ctx = {...ctx,part};
    const requestContext = part ? {...ctx,channels:part.channels} : ctx;
    const checkpoint = part ? part.checkpoint : legacy;
    if (checkpoint !== null && ctx.entry.description.overlapMs > 0) this.metric(job,{overlapPollCount:1});
    let batch;
    try {
      batch = await this.call(job,requestContext,'poll',{checkpoint,...(part ? {attributionChannels:ctx.channels} : {}),budget:{maxPages:1,maxBytes:4*1024*1024,maxDurationMs:this.requestTimeoutMs},
        overlapMs:ctx.entry.description.overlapMs ?? 0});
      requireThat(object(batch),'SOURCE_UNAVAILABLE','Invalid polling response.');
      const data = batch.notModified && !batch.envelopes ? {...batch,envelopes:[]} : batch;
      await this.commitLive(job,ctx,data,batch.nextCheckpoint ?? checkpoint);
    } catch (error) {
      const publisherLimit = error.code === 'RATE_LIMITED' && error.rateScope;
      if (!part || job.abort.signal.aborted || (!publisherLimit && !['SOURCE_UNAVAILABLE','CONTRACT_CHANGED','CONTENT_UNAVAILABLE','RESOURCE_BUDGET','INVALID_EVENT'].includes(error.code))) throw error;
      const {intervalMs,maxBackoffMs} = def.spec.poll;
      const backoff = Math.max(error.retryAfterMs ?? 0,Math.min(maxBackoffMs,intervalMs * 2 ** Math.min(part.state.failures,20)));
      this.store.transaction(() => {
        this.assertLease(job,true);
        this.selectorPolls.failure(part,this.clock(),this.clock()+backoff,error.detail);
        this.metric(job,{retryCount:1});
      });
      return intervalMs;
    }
    const quota = this.db.prepare('SELECT next_request FROM news_request_limits WHERE id=?').get(ctx.entry.description.id);
    return Math.max(def.spec.poll.intervalMs,!part && Number.isSafeInteger(batch.nextIntervalMs) ? Math.min(2147483647,batch.nextIntervalMs) : 0,
      (quota?.next_request ?? 0) - this.clock());
  }

  async commitLive(job,ctx,data,checkpoint) {
    await this.commit(job,ctx,data,'live',checkpoint,job.def.ref.id,(result,observation) => {
      const now = this.clock(), previous=ctx.part ? ctx.part.state.successful_at : this.recorded(job.def.ref.id)?.lastSuccessfulReadAt;
      const cadence=Math.max(job.def.spec.poll?.intervalMs ?? 0,this.leaseMs, data.nextIntervalMs ?? 0);
      const coverageReason=data.windowGap ? 'provider_window_gap' : now-previous>cadence*2 ? 'observation_gap' : 'observed';
      this.recordCoverage(job,(ctx.part?.channels ?? ctx.channels).map(channel=>channel.ref),previous,now,coverageReason);
      if (ctx.part) {
        const interval = Math.max(job.def.spec.poll.intervalMs,Number.isSafeInteger(data.nextIntervalMs) ? data.nextIntervalMs : 0);
        this.selectorPolls.success(ctx.part,now,now+Math.min(interval,2147483647),checkpoint,data.windowGap);
      }
      if (data.windowGap === true) {
        const previous = ctx.part ? ctx.part.state.successful_at : this.recorded(job.def.ref.id)?.lastSuccessfulReadAt;
        if (previous != null) {
          // These are local observation times. A history query over those times cannot prove coverage of a publisher's rolling feed.
          const gap = this.db.prepare(`INSERT INTO news_collection_gaps(collector_id,revision,start_at,end_at,state)
            VALUES (?,?,?,?,'unknown')`).run(job.def.ref.id,job.def.ref.revision,Math.min(previous,now),now);
          const issue = new NewsError('HISTORY_UNAVAILABLE','Two observed source windows had no overlapping event IDs. Coverage between reads is unverified.');
          this.db.prepare('INSERT INTO news_gap_errors VALUES (?,?)').run(gap.lastInsertRowid,JSON.stringify(issue.detail));
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO news_live_scopes VALUES (?,?)').run(job.def.ref.id,canonical(job.def.spec.channelRefs));
      this.record(job.def,{observedState:'running',heartbeatAt:now,lastSuccessfulReadAt:now,ownerEpoch:job.epoch,lastPageEvidence:observation,
        lastCommittedPosition:result.lastCommittedPosition ?? this.recorded(job.def.ref.id)?.lastCommittedPosition ?? null,blockers:[]});
      if (ctx.entry.adapter.acknowledge && checkpoint !== null && checkpoint !== undefined) {
        this.db.prepare('INSERT OR REPLACE INTO news_pending_ack VALUES (?,?)').run(job.id,JSON.stringify(checkpoint));
      }
    });
    await this.acknowledge(job,ctx,checkpoint);
    job.startedReading = true;
    this.queueRecovery(job);
  }
liveCheckpoint(def) {
    const row = this.db.prepare('SELECT scope FROM news_live_scopes WHERE id=?').get(def.ref.id);
    return row?.scope === canonical(def.spec.channelRefs) ? this.store.checkpoint(def.ref.id) : null;
  }

  async stream(job,ctx) {
    const d = ctx.entry.description;
    const session = new AbortController();
    const close = stream => stream?.close?.();
    if (job.streamAttempts || this.liveCheckpoint(job.def) !== null) this.metric(job,{reconnectCount:1});
    job.streamAttempts = (job.streamAttempts ?? 0) + 1;
    const stream = await this.call(job,ctx,'openStream',{checkpoint:this.liveCheckpoint(job.def),streamSignal:session.signal},this.requestTimeoutMs,close);
    try {
      requireThat(typeof stream?.events?.[Symbol.asyncIterator] === 'function' && typeof stream.close === 'function',
        'UNSUPPORTED_TRANSPORT','A push connector must return an async stream and close method.');
      const it = stream.events[Symbol.asyncIterator]();
      const opened = this.clock();
      let lastPermission = opened;
      this.updateRuntime(job,{observedState:'running',heartbeatAt:opened,blockers:[],nextAttemptAt:null});
      job.startedReading = true;
      this.queueRecovery(job);
      while (!job.abort.signal.aborted) {
        const since = this.clock() - opened;
        const remaining = (d.connectionLifetimeMs ?? day) - since;
        if (remaining <= 0) break;
        const ttl = d.heartbeatTimeoutMs ?? 60000;
        let item;
        try { item = await boundedCall(() => it.next(),job.abort.signal,Math.min(ttl,remaining)); }
        catch (error) {
          if (!job.abort.signal.aborted && this.clock()-opened >= (d.connectionLifetimeMs ?? day)) break;
          throw error;
        }
        this.assertLease(job,true);
        if (item.done) throw new NewsError('SOURCE_UNAVAILABLE','The upstream stream ended.',{retryable:true});
        const now = this.clock();
        if (now - lastPermission >= this.accessTtlMs) {
          const refreshed = await this.context(job,job.refs,this.requestTimeoutMs);
          if (canonical(refreshed.configuration) !== canonical(ctx.configuration)) break;
          lastPermission = now;
        }
        if (item.value?.type === 'heartbeat') {
          const from=this.recorded(job.def.ref.id)?.heartbeatAt ?? opened;
          this.recordCoverage(job,job.def.spec.channelRefs,from,now,now-from>this.leaseMs*2?'observation_gap':'observed');
          this.updateRuntime(job,{observedState:'running',heartbeatAt:now});
          continue;
        }
        const batch = Array.isArray(item.value?.envelopes) ? item.value : {envelopes:[item.value],nextCheckpoint:item.value?.upstreamCursor};
        await this.commitLive(job,ctx,batch,batch.nextCheckpoint ?? this.liveCheckpoint(job.def));
      }
      this.noteGap(job,this.recorded(job.def.ref.id)?.heartbeatAt ?? opened);
      return 0;
    } finally {
      session.abort();
      await boundedCall(() => close(stream),undefined,Math.min(this.requestTimeoutMs,2000)).catch(() => {});
    }
  }

  queueRecovery(job) {
    if (job.recoveryTask || job.recoveryTimer || job.abort.signal.aborted) return;
    const pending = this.db.prepare("SELECT id FROM news_collection_gaps WHERE collector_id=? AND revision=? AND state='pending' LIMIT 1")
      .get(job.def.ref.id,job.def.ref.revision);
    if (!pending) return;
    const delay = Math.max(1,(job.recoveryNext ?? 0) - this.clock());
    job.recoveryTimer = timer(() => {
      job.recoveryTimer = null;
      if (job.abort.signal.aborted) return;
      job.recoveryTask = this.recover(job).then(() => {
        job.recoveryNext = this.clock() + 100;
      },error => {
        if (job.abort.signal.aborted || error?.code === 'LEASE_LOST') return;
        const failure = error instanceof NewsError ? error : remoteFailure(error);
        job.recoveryNext = this.clock() + Math.max(1000,failure.retryAfterMs ?? 0);
        this.store.transaction(() => {
          this.assertLease(job);
          if (failure.code === 'HISTORY_UNAVAILABLE')
            this.db.prepare("UPDATE news_collection_gaps SET state='unknown' WHERE id=?").run(pending.id);
          this.db.prepare('INSERT OR REPLACE INTO news_gap_errors VALUES (?,?)').run(pending.id,JSON.stringify(failure.detail));
        });
      }).catch(() => {}).finally(() => { job.recoveryTask = null; });
    },delay);
  }

  async recover(job) {
    const g = this.db.prepare(`SELECT * FROM news_collection_gaps WHERE collector_id=? AND revision=? AND state='pending'
      ORDER BY id LIMIT 1`).get(job.def.ref.id,job.def.ref.revision);
    if (!g) return;
    this.assertLease(job);
    const ctx = await this.context(job,job.refs,this.requestTimeoutMs);
    const h = ctx.entry.description.historyCapability;
    if (!job.def.spec.recovery.backfillWhenSupported || !h.supported) {
      this.db.prepare('UPDATE news_collection_gaps SET state=? WHERE id=?').run('unknown',g.id);
      return;
    }
    const state = g.progress ? JSON.parse(g.progress) : {index:0,cursor:null};
    const channel = ctx.channels[state.index];
    const window = {startAt:g.start_at,endAt:g.end_at};
    const budget = {maxPages:1,maxBytes:4*1024*1024,maxDurationMs:this.requestTimeoutMs};
    const scoped = {...ctx,channels:[channel]};
    const page = await this.call(job,scoped,'backfillPage',{channel,window,timeBasis:h.timeBases[0],cursor:state.cursor,budget});
    this.validatePage(page,state.cursor,budget.maxBytes,window,h.timeBases[0]);
    const next = page.exhausted ? {index:state.index+1,cursor:null} : {index:state.index,cursor:page.nextCursor};
    const complete = next.index >= ctx.channels.length;
    const capped = !page.exhausted && page.coverageEvidence?.terminalReason === 'provider_cap';
    // Enumeration completion describes this range and time basis only, without promising full revision replay.
    await this.commit(job,scoped,page,'recovery',next,'recovery:'+g.id,() => {
      this.db.prepare('UPDATE news_collection_gaps SET state=?,progress=? WHERE id=?')
        .run(capped ? 'unknown' : complete ? 'enumerated' : 'pending',JSON.stringify(next),g.id);
      if (capped) this.db.prepare('INSERT OR REPLACE INTO news_gap_errors VALUES (?,?)').run(g.id,
        JSON.stringify(new NewsError('HISTORY_UNAVAILABLE','The publisher index stops inside the requested recovery window.').detail));
    });
  }

  async cycle(job) {
    const def = job.def;
    const interval = def.spec.poll?.intervalMs ?? 1000;
    try {
      this.assertLease(job);
      const ctx = await this.context(job,job.refs,this.requestTimeoutMs);
      const pending = this.db.prepare('SELECT checkpoint FROM news_pending_ack WHERE id=?').get(job.id);
      if (pending) await this.acknowledge(job,ctx,JSON.parse(pending.checkpoint));
      const wait = def.spec.mode === 'poll' ? await this.poll(job,ctx) : await this.stream(job,ctx);
      job.failures = 0;
      this.updateRuntime(job,{effectiveIntervalMs:def.spec.mode === 'poll' ? wait : null,nextAttemptAt:this.clock()+wait});
      return wait;
    } catch (error) {
      if (job.abort.signal.aborted || error?.code === 'LEASE_LOST') { this.stopWorker(job); return 0; }
      const err = error instanceof NewsError ? error : remoteFailure(error);
      const local = err.code === 'RATE_LIMITED' && err.local;
      if (!local) { job.failures++; this.metric(job,{retryCount:1}); }
      const maxBackoff = def.spec.poll?.maxBackoffMs ?? 900000;
      const backoff = Math.min(maxBackoff, Math.max(250, interval) * 2 ** Math.min(20,Math.max(0,job.failures-1)));
      const wait = local ? Math.max(1,err.retryAfterMs) : Math.max(err.retryAfterMs ?? 0,backoff);
      if (err.code === 'RATE_LIMITED' && !local) this.limit(err.rateScope ? {id:err.rateScope} : job.entry.description,wait);
      const auth = ['MISSING_CONFIGURATION','PERMISSION_DENIED'].includes(err.code);
      const prior = this.recorded(def.ref.id);
      this.store.transaction(() => {
        this.assertLease(job);
        if (!local && prior?.lastSuccessfulReadAt != null) this.noteGap(job,prior.lastSuccessfulReadAt);
        this.record(def,{observedState:auth ? 'auth_blocked' : err.code === 'CONTRACT_CHANGED' && !job.entry.description.isolateSelectors ? 'failed' : 'backing_off',ownerEpoch:job.epoch,blockers:[err.detail],
          nextAttemptAt:this.clock()+wait,effectiveIntervalMs:def.spec.mode === 'poll' ? wait : null});
      });
      return wait;
    }
  }

  validatePage(page, previousCursor, maxBytes, window, basis) {
    requireThat(object(page) && Array.isArray(page.envelopes) && typeof page.exhausted === 'boolean',
      'SOURCE_UNAVAILABLE','Invalid history page.');
    requireThat(page.exhausted || (page.nextCursor !== null && page.nextCursor !== undefined && canonical(page.nextCursor) !== canonical(previousCursor)),
      'SOURCE_UNAVAILABLE','The source did not advance its history cursor.');
    for (const envelope of page.envelopes) {
      const e = envelope?.event ?? envelope?.normalized ?? envelope;
      const at = e?.[basis] ?? envelope?.declaredTimes?.[basis];
      requireThat(Number.isSafeInteger(at) && window.startAt < at && at <= window.endAt,
        'SOURCE_UNAVAILABLE','A historical envelope is outside the requested time basis or range.');
    }
    // Count received bytes, including rejected events. A page is indivisible unless the adapter exposes a finer cursor.
    const actual = page.envelopes.reduce((n,e) => n + (e?.rawBytes != null ? Buffer.byteLength(e.rawBytes) : Buffer.byteLength(JSON.stringify(e))),0);
    const bytes = Math.max(actual,Number.isSafeInteger(page.bytesRead) ? page.bytesRead : 0);
    requireThat(bytes <= maxBytes,'RESOURCE_BUDGET','The next page exceeds the remaining byte budget.');
    return bytes;
  }
async backfill(i, hash, signal, execution) {
    const operation = i.operation_id;
    const active = this.backfills.get(operation);
    if (active) {
      if (active.hash !== hash) throw conflict();
      return active.task;
    }
    validRefs(i.channel_refs);
    closed(i.window,['startAt','endAt']);
    const {startAt,endAt} = i.window;
    requireThat(Number.isSafeInteger(startAt) && startAt >= 0 && Number.isSafeInteger(endAt) && endAt > startAt
      && endAt <= this.clock(),'INVALID_WINDOW','Expected a finite past window with startAt < endAt.');
    closed(i.resource_budget,['maxPages','maxBytes','maxDurationMs']);
    for (const [key,n] of Object.entries(i.resource_budget)) integer(n,1,max,key);
    const basis = i.time_basis ?? 'publishedAt';
    requireThat(['publishedAt','sourceUpdatedAt'].includes(basis),'INVALID_INPUT','Invalid time basis.');
    const scope = digest({channelRefs:i.channel_refs,window:i.window,timeBasis:basis});
    const channels = i.channel_refs.map(ref => this.catalog.channel(ref));
    const source = named(ref => this.catalog.source(ref),channels);
    const entry = this.registry.get(source.spec.connectorId);
    requireThat(entry.description.historyCapability.supported && entry.description.historyCapability.timeBases.includes(basis),
      'HISTORY_UNAVAILABLE','The connector cannot enumerate history on the requested time basis.');
    requireThat(channels.every(c => c.spec.state === 'active' && this.catalog.channel(c.ref.id).spec.state === 'active'),
      'PERMISSION_DENIED','The channel was retired.');
    const {missing:ids} = this.catalog.sourceSettings(source);
    if (ids.length) throw missing(ids);
    requireThat(this.catalog.sourceAccess(source).collect.status !== 'denied','PERMISSION_DENIED','The source denies collection.');
    if (i.resume_token !== undefined) requireThat(typeof i.resume_token === 'string' && i.resume_token.length <= 512,'CURSOR_MISMATCH','Invalid resume token.');

    const state = this.store.transaction(() => {
      const previous = this.prior(operation,hash);
      if (previous) return {previous};
      let row = this.db.prepare('SELECT * FROM news_backfill_runs WHERE operation=?').get(operation);
      if (row && row.hash !== hash) throw conflict();
      const lease = this.claim(refillKey(operation));
      requireThat(lease,'OPERATION_IN_PROGRESS','The original backfill is still running.',{retryable:true});
      const runId = execution?.run?.id ?? ('local-backfill-'+randomUUID());
      if (!row) {
        let position = {index:0,cursor:null};
        let lineage = operation;
        if (i.resume_token !== undefined) {
          const parent = this.db.prepare('SELECT * FROM news_backfill_runs WHERE resume_token=? AND finished=1').get(i.resume_token);
          requireThat(parent && parent.scope === scope && !parent.resumed_by,'CURSOR_MISMATCH','The resume token is invalid for this request or already consumed.');
          position = JSON.parse(parent.progress).position;
          lineage = parent.lineage;
          this.db.prepare('UPDATE news_backfill_runs SET resumed_by=? WHERE operation=?').run(operation,parent.operation);
        }
        const progress = {position,pages:0,bytes:0,durationMs:0,readCount:0,insertedVersionCount:0,duplicateCount:0,rejectedCount:0};
        this.db.prepare(`INSERT INTO news_backfill_runs(operation,hash,scope,lineage,run_id,channels,progress)
          VALUES (?,?,?,?,?,?,?)`).run(operation,hash,scope,lineage,runId,JSON.stringify(i.channel_refs),JSON.stringify(progress));
      } else {
        this.db.prepare('UPDATE news_backfill_runs SET run_id=? WHERE operation=?').run(runId,operation);
      }
      row = this.db.prepare('SELECT progress FROM news_backfill_runs WHERE operation=?').get(operation);
      return {lease,progress:JSON.parse(row.progress)};
    });
    if (state.previous) return state.previous;
    const job = {...state.lease,hash,operation,abort:new AbortController(),refs:i.channel_refs};
    const stop = () => job.abort.abort(new NewsError('CANCELLED','The backfill was cancelled.'));
    if (signal?.aborted) stop(); else signal?.addEventListener('abort',stop,{once:true});
    const renew = setInterval(() => {
      try { this.store.transaction(() => this.renew(job)); }
      catch { job.abort.abort(lost()); }
    }, Math.max(10,Math.floor(this.leaseMs/3)));
    renew.unref?.();
    job.task = this.runBackfill(job,i,basis,entry,state.progress).finally(() => {
      clearInterval(renew);
      signal?.removeEventListener('abort',stop);
      this.backfills.delete(operation);
      this.release(job);
    });
    this.backfills.set(operation,job);
    return job.task;
  }

  async runBackfill(job,i,basis,entry,progress) {
    const limits = i.resource_budget;
    const started = this.clock();
    const realStart = performance.now();
    const priorDuration = progress.durationMs;
    const duration = () => priorDuration + Math.max(0,this.clock()-started,Math.floor(performance.now()-realStart));
    const remaining = () => limits.maxDurationMs - duration();
    let error;
    try {
      if (job.abort.signal.aborted) throw job.abort.signal.reason;
      if (remaining() <= 0) throw new NewsError('RESOURCE_BUDGET','The backfill duration budget was exhausted.');
      const ctx = await this.context(job,job.refs,Math.max(1,Math.min(this.requestTimeoutMs,remaining())));
      while (progress.position.index < ctx.channels.length && progress.pages < limits.maxPages && progress.bytes < limits.maxBytes && remaining() > 0) {
        const deadline = Math.min(this.requestTimeoutMs,remaining());
        const budget = {maxPages:limits.maxPages-progress.pages,maxBytes:limits.maxBytes-progress.bytes,maxDurationMs:remaining()};
        const channel = ctx.channels[progress.position.index];
        const scoped = {...ctx,channels:[channel]};
        const page = await this.call(job,scoped,'backfillPage',{channel,window:i.window,timeBasis:basis,cursor:progress.position.cursor,budget},deadline);
        const bytes = this.validatePage(page,progress.position.cursor,budget.maxBytes,i.window,basis);
        const position = page.exhausted ? {index:progress.position.index+1,cursor:null} : {index:progress.position.index,cursor:page.nextCursor};
        const checkpoint = {lineage:job.operation,...position};
        await this.commit(job,scoped,page,'backfill',checkpoint,job.id,result => {
          if (remaining() <= 0) throw new NewsError('RESOURCE_BUDGET','The backfill duration budget was exhausted.');
          const next = {...progress,position,pages:progress.pages+1,bytes:progress.bytes+bytes,durationMs:duration()};
          for (const k of ['readCount','insertedVersionCount','duplicateCount','rejectedCount']) next[k] += result[k];
          this.db.prepare('UPDATE news_backfill_runs SET progress=? WHERE operation=?').run(JSON.stringify(next),job.operation);
        });
        // The database checkpoint remains authoritative if the host exits between commit and this loop.
        progress = JSON.parse(this.db.prepare('SELECT progress FROM news_backfill_runs WHERE operation=?').get(job.operation).progress);
        if (!page.exhausted && page.coverageEvidence?.terminalReason === 'provider_cap')
          throw new NewsError('HISTORY_UNAVAILABLE','The publisher index stops inside the requested window.');
      }
    } catch (e) {
      if (e?.code === 'LEASE_LOST') throw e;
      error = e instanceof NewsError ? e : remoteFailure(e);
      if (error.code === 'RATE_LIMITED' && !error.local) this.limit(entry.description,Math.max(1000,error.retryAfterMs ?? 0));
    }
    return this.store.transaction(() => {
      // Cancellation stops intake but a still-owned lease can finalize its already committed progress.
      const lease = this.lease(job.id);
      if (lease?.owner !== this.owner || lease.epoch !== job.epoch || lease.expires_at <= this.clock()) throw lost();
      progress = JSON.parse(this.db.prepare('SELECT progress FROM news_backfill_runs WHERE operation=?').get(job.operation).progress);
      progress.durationMs = duration();
      const exhausted = progress.position.index === job.refs.length;
      const denied = !progress.pages && error && ['PERMISSION_DENIED','MISSING_CONFIGURATION','HISTORY_UNAVAILABLE'].includes(error.code);
      const resumeToken = exhausted || denied || error?.code === 'HISTORY_UNAVAILABLE' ? null : randomUUID();
      const data = denied ? null : {channelRefs:job.refs,window:i.window,readCount:progress.readCount,insertedVersionCount:progress.insertedVersionCount,
        duplicateCount:progress.duplicateCount,rejectedCount:progress.rejectedCount,resumeToken,exhausted,
        budgetUsed:{pages:progress.pages,bytes:progress.bytes,durationMs:progress.durationMs}};
      const reason = error ?? (!exhausted ? new NewsError('RESOURCE_BUDGET','The finite backfill budget was exhausted.') : null);
      const response = receipt(this.clock,'backfill',data,reason ? [reason.detail] : [],denied ? 'blocked' : exhausted ? 'ok' : 'partial');
      this.db.prepare('UPDATE news_backfill_runs SET progress=?,resume_token=?,finished=1 WHERE operation=?')
        .run(JSON.stringify(progress),resumeToken,job.operation);
      this.save(job.operation,job.hash,response);
      return response;
    });
  }
}




