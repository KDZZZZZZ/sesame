import { createHash } from 'node:crypto';

export const kinds = ['news', 'flash', 'macro_release', 'filing', 'exchange_announcement', 'social_post'];
export const changes = ['published', 'updated', 'retracted', 'enriched'];
export const mappingVersions = Object.freeze({ entities: '1', classifications: '1', clusters: '1' });
export const NEWS_WINDOW = 'sesame.news.window/1';

export function check(value, code, message) {
  if (!value) throw Object.assign(new Error(message), { code });
}
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
export function sha(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}
export const digest = value => sha(canonical(value));
export const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const integer = value => Number.isSafeInteger(value) && value >= 0;
export const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const refKey = ref => canonical([ref.id, ref.revision]);
export const eventRef = event => ({ sourceId: event.sourceId, eventId: event.eventId, revision: event.revision });

export function refs(input, limit = 256) {
  check(Array.isArray(input) && input.length >= 1 && input.length <= limit, 'INVALID_CHANNEL_REFS', 'Invalid number of pinned channel references.');
  const result = input.map(ref => {
    check(plain(ref) && typeof ref.id === 'string' && ref.id.length > 0 && ref.id.length <= 512 &&
      Number.isSafeInteger(ref.revision) && ref.revision >= 1 && Object.keys(ref).length === 2, 'INVALID_CHANNEL_REFS', 'A channel reference requires an id and a positive revision.');
    return { id: ref.id, revision: ref.revision };
  }).sort((a, b) => byText(a.id, b.id) || a.revision - b.revision);
  check(new Set(result.map(refKey)).size === result.length, 'INVALID_CHANNEL_REFS', 'A channel revision was repeated.');
  return result;
}

function optionalString(value) {
  check(value == null || typeof value === 'string', 'INVALID_EVENT', 'Expected a string or null.');
  return value ?? null;
}
function time(value) {
  check(value == null || integer(value), 'INVALID_EVENT', 'Event times must be nonnegative integer epoch milliseconds or null.');
  return value ?? null;
}
function list(value, mapper) {
  check(value == null || Array.isArray(value), 'INVALID_EVENT', 'Expected an array of event fields.');
  return (value ?? []).map(mapper);
}
function requiredString(value) {
  check(typeof value === 'string' && value.length > 0 && [...value].length <= 512, 'INVALID_EVENT', 'An event identifier or label must contain 1 to 512 characters.');
  return value;
}
function artifact(ref) {
  check(plain(ref) && /^sha256:[a-f0-9]{64}$/.test(ref.digest) && ['id','revision','digest','kind','schemaVersion'].every(k => typeof ref[k] === 'string' && ref[k]), 'INVALID_EVENT', 'Evidence requires a published artifact reference.');
  return Object.fromEntries(['id','revision','digest','kind','schemaVersion'].map(key => [key, ref[key]]));
}
function optionalUrl(input) {
  if (input == null) return null;
  const url = URL.parse(optionalString(input));
  check(url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password, 'INVALID_EVENT', 'sourceUrl must be an HTTP(S) URL without credentials.');
  return input;
}
const editorialTypes = ['reporting','analysis','opinion','community','mixed','unknown'];
function attributionOf(input) {
  check(plain(input) && plain(input.feedPublisher), 'INVALID_EVENT', 'Attribution must identify the distributor.');
  const source=input.namedSource;
  check(source == null || plain(source), 'INVALID_EVENT', 'Invalid source credit.');
  const contentType=input.contentType ?? 'unknown';
  check(editorialTypes.includes(contentType), 'INVALID_EVENT', 'Unknown editorial type.');
  return {feedPublisher:{id:requiredString(input.feedPublisher.id),name:requiredString(input.feedPublisher.name)},
    namedSource:source == null ? null : {name:optionalString(source.name),url:optionalUrl(source.url)},
    authors:list(input.authors,requiredString),rightsNotices:list(input.rightsNotices,optionalString).filter(Boolean),
    originalUrl:optionalUrl(input.originalUrl),contentType};
}

