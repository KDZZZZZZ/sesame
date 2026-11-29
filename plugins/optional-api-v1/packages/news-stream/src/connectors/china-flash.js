import { conditionalGet } from '../transport.js';
import { NewsError, requireThat } from './registry.js';
import { publicMetadata } from './public-metadata.js';
import { parsePage } from './china-wire.js';

const access = {
  collect: {status: 'allowed', basis: 'Anonymous reading of the publisher’s public feed.'},
  readStored: {status: 'allowed', basis: 'Local reading of source-attributed public records under the configured retention policy.'},
  freeze: {status: 'allowed', basis: 'Local evidence snapshot within the same storage scope.'},
  useInModel: {status: 'unknown', basis: 'Model use of the publisher’s content has not been verified.'},
};

function describe(config) {
  return {
    id: config.id, version: '1', implementationState: 'implemented', transports: ['poll'],
    historyCapability: {supported: config.paged, timeBases: config.paged ? ['publishedAt'] : []},
    revisionCapability: {supported: true}, contentKinds: ['flash'], configurationProfiles: [], access,
    sourceInputSchema: {type: 'object', additionalProperties: false, required: ['connectorId','label','configurationProfileId'],
      properties: {connectorId: {const: config.id}, label: {type: 'string', minLength: 1}, configurationProfileId: {type: 'null'}}},
    channelInputSchema: {type: 'object', additionalProperties: false, required: ['kind'], properties: {kind: {const: config.kind}}},
    minPollIntervalMs: 30000, maxRequestsPerMinute: 12,
    ...publicMetadata({surface: 'public_web', references: config.references,
      checkedAt: Date.UTC(2026, 10, 27, 4, 27), reachability: 'reachable'}),
  };
}

function selectedChannels(channels, kind) {
  requireThat(Array.isArray(channels) && channels.length && channels.every(channel => {
    const selector = channel?.spec?.selector;
    return selector && selector.kind === kind && Object.keys(selector).length === 1;
  }), 'INVALID_INPUT', 'Select the declared public flash channel.');
  return channels.map(channel => channel.ref);
}

function unavailable() {
  return new NewsError('HISTORY_UNAVAILABLE', 'The publisher did not expose the remainder of this time window.');
}

function evidence(envelopes, page, channelRefs, terminalReason) {
  let oldestPublishedAt = null, newestPublishedAt = null;
  for (const {event} of envelopes) {
    if (!Number.isSafeInteger(event.publishedAt)) continue;
    oldestPublishedAt = Math.min(oldestPublishedAt ?? event.publishedAt, event.publishedAt);
    newestPublishedAt = Math.max(newestPublishedAt ?? event.publishedAt, event.publishedAt);
  }
  return {
    channelRefs, itemCount: envelopes.length, providerTotal: page.total, upstreamCursor: page.next,
    terminalReason, oldestPublishedAt, newestPublishedAt,
  };
}

export const restricted = flag => ![null, undefined, false, 0, '0', '', 'false'].includes(flag);

