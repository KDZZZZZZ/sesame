import { canonical, digest, NewsError, requireThat, validateInput } from './registry.js';
import { conditionalGet } from '../transport.js';
import { publicMetadata } from './public-metadata.js';

const pageSize = 20;
const reviewDepth = 3;
const maxResponseBytes = 2 * 1024 * 1024;
const rights = { retain: { raw: false }, readStored: { raw: false }, freeze: { raw: false }, useInModel: false };

export function milliseconds(value) {
  if (value == null || value === '' || value === 0 || value === '0') return null;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  requireThat(Number.isSafeInteger(parsed) && parsed > 0, 'SOURCE_UNAVAILABLE', 'Invalid announcement timestamp.');
  return parsed;
}

export function timestampFact(name, value) {
  const time = milliseconds(value);
  return time === null ? [] : [{ name, rawValue: String(value), numericValue: String(time), unit: 'ms since Unix epoch' }];
}

function announcement(row, spec, locale) {
  requireThat(typeof row?.title === 'string' && row.title.trim() && typeof row.url === 'string',
    'SOURCE_UNAVAILABLE', 'The publisher returned an incomplete announcement.');
  const link = URL.parse(row.url);
  requireThat(link?.protocol === 'https:' && !link.username && !link.password && !link.port
    && (link.hostname === spec.site || link.hostname.endsWith('.' + spec.site)),
    'SOURCE_UNAVAILABLE', 'The announcement link is outside the publisher site.');
  const entry = spec.fields(row);
  const publishedAt = milliseconds(entry.published);
  const excerpt = entry.excerpt;
  requireThat(excerpt == null || typeof excerpt === 'string', 'SOURCE_UNAVAILABLE', 'Invalid announcement description.');
  requireThat(entry.topics.every(topic => typeof topic === 'string'), 'SOURCE_UNAVAILABLE', 'Invalid announcement topic.');
  const event = {
    kind: 'exchange_announcement', title: row.title, excerpt: excerpt || null, sourceUrl: link.href, language: locale,
    publisher: { id: spec.site, name: spec.publisher }, publishedAt,
    sourceTime: publishedAt === null ? null : { raw: String(entry.published), timezone: 'UTC', precision: 'millisecond', parserVersion: '1' },
    topics: [...new Set(entry.topics.filter(Boolean))], structuredFacts: entry.facts,
    content: { status: excerpt ? 'excerpt' : 'headline_only', mediaType: 'text/plain', transformationVersion: '1' },
  };
  return { event, category: entry.category };
}

// The publisher lists give article URLs, not native event IDs. The store derives identity from the URL.
function membership(channels, locale, category) {
  return channels.filter(({spec}) => spec.selector.locale === locale
    && (!spec.selector.category || spec.selector.category === category)).map(ch => ch.ref);
}

function envelopes(rows, channels, locale) {
  const result = [];
  for (const {event, category} of rows) {
    const channelRefs = membership(channels, locale, category);
    if (channelRefs.length) result.push({event, channelRefs, rights});
  }
  return result;
}

function coverage(page, refs, reason) {
  const times = page.rows.map(item => item.event.publishedAt).filter(Number.isSafeInteger);
  return {channelRefs: refs, itemCount: page.rows.length, providerTotal: page.total,
    upstreamCursor: page.number < page.lastPage ? page.number + 1 : null, terminalReason: reason,
    oldestPublishedAt: times.length ? Math.min(...times) : null, newestPublishedAt: times.length ? Math.max(...times) : null};
}