// A common article URL correlates syndicated observations without discarding their independent receipt histories.
function articleCluster(input) {
  if (!input) return null;
  const url=new URL(input);
  const tracking=[...url.searchParams.keys()].filter(key=>/^utm_(?:source|medium|campaign|term|content|id)$/i.test(key));
  for (const key of tracking) url.searchParams.delete(key);
  return 'article-url:'+sha(url.href).slice(7);
}
function safeRights(value = {}) {
  check(plain(value), 'INVALID_EVENT', 'Invalid content permissions.');
  const result = {};
  for (const operation of ['readStored', 'freeze', 'useInModel', 'retain']) {
    const supplied = value[operation];
    if (supplied === undefined) continue;
    if (typeof supplied === 'boolean') result[operation] = supplied;
    else if (plain(supplied) && typeof supplied.status === 'string') result[operation] = supplied.status === 'allowed';
    else {
      check(plain(supplied), 'INVALID_EVENT', 'Invalid field permission.');
      result[operation] = Object.fromEntries(Object.entries(supplied).map(([key, grant]) => {
        check(['title','text','raw','structuredFacts','sourceUrl','provenance'].includes(key) && typeof grant === 'boolean', 'INVALID_EVENT', 'Unrecognized field permission.');
        return [key, grant];
      }));
    }
  }
  return result;
}
export function allowed(rights, operations, field) {
  return operations.every(operation => rights[operation] !== false && rights[operation]?.[field] !== false);
}