export function makeFlashConnector(config, {fetchImpl, now = Date.now} = {}) {
  async function read({budget, signal}, cursor, httpCheckpoint, channelRefs) {
    const response = await conditionalGet({url: config.url(cursor, now()), allowedOrigins: [config.origin],
      checkpoint: httpCheckpoint, maxBytes: budget?.maxBytes, timeoutMs: budget?.maxDurationMs, signal, fetchImpl, now});
    if (response.notModified) {
      requireThat(httpCheckpoint?.etag || httpCheckpoint?.lastModified, 'SOURCE_UNAVAILABLE',
        'The publisher sent an unchanged response without an earlier representation.', {retryable: true});
      return {http: response.nextCheckpoint, notModified: true};
    }
    if (response.mediaType?.split(';')[0].trim().toLowerCase() === 'text/html') {
      throw new NewsError('SOURCE_UNAVAILABLE', 'The publisher returned a web page in place of the feed.', {retryable: true});
    }
    const page = parsePage(response.bytes, config.path, config.unwrap, config.metadata);
    const envelopes = page.rows.map(({data, rawBytes}) => {
      const {event, hidden} = config.record(data);
      return {
        channelRefs, rawBytes: hidden ? null : rawBytes, mediaType: 'application/json',
        rights: {useInModel: false, ...(hidden ? {retain: {raw: false}} : {})},
        event: {kind: 'flash', language: 'zh-CN', publisher: {id: config.id, name: config.publisher, verification: 'source_reported'}, ...event},
      };
    });
    return {http: response.nextCheckpoint, bytesRead: response.bytes.length, page, envelopes};
  }

  const connector = {
    describe: () => describe(config),
    async poll(input) {
      const channelRefs = selectedChannels(input.channels, config.kind);
      const prior = input.checkpoint;
      const result = await read(input, null, prior?.http, channelRefs);
      if (result.notModified) return {notModified: true, envelopes: [], nextCheckpoint: {...prior, http: result.http}, windowGap: false,
        coverageEvidence: evidence([], {next: null, total: null}, channelRefs, null)};
      const {page, envelopes} = result;
      const ids = envelopes.map(e => e.event.providerEventId);
      const previous = new Set(prior?.ids ?? []);
      const windowGap = previous.size > 0 && ids.length > 0 && !ids.some(id => previous.has(id));
      const terminalReason = config.paged ? (page.next ? null : 'provider_cap') : 'rolling_limit';
      const coverageEvidence = evidence(envelopes, page, channelRefs, terminalReason);
      const nextCheckpoint = {http: result.http, ids: ids.length ? ids : [...previous], upstreamCursor: page.next, providerTotal: page.total};
      requireThat(Buffer.byteLength(JSON.stringify(nextCheckpoint)) <= 65536, 'RESOURCE_BUDGET', 'The observed window exceeds checkpoint capacity.');
      return {envelopes, bytesRead: result.bytesRead, windowGap, coverageEvidence,
        nextCheckpoint};
    },
  };

  if (config.paged) connector.backfillPage = async input => {
    const {cursor, window} = input;
    requireThat(input.timeBasis === 'publishedAt', 'HISTORY_UNAVAILABLE', 'Only publisher release time can be replayed.');
    const channelRefs = selectedChannels(input.channels, config.kind);
    if (cursor?.boundary) throw unavailable();
    const after = cursor?.after ?? null;
    if (after !== null) requireThat(typeof after === 'string' && /^\d{1,22}$/.test(after),
      'HISTORY_UNAVAILABLE', 'Unsupported historical page cursor.');
    const {page, envelopes, bytesRead} = await read(input, after, undefined, channelRefs);
    const times = envelopes.map(e => e.event.publishedAt);
    // A page with missing or out-of-order dates cannot prove where this time range ends.
    if (!times.every((value, index) => Number.isSafeInteger(value) &&
      (index ? value <= times[index - 1] : cursor?.oldestAt == null || value <= cursor.oldestAt))) throw unavailable();
    const oldest = times.at(-1);
    const exhausted = oldest != null && oldest <= window.startAt;
    const canContinue = times.length > 0 && page.next && (after === null || BigInt(page.next) < BigInt(after));
    const boundary = !exhausted && !canContinue;
    if (!times.length) throw unavailable();
    const terminalReason = exhausted ? 'exhausted' : boundary ? 'provider_cap' : null;
    return {
      envelopes: envelopes.filter(e => e.event.publishedAt > window.startAt && e.event.publishedAt <= window.endAt),
      bytesRead, exhausted, nextCursor: exhausted ? null : boundary ? {boundary: true} : {after: page.next, oldestAt: oldest},
      coverageEvidence: evidence(envelopes, page, channelRefs, terminalReason),
    };
  };
  return connector;
}