export function exchangeConnector(spec, fetchImpl) {
  const channelInputSchema = {type: 'object', required: ['kind', 'locale'], additionalProperties: false,
    properties: {kind: {const: spec.kind}, locale: {enum: spec.locales}, category: {enum: spec.categories}}};
  const sourceInputSchema = {type: 'object', required: ['connectorId', 'label', 'configurationProfileId'], additionalProperties: false,
    properties: {connectorId: {const: spec.id}, label: {type: 'string', minLength: 1}, configurationProfileId: {type: 'null'}}};
  const groupsOf = channels => {
    const groups = new Map();
    for (const channel of channels) {
      const selector = channel.spec.selector;
      validateInput(channelInputSchema, selector, 'selector');
      const key = canonical([selector.locale, selector.category ?? null]);
      if (!groups.has(key)) groups.set(key, {key, selector, refs: []});
      groups.get(key).refs.push(channel.ref);
    }
    requireThat(groups.size, 'INVALID_INPUT', 'A poll requires at least one channel.');
    return [...groups.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  };

  async function read(selector, number, budget, signal, validators) {
    const {url, headers} = spec.request(selector, number, pageSize);
    const response = await conditionalGet({url, headers, allowedOrigins: [new URL(spec.endpoint).origin],
      maxBytes: Math.min(budget.maxBytes, maxResponseBytes), timeoutMs: budget.maxDurationMs, signal,
      checkpoint: validators, fetchImpl});
    if (response.notModified) return {notModified: true, validators: response.nextCheckpoint};
    let payload;
    try { payload = JSON.parse(response.bytes.toString('utf8')); }
    catch { throw new NewsError('SOURCE_UNAVAILABLE', 'The announcement index did not return JSON.', {retryable: true}); }
    const {list, lastPage, total} = spec.page(payload, pageSize);
    requireThat(Array.isArray(list) && list.length <= pageSize && Number.isSafeInteger(lastPage) && lastPage >= 0
      && (list.length > 0 ? number <= lastPage : number > lastPage),
      'SOURCE_UNAVAILABLE', 'The publisher returned inconsistent pagination.');
    return {number, rows: list.map(row => announcement(row, spec, selector.locale)), lastPage, total,
      validators: response.nextCheckpoint, bytesRead: response.bytes.length};
  }

  return {
    describe() {
      return {id: spec.id, version: '1', implementationState: 'implemented', transports: ['poll'], isolateSelectors: true,
        historyCapability: {supported: true, timeBases: ['publishedAt']}, revisionCapability: {supported: true},
        minPollIntervalMs: 60000, maxRequestsPerMinute: 12, contentKinds: ['exchange_announcement'],
        configurationProfiles: [], sourceInputSchema, channelInputSchema,
        ...publicMetadata({surface: 'official_api', references: spec.references, checkedAt: spec.checkedAt, reachability: 'reachable'}),
        access: {collect: {status: 'allowed', basis: 'The official announcement index supports an anonymous GET.'},
          readStored: {status: 'allowed', basis: 'Local reading of the public index, attributed metadata and supplied descriptions.'},
          freeze: {status: 'allowed', basis: 'Private snapshot of locally readable index fields.'},
          useInModel: {status: 'unknown', basis: 'No verified permission to transmit the publisher content to a model.'}}};
    },

    async poll({channels, attributionChannels = channels, checkpoint, budget, signal}) {
      const groups = groupsOf(channels);
      const index = (checkpoint?.nextGroup ?? 0) % groups.length;
      const {key, selector, refs} = groups[index];
      const saved = checkpoint?.groups?.[key] ?? {};
      const depth = Math.min(saved.lastPage ?? 1, reviewDepth);
      // A poll charges exactly one request. Rotate selectors and revisit recent older pages for edits.
      const number = saved.headReads >= 3 && depth >= 2 ? Math.min(saved.reviewPage ?? 2, depth) : 1;
      const page = await read(selector, number, budget, signal, number === 1 ? saved.validators : undefined);
      const next = {...saved};
      let windowGap = false;
      if (number === 1) {
        next.headReads = Math.min((saved.headReads ?? 0) + 1, 3);
        next.validators = page.validators;
        if (!page.notModified) {
          const ids = page.rows.map(({event}) => digest(event.sourceUrl).slice(0, 32));
          if (ids.length) {
            const current = new Set(ids);
            windowGap = Boolean(saved.ids?.length && !saved.ids.some(id => current.has(id)));
            next.ids = ids;
          }
        }
      } else {
        next.headReads = 0;
        next.reviewPage = number < depth ? number + 1 : 2;
      }
      if (!page.notModified) {
        next.lastPage = page.lastPage;
        next.total = page.total;
      }
      const nextCheckpoint = {nextGroup: (index + 1) % groups.length, groups: {...checkpoint?.groups, [key]: next}};
      if (page.notModified) {
        const observed = {rows: [], number, total: saved.total ?? null, lastPage: saved.lastPage ?? 1};
        return {envelopes: [], notModified: true, nextCheckpoint, windowGap: false, coverageEvidence: coverage(observed, refs, null)};
      }
      const observed = coverage(page, refs, number < page.lastPage ? 'rolling_limit' : 'exhausted');
      return {envelopes: envelopes(page.rows, attributionChannels, selector.locale), bytesRead: page.bytesRead,
        nextCheckpoint, windowGap, coverageEvidence: observed};
    },

    async backfillPage({channel, cursor, window, timeBasis, budget, signal}) {
      requireThat(timeBasis === 'publishedAt', 'HISTORY_UNAVAILABLE', 'Only announcement publication time can be enumerated.');
      requireThat(cursor?.terminal !== 'provider_cap', 'HISTORY_UNAVAILABLE', 'The visible announcement index cannot verify the remainder of this window.');
      const [{selector, refs}] = groupsOf([channel]);
      const number = cursor?.page ?? 1;
      requireThat(Number.isSafeInteger(number) && number >= 1, 'INVALID_INPUT', 'Invalid announcement page.');
      const page = await read(selector, number, budget, signal);
      requireThat(!page.notModified, 'SOURCE_UNAVAILABLE', 'An unconditional history read needs an index page.');
      const ids = page.rows.map(({event}) => digest(event.sourceUrl).slice(0, 32));
      const fingerprint = digest(ids);
      requireThat(!cursor || fingerprint !== cursor.previous, 'HISTORY_UNAVAILABLE', 'The index repeated the preceding page.');
      const items = envelopes(page.rows, [channel], selector.locale);
      requireThat(items.every(({event}) => event.publishedAt !== null), 'HISTORY_UNAVAILABLE',
        'This index page contains undated announcements outside a verifiable publication-time range.');
      // Pinned articles and display dates can reorder pages. A single old date never exhausts the requested window.
      const evidence = coverage(page, refs, null);
      const firstPageCount = cursor?.firstPageCount ?? page.lastPage;
      const firstTotal = cursor?.firstTotal ?? page.total;
      const readCount = (cursor?.readCount ?? 0) + page.rows.length;
      const floors = [cursor?.oldestAt, evidence.oldestPublishedAt].filter(Number.isSafeInteger);
      const oldestAt = floors.length ? Math.min(...floors) : null;
      const unstable = Boolean(cursor?.unstable || firstPageCount !== page.lastPage || firstTotal !== page.total
        || new Set(ids).size < ids.length || cursor?.previousIds?.some(id => ids.includes(id))
        || (number < page.lastPage && ids.length < pageSize));
      const atEnd = number >= page.lastPage;
      const exhausted = atEnd && !unstable && oldestAt !== null && oldestAt <= window.startAt
        && (firstTotal === null || readCount === firstTotal);
      let nextCursor = null;
      if (!atEnd) {
        nextCursor = {page: number + 1, previous: fingerprint, previousIds: ids, firstPageCount, firstTotal, readCount, oldestAt, unstable};
      } else {
        // Commit the last available records even if the publisher's index stops short of the requested history.
        evidence.terminalReason = exhausted ? 'exhausted' : 'provider_cap';
        if (!exhausted) nextCursor = {terminal: 'provider_cap'};
      }
      return {envelopes: items.filter(({event}) => window.startAt < event.publishedAt && event.publishedAt <= window.endAt),
        bytesRead: page.bytesRead, exhausted, nextCursor, coverageEvidence: evidence};
    },
  };
}