/** Normalized adapter fields and original bytes have separate identities. Transport-only metadata never creates revisions. */
export function prepareEnvelope(envelope, batch, now) {
  check(plain(envelope), 'INVALID_EVENT', 'Expected a raw envelope.');
  const e = envelope.event ?? envelope.normalized ?? envelope;
  check(plain(e), 'INVALID_EVENT', 'The adapter did not supply a normalized event.');
  const sourceRef = envelope.sourceRef ?? batch.sourceRef;
  check(plain(sourceRef) && sourceRef.id === batch.sourceRef.id && sourceRef.revision === batch.sourceRef.revision, 'INVALID_EVENT', 'Envelope source differs from the fenced collector source.');
  const channelRefs = refs(envelope.channelRefs ?? e.channelRefs ?? batch.channelRefs);
  const permitted = new Set(batch.channelRefs.map(refKey));
  check(channelRefs.every(ref => permitted.has(refKey(ref))), 'INVALID_EVENT', 'Envelope contains a channel outside the collector scope.');
  const original = envelope.rawBytes;
  check(original == null || typeof original === 'string' || original instanceof Uint8Array, 'INVALID_EVENT', 'rawBytes must contain the received bytes.');
  const raw = original == null ? null : Buffer.from(original);
  const providerEventId = optionalString(e.providerEventId ?? envelope.upstreamIdentity?.providerEventId ?? (typeof envelope.upstreamIdentity === 'string' ? envelope.upstreamIdentity : null));
  const providerRevision = optionalString(e.providerRevision ?? envelope.upstreamIdentity?.providerRevision);
  const sourceUrl = optionalUrl(e.sourceUrl);
  const derivedId = optionalString(e.identityKey ?? envelope.upstreamIdentity?.identityKey) || sourceUrl;
  const identityQuality = providerEventId ? 'strong' : derivedId ? 'derived' : 'weak';
  const nativeId = providerEventId && ([...providerEventId].length > 512 || /^(?:derived|weak|provider):/.test(providerEventId))
    ? 'provider:' + digest(providerEventId).slice(7) : providerEventId;
  const eventId = nativeId || (identityQuality + ':' + digest(derivedId ?? (raw ? sha(raw) : e)).slice(7));
  const change = optionalString(e.changeKind);
  check(!change || changes.includes(change), 'INVALID_EVENT', 'Unknown revision change kind.');
  const receivedAt = time(envelope.receivedAt ?? now);
  const title = optionalString(e.title);
  check(title !== null || change === 'retracted', 'INVALID_EVENT', 'Initial news requires an adapter-supplied title.');
  const kind = e.kind ?? null;
  check(kinds.includes(kind) || (kind === null && change === 'retracted'), 'INVALID_EVENT', 'Unknown news kind.');
  const declared = envelope.declaredTimes ?? {};
  const named = (obj, names) => Object.fromEntries(names.map(key => [key, optionalString(obj?.[key])]));
  const facts = list(e.structuredFacts, fact => {
    check(typeof fact.rawValue === 'string','INVALID_EVENT','A structured fact must preserve its raw textual value.');
    const f = { name: requiredString(fact.name), rawValue: fact.rawValue, ...named(fact, ['numericValue','unit','period','role']) };
    check(f.numericValue === null || /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(f.numericValue), 'INVALID_EVENT', 'numericValue must preserve a decimal string.');
    return f;
  });
  const descriptor = e.content ?? {};
  const text = optionalString(e.text ?? descriptor.text ?? e.fullText ?? e.excerpt ?? descriptor.excerpt);
  const status = descriptor.status ?? (e.excerpt != null || descriptor.excerpt != null ? 'excerpt' : text !== null ? 'full_text' : facts.length ? 'structured' : title ? 'headline_only' : 'unavailable');
  check(['full_text','structured','excerpt','headline_only','unavailable'].includes(status), 'INVALID_EVENT', 'Invalid content status.');
  check(!['full_text','excerpt'].includes(status) || text !== null, 'INVALID_EVENT', 'The claimed content requires the actual text.');
  check(status !== 'structured' || facts.length, 'INVALID_EVENT', 'Structured content requires actual facts.');
  const rights = safeRights(e.rights ?? envelope.rights ?? {});
  const retainedText = allowed(rights, ['retain'], 'text') ? text : null;
  const retainEnvelope = ['raw','title','text','structuredFacts','sourceUrl'].every(field => allowed(rights,['retain'],field));
  const retainedRaw = retainEnvelope ? raw : null;
  const structuredFacts = allowed(rights, ['retain'], 'structuredFacts') ? facts : [];
  const retainedTitle = allowed(rights, ['retain'], 'title') ? title : null;
  const usableText = ['full_text','excerpt'].includes(status) && retainedText !== null;
  const storedStatus = usableText ? status : structuredFacts.length ? 'structured' : retainedTitle ? 'headline_only' : 'unavailable';
  const contentBytes = usableText ? Buffer.from(retainedText) : storedStatus === 'structured' ? Buffer.from(canonical(structuredFacts)) : storedStatus === 'headline_only' ? Buffer.from(retainedTitle) : null;
  const attribution=e.attribution && allowed(rights,['retain'],'provenance') ? attributionOf(e.attribution) : null;
  if (attribution && !allowed(rights,['retain'],'sourceUrl')) {
    attribution.originalUrl=null;
    if(attribution.namedSource) attribution.namedSource.url=null;
  }
  const publicData = {
    title: retainedTitle, language: optionalString(e.language), kind, sourceUrl: allowed(rights, ['retain'], 'sourceUrl') ? sourceUrl : null,
    publisher: named(e.publisher, ['id','name','verification']),
    publishedAt: time(e.publishedAt ?? declared.publishedAt), sourceUpdatedAt: time(e.sourceUpdatedAt ?? declared.sourceUpdatedAt), occurredAt: time(e.occurredAt ?? declared.occurredAt),
    sourceTime: named(e.sourceTime ?? declared.sourceTime, ['raw','timezone','precision','parserVersion']),
    content: { status: storedStatus, mediaType: optionalString(descriptor.mediaType ?? envelope.mediaType), textRef: null, rawRef: null,
      digest: contentBytes ? sha(contentBytes) : null, byteLength: contentBytes?.length ?? 0,
      transformationVersion: optionalString(descriptor.transformationVersion), availabilityReason: optionalString(descriptor.availabilityReason) ?? (status !== storedStatus ? 'retention_denied' : null) },
    entities: list(e.entities, v => ({ namespace: optionalString(v.namespace), id: optionalString(v.id), rawLabel: optionalString(v.rawLabel) })),
    countries: list(e.countries, requiredString), topics: list(e.topics, requiredString), structuredFacts,
    classifications: list(e.classifications, v => {
      const availableAt = time(v.availableAt);
      check(availableAt !== null && availableAt <= now, 'INVALID_EVENT', 'Classifications require an observed availability time.');
      return { label: requiredString(v.label), author: requiredString(v.author), version: requiredString(v.version), availableAt };
    }), clusterId: optionalString(e.clusterId) ?? (attribution && allowed(rights,['retain'],'sourceUrl') ? articleCluster(attribution.originalUrl ?? sourceUrl) : null),
    ...(attribution ? {attribution} : {}),
    provenanceRefs: retainEnvelope && allowed(rights, ['retain'], 'provenance') ? list(e.provenanceRefs, artifact) : [],
  };
  const priority = e.priority ?? 0;
  check(Number.isSafeInteger(priority), 'INVALID_EVENT', 'Priority must be an integer.');
  const semanticHash = digest({ publicData, channelRefs, change: change === 'retracted' ? change : null, rights, priority });
  const delivery = digest([sourceRef.id, eventId, providerRevision, semanticHash]);
  return { sourceId: sourceRef.id, channelRefs, eventId, providerEventId, providerRevision, identityQuality, change, receivedAt,
    publicData, rights, priority, semanticHash, delivery, text: usableText ? retainedText : null, raw: retainedRaw,
    rawDigest: raw ? sha(raw) : null, adapterVersion: optionalString(envelope.adapterVersion) };
}
