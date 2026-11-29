import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAnonymousNoFee } from './connectors/public-metadata.js';
import { scenario,scenarioKeys,matchesScenario } from './scenario.js';
import { canonical, closed, digest, entity, identifier, integer, NewsError, normalizeAccess, object, operations, publicValue, requireThat, validateInput } from './connectors/registry.js';

const kinds = ['source', 'channel', 'collector'];
export const sameRef = (a, b) => a?.id === b?.id && a?.revision === b?.revision;
const parsed = row => row ? {ref: {id: row.id, revision: row.revision}, ...JSON.parse(row.value)} : null;
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const caps = d => ({transports:d.transports,historyCapability:d.historyCapability,revisionCapability:d.revisionCapability,onDemandCapability:d.onDemandCapability,contentKinds:d.contentKinds});

export class NewsCatalog {
  constructor(store, registry, {clock, configuration, bindingUsage, runtime, historyRange}) {
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.clock = clock;
    this.configuration = configuration;
    this.bindingUsage = bindingUsage;
    this.runtime = runtime;
    this.historyRange = historyRange;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS news_definitions (
        kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (kind, id, revision)
      );
      CREATE TABLE IF NOT EXISTS news_source_access (
        source_id TEXT PRIMARY KEY, value TEXT NOT NULL, observed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS news_catalog_meta (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );`);
    this.db.prepare('INSERT OR IGNORE INTO news_catalog_meta(key,value) VALUES (?,?)').run('cursorKey', randomBytes(32).toString('hex'));
    this.key = Buffer.from(this.db.prepare('SELECT value FROM news_catalog_meta WHERE key=?').get('cursorKey').value, 'hex');
  }

  find(kind, ref) {
    requireThat(kinds.includes(kind), 'INVALID_INPUT', 'Unknown definition type.');
    if (typeof ref === 'string') {
      identifier(ref);
      return parsed(this.db.prepare('SELECT * FROM news_definitions WHERE kind=? AND id=? ORDER BY revision DESC LIMIT 1').get(kind, ref));
    }
    entity(ref);
    return parsed(this.db.prepare('SELECT * FROM news_definitions WHERE kind=? AND id=? AND revision=?').get(kind, ref.id, ref.revision));
  }

  get(kind, ref) {
    const definition = this.find(kind, ref);
    requireThat(definition, 'NOT_FOUND', 'The requested ' + kind + ' definition does not exist.');
    return definition;
  }

  source(ref) { return this.get('source', ref); }
  channel(ref) { return this.get('channel', ref); }
  collector(ref) { return this.get('collector', ref); }

  all(kind) {
    return this.db.prepare(`SELECT d.* FROM news_definitions d JOIN
      (SELECT id, MAX(revision) AS revision FROM news_definitions WHERE kind=? GROUP BY id) latest
      USING (id,revision) WHERE d.kind=? ORDER BY d.id`).all(kind, kind).map(parsed);
  }

  put(kind, id, value, expectedVersion) {
    const old = this.find(kind, id);
    if (expectedVersion !== undefined) {
      integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER, 'expected_version');
      requireThat(expectedVersion === (old?.ref.revision ?? 0), 'VERSION_CONFLICT', 'The definition has a different revision.',
        {nextAction: {kind: 'read_current', target: id, reason: 'Read the current definition.'}});
    }
    const encoded = canonical(value);
    if (old) {
      const {ref: _ref, ...previous} = old;
      if (canonical(previous) === encoded) return old;
    }
    const ref = {id, revision: (old?.ref.revision ?? 0) + 1};
    this.db.prepare('INSERT INTO news_definitions(kind,id,revision,value) VALUES (?,?,?,?)').run(kind, id, ref.revision, encoded);
    return {ref, ...value};
  }

  validateSource(spec) {
    closed(spec, ['connectorId', 'label', 'configurationProfileId']);
    identifier(spec.connectorId, 'source_spec.connectorId');
    this.label(spec.label);
    const {description} = this.registry.get(spec.connectorId);
    if (spec.configurationProfileId === null) {
      requireThat(!description.configurationProfiles.length || description.allowAnonymous === true,
        'INVALID_INPUT', 'Select a declared configuration profile.', {path: 'configurationProfileId'});
    } else {
      requireThat(description.configurationProfiles.some(p => p.id === spec.configurationProfileId),
        'INVALID_INPUT', 'Unknown configuration profile.', {path: 'configurationProfileId'});
    }
    validateInput(description.sourceInputSchema, spec, 'source_spec');
  }

  label(value) {
    requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= 512,
      'INVALID_INPUT', 'A label must be 1–512 characters.', {path: 'label'});
  }

  validateChannel(spec) {
    closed(spec, ['sourceRef', 'label', 'selector', 'state']);
    this.label(spec.label);
    entity(spec.sourceRef);
    const source = this.source(spec.sourceRef);
    const {description} = this.registry.get(source.spec.connectorId);
    requireThat(['active', 'retired'].includes(spec.state) && object(spec.selector), 'INVALID_INPUT', 'Invalid channel state or selector.');
    publicValue(spec.selector);
    validateInput(description.channelInputSchema, spec.selector, 'channel_spec.selector');
    this.registry.get(source.spec.connectorId).adapter.validateSelector?.(spec.selector);
    return source;
  }

  settings(profile) {
    const values = Object.create(null);
    const missing = [];
    for (const id of profile?.fieldIds ?? []) {
      let value;
      if (typeof this.configuration === 'function') value = this.configuration(id);
      else if (this.configuration && Object.hasOwn(this.configuration, id)) value = this.configuration[id];
      if (value === undefined && profile.environment?.[id]) value = process.env[profile.environment[id]];
      if ((value === undefined || value === '') && profile.fallbackEnvironment?.[id]) value=process.env[profile.fallbackEnvironment[id]];
      if (value === undefined || value === null || value === '' || typeof value === 'object' || typeof value === 'function') missing.push(id);
      else values[id] = value;
    }
    return {values, missing};
  }

  sourceSettings(source) {
    const {description} = this.registry.get(source.spec.connectorId);
    const profileId = source.spec.configurationProfileId ?? description.defaultConfigurationProfileId;
    const profile = description.configurationProfiles.find(p => p.id === profileId);
    return this.settings(profile);
  }

  credentialFingerprint(values) {
    return createHmac('sha256',this.key).update('news-profile-v1\0').update(canonical({...values})).digest('hex');
  }

  setAccess(source, rights, values) {
    const normalized = normalizeAccess(rights);
    const secrets = Object.values(values ?? {}).map(String).filter(Boolean);
    for (const right of Object.values(normalized)) {
      if (secrets.some(v => right.basis.includes(v)) || /(?:Bearer|Basic)\s+\S+|[?&](token|api[_-]?key|password)=/i.test(right.basis)) {
        right.basis = 'Verified by the connector access check.';
      }
    }
    this.db.prepare(`INSERT INTO news_source_access VALUES (?,?,?) ON CONFLICT(source_id)
      DO UPDATE SET value=excluded.value, observed_at=excluded.observed_at`).run(source.ref.id, JSON.stringify(normalized), this.clock());
    const stamp = 'denied-profile:'+source.ref.id;
    if (normalized.collect.status === 'denied' && Object.keys(values ?? {}).length) {
      this.db.prepare('INSERT OR REPLACE INTO news_catalog_meta VALUES (?,?)').run(stamp,this.credentialFingerprint(values));
    } else this.db.prepare('DELETE FROM news_catalog_meta WHERE key=?').run(stamp);
    if (this.registry.get(source.spec.connectorId).description.requiresActiveGrant) {
      this.db.prepare('INSERT OR REPLACE INTO news_catalog_meta VALUES (?,?)').run('grant:'+source.ref.id,this.credentialFingerprint(values));
    }
    return normalized;
  }

  sourceAccess(source) {
    const record = this.db.prepare('SELECT value FROM news_source_access WHERE source_id=?').get(source.ref.id);
    const entry = this.registry.list().find(item => item.description.id === source.spec.connectorId);
    if (record) {
      if (entry?.description.requiresActiveGrant) {
        const current = this.sourceSettings(source);
        const grant = this.db.prepare('SELECT value FROM news_catalog_meta WHERE key=?').get('grant:'+source.ref.id);
        if (current.missing.length || grant?.value !== this.credentialFingerprint(current.values)) return normalizeAccess(entry.description.access);
      }
      const access = JSON.parse(record.value);
      const stamp = access.collect.status === 'denied' && this.db.prepare('SELECT value FROM news_catalog_meta WHERE key=?').get('denied-profile:'+source.ref.id);
      if (!stamp || stamp.value === this.credentialFingerprint(this.sourceSettings(source).values)) return access;
      return {...access,collect:normalizeAccess(entry?.description.access).collect};
    }
    return normalizeAccess(entry?.description.access);
  }

  accessFor(channelRef) {
    const channel = this.channel(channelRef);
    const source = this.source(channel.spec.sourceRef);
    const access = this.sourceAccess(source);
    const entry = this.registry.list().find(e => e.description.id === source.spec.connectorId);
    if (!entry?.adapter.restrictChannelAccess) return access;
    const restrictions = entry.adapter.restrictChannelAccess(channel.spec.selector);
    const normalized = normalizeAccess(restrictions);
    const rank = {denied:0,unknown:1,allowed:2};
    for (const op of operations) {
      if (Object.hasOwn(restrictions,op) && rank[normalized[op].status] < rank[access[op].status]) access[op] = normalized[op];
    }
    return access;
  }

  resolveAccess(refs, operation) {
    requireThat(operations.includes(operation) && Array.isArray(refs) && refs.length, 'INVALID_INPUT', 'Invalid access scope.');
    for (const ref of refs) {
      const right = this.accessFor(ref)[operation];
      if (operation === 'collect') requireThat(this.channel(ref).spec.state === 'active' && this.channel(ref.id).spec.state === 'active',
        'PERMISSION_DENIED', 'Collection was retired for this channel.');
      requireThat(right.status === 'allowed', 'PERMISSION_DENIED', 'No current grant for ' + operation + ' on this channel.', {path: 'channelRefs'});
    }
    return true;
  }

  covering(refs, includeRetired = false) {
    return this.all('collector').filter(c => (includeRetired || c.desiredState !== 'retired')
      && c.spec.channelRefs.some(r => refs.some(ref => sameRef(r, ref))));
  }

  retentionMs(ref) {
    if (this.channel(ref).spec.state === 'retired' || this.channel(ref.id).spec.state === 'retired') return null;
    const covering = this.covering([ref]);
    return covering.length ? Math.max(...covering.map(def => def.spec.retention.eventMs)) : null;
  }

  catalogRevision() {
    const n = this.db.prepare('SELECT count(*) AS n FROM news_definitions').get().n;
    const defs = this.registry.list().map(e => e.description).sort((a,b) => cmp(a.id,b.id));
    return digest([n, defs]);
  }

  encode(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return body + '.' + createHmac('sha256', this.key).update(body).digest('base64url');
  }

  decode(token) {
    requireThat(typeof token === 'string' && token.length <= 65536, 'CURSOR_MISMATCH', 'Invalid cursor.');
    const [body, mac, extra] = token.split('.');
    const actual = Buffer.from(mac ?? '', 'base64url');
    const expected = createHmac('sha256', this.key).update(body).digest();
    requireThat(!extra && actual.length === expected.length && timingSafeEqual(actual, expected), 'CURSOR_MISMATCH', 'Invalid cursor.');
    try { return JSON.parse(Buffer.from(body, 'base64url').toString()); }
    catch { throw new NewsError('CURSOR_MISMATCH', 'Invalid cursor.'); }
  }

  page(items, request, filter, revision, kind) {
    const size = integer(request.page_size ?? 50, 1, 200, 'page_size');
    let offset = 0;
    if (request.cursor !== undefined) {
      const cursor = this.decode(request.cursor);
      requireThat(cursor.kind === kind && cursor.revision === revision && canonical(cursor.filter) === canonical(filter),
        'CURSOR_MISMATCH', 'The catalog or selection has changed.');
      offset = cursor.offset;
    }
    const page = items.slice(offset, offset + size);
    const next = offset + page.length;
    return {items: page, nextCursor: next < items.length ? this.encode({kind, revision, filter, offset: next}) : null};
  }

  scenarioFor(source,channel) {
    const desc=this.registry.list().find(e=>e.description.id===source.spec.connectorId)?.description;
    const rights=channel?this.accessFor(channel.ref):this.sourceAccess(source);
    const sample=channel && this.db.prepare(`SELECT e.available-e.published AS latency,e.available AS observedAt
      FROM news_members m JOIN news_events e ON e.seq=m.seq WHERE m.channel=? AND m.revision=? AND e.published IS NOT NULL
      AND e.available>=e.published AND json_extract(e.payload,'$.ingestMode')='live' ORDER BY e.seq DESC LIMIT 1`).get(channel.ref.id,channel.ref.revision);
    return scenario(desc,channel?.spec.selector,rights.useInModel.status,sample);
  }

  connectorItem(d, schemas) {
    const profiles = d.configurationProfiles.map(p => {
      const configured = !this.settings(p).missing.length;
      const sourceIds = this.all('source').filter(s => s.spec.connectorId === d.id && (s.spec.configurationProfileId ?? d.defaultConfigurationProfileId) === p.id).map(s => s.ref.id);
      const times = sourceIds.map(id => this.db.prepare('SELECT observed_at AS t FROM news_source_access WHERE source_id=?').get(id)?.t).filter(t => t !== undefined);
      return {id: p.id, fieldIds: p.fieldIds, configured, verifiedAt: times.length ? Math.max(...times) : null};
    });
    return {id: d.id, version: d.version, implementationState: d.implementationState, ...caps(d), configurationProfiles: profiles,
      accessRequirements:d.accessRequirements,evidence:d.evidence,scenario:scenario(d,null,normalizeAccess(d.access).useInModel.status),
      sourceInputSchema: schemas ? d.sourceInputSchema : null, channelInputSchema: schemas ? d.channelInputSchema : null};
  }

  discover(input = {}) {
    closed(input, ['view','ids','channel_refs','connector_id','source_id','include_schemas','include_health','access_profile','page_size','cursor',...scenarioKeys], []);
    let {cursor, page_size, ...filter} = input;
    if (cursor !== undefined) {
      closed(input, ['view','cursor','page_size'], ['cursor']);
      const prior = this.decode(cursor);
      requireThat(prior.kind === 'discovery' && (!input.view || input.view === prior.filter.view), 'CURSOR_MISMATCH', 'Cursor view differs.');
      filter = prior.filter;
    }
    const view = filter.view ?? 'channels';
    filter = {...filter, view};
    requireThat(['connectors','sources','channels'].includes(view), 'INVALID_INPUT', 'Invalid catalog view.');
    const allowed = view === 'connectors' ? ['view','ids','include_schemas','access_profile'] : ['view','ids','connector_id','include_health', ...(view === 'channels' ? ['source_id','channel_refs'] : [])];
    closed(filter, [...allowed,...scenarioKeys], []);
    for(const key of scenarioKeys) if(key in filter) identifier(filter[key],key,80);
    if ('access_profile' in filter) requireThat(['any','anonymous_no_fee'].includes(filter.access_profile), 'INVALID_INPUT', 'Unknown connector access profile.', {path:'access_profile'});
    if (filter.ids !== undefined) {
      requireThat(Array.isArray(filter.ids) && filter.ids.length <= 256, 'INVALID_INPUT', 'Invalid ID filter.');
      filter.ids.forEach(id => identifier(id));
    }
    for (const flag of ['include_schemas','include_health']) if (flag in filter) requireThat(typeof filter[flag] === 'boolean', 'INVALID_INPUT', 'Expected a boolean option.');
    for (const key of ['connector_id','source_id']) if (key in filter) identifier(filter[key], key);
    if(filter.channel_refs!==undefined) {
      requireThat(Array.isArray(filter.channel_refs) && filter.channel_refs.length>0 && filter.channel_refs.length<=256 && !filter.ids,'INVALID_INPUT','Use one to 256 pinned channel references without an IDs filter.');
      filter.channel_refs.forEach(entity);
      requireThat(new Set(filter.channel_refs.map(canonical)).size===filter.channel_refs.length,'INVALID_INPUT','Repeated pinned channel reference.');
    }
    const wanted = id => !filter.ids?.length || filter.ids.includes(id);
    const defs = view === 'connectors' ? this.registry.list().map(e => e.description)
      .filter(d => wanted(d.id) && (filter.access_profile !== 'anonymous_no_fee' || isAnonymousNoFee(d)) && matchesScenario(scenario(d,null,normalizeAccess(d.access).useInModel.status),filter)).sort((a,b) => cmp(a.id,b.id))
      : (filter.channel_refs ? filter.channel_refs.map(ref=>this.channel(ref)).sort((a,b)=>cmp(a.ref.id,b.ref.id)||a.ref.revision-b.ref.revision) : this.all(view === 'sources' ? 'source' : 'channel')).filter(def => {
        const source = view === 'sources' ? def : this.source(def.spec.sourceRef);
        return wanted(def.ref.id) && (!filter.connector_id || source.spec.connectorId === filter.connector_id)
          && (!filter.source_id || source.ref.id === filter.source_id) && (!scenarioKeys.some(k=>k in filter) || matchesScenario(this.scenarioFor(source,view==='channels'?def:null),filter));
      });
    const catalogRevision = scenarioKeys.some(k=>k in filter) ? digest([this.catalogRevision(),this.store.barrier(),this.db.prepare('SELECT source_id,value FROM news_source_access ORDER BY source_id').all()]) : this.catalogRevision();
    const page = this.page(defs, {cursor,page_size}, filter, catalogRevision, 'discovery');
    const items = page.items.map(def => {
      if (view === 'connectors') return this.connectorItem(def, filter.include_schemas);
      const source = view === 'sources' ? def : this.source(def.spec.sourceRef);
      const refs = view === 'sources' ? this.all('channel').filter(c => c.spec.sourceRef.id === source.ref.id).map(c => c.ref) : [def.ref];
      const covering = this.covering(refs);
      const observed = covering.map(c => this.runtime(c,view === 'channels' ? def : null)).filter(Boolean).sort((a,b) => b.observedAt - a.observedAt)[0];
      const health = filter.include_health === false ? null : {observedAt: observed?.observedAt ?? this.clock(),
        lastSuccessfulReadAt: observed?.lastSuccessfulReadAt ?? null, heartbeatAt: observed?.heartbeatAt ?? null,
        observedState: observed?.observedState ?? 'idle', nextAttemptAt: observed?.nextAttemptAt ?? null, errors: observed?.blockers ?? []};
      const semantics=this.scenarioFor(source,view==='channels'?def:null);
      if (view === 'channels') return {...def, scenario:semantics, access: this.accessFor(def.ref), collectorRefs: covering.map(c => c.ref), historyRange: this.historyRange?.(def.ref) ?? null, health};
      const description = this.registry.list().find(e => e.description.id === source.spec.connectorId)?.description;
      return {...def, scenario:semantics,access: this.sourceAccess(source), capabilities: description ? caps(description) : null, health};
    });
    return {view, items, nextCursor: page.nextCursor, catalogRevision};
  }
}

