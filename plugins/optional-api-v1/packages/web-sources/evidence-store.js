import { randomUUID } from 'node:crypto';
import { digest } from './support.js';
import { closeRecords, readRecords, records } from './records.js';
import { publishRows } from './resource-files.js';
import { normalizeQuery, profileFor, status as channelStatus } from './channels/registry.js';
import { check } from './channels/common.js';
import { queryStructured } from './transport.js';

export { closeRecords as closeEvidenceStore };

function compact(value) {
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}… [presentation shortened; full value is in the dataset]` : value;
  if (Array.isArray(value)) return value.slice(0, 40).map(compact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [key, compact(item)]));
  return value;
}

function page(rows, offset = 0, limit = 20) {
  const result = [];
  let bytes = 0, presentationTruncated = false;
  for (const row of rows.slice(offset, offset + limit)) {
    const text = JSON.stringify(row);
    let displayed = text.length > 24000 ? compact(row) : row;
    if (Buffer.byteLength(JSON.stringify(displayed)) > 60000) displayed = { presentation_truncated: true, record_sha256: digest(text), preview_json: Buffer.from(text).subarray(0, 8000).toString('utf8'), note: 'Full record is retained in the registered dataset.' };
    const size = Buffer.byteLength(JSON.stringify(displayed));
    if (result.length && bytes + size > 64000) break;
    result.push(displayed); bytes += size;
    presentationTruncated ||= displayed !== row;
  }
  return { rows: result, total: rows.length, offset, next_offset: offset + result.length < rows.length ? offset + result.length : null, presentation_truncated: presentationTruncated };
}

function selected(rows, args) {
  return rows.filter(row => {
    const observed = typeof row.observed_at === 'string' ? row.observed_at.slice(0, 10) : null;
    if (args.start && (!observed || observed < args.start)) return false;
    if (args.end && (!observed || observed > args.end)) return false;
    if (args.as_of && !(Date.parse(row.content_available_at) <= Date.parse(args.as_of))) return false;
    return true;
  }).sort((a, b) => String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? '')) || String(b.available_at ?? '').localeCompare(String(a.available_at ?? ''))).slice(0, args.limit);
}

const identityFields = ['kind', 'provider', 'symbol', 'cik', 'statement', 'period', 'series_id', 'market_code', 'metric', 'subreddit', 'parameters'];
function identity(query) {
  const values = identityFields.map(key => key === 'period' && query.provider === 'fmp' && query.kind === 'fundamentals'
    ? query.period ?? 'annual' : query[key] ?? null);
  return JSON.stringify(values, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

const newestFirst = (left, right) => right.retrieved_at.localeCompare(left.retrieved_at);
const byCheckTime = (left, right) => right.checked_at.localeCompare(left.checked_at);

function findDataset(host, id, requireSnapshot = true) {
  check(typeof id === 'string' && id.length <= 100 && /^(?:web-sources|financial-research)-[a-f0-9-]+(?:-raw)?$/.test(id), 'Invalid research dataset ID.');
  const base = id.endsWith('-raw') ? id.slice(0, -4) : id;
  function find(repo) {
    const snapshot = repo.get('research_snapshots', base);
    if (requireSnapshot && (!snapshot || (snapshot.id !== id && snapshot.raw_dataset_id !== id))) return;
    const dataset = repo.get('datasets', id);
    if (dataset) return { snapshot, dataset };
  }
  const located = readRecords(host, false, find) ?? (id.startsWith('financial-research-') && readRecords(host, true, find));
  check(located, 'Research evidence not found.', 'NOT_FOUND');
  return located;
}

export function createEvidenceStore(host, { now = Date.now, fetch, env = process.env, timeoutMs = 15000 } = {}) {
  const evidenceRef = id => ({ datasetId: id, source: { providerId: host.context.pluginId + '#evidence', revision: host.context.pluginRevision },
    query: { dataset_id: id } });
  const saved = collection => [false, true].flatMap(legacy => readRecords(host, legacy, repo => repo.list(collection)));
  const snapshots = () => saved('research_snapshots').sort(newestFirst);
  const configuration = () => ({ env, legacyMapping: readRecords(host, true, repo => repo.get('research_config', 'default')?.values) });
  const unavailable = (args, reason, sources = []) => ({ status: 'source_unavailable', provider: args.provider, kind: args.kind, reason, rows: [],
    dataset_id: null, raw_dataset_id: null, sources, retrieved_at: new Date(now()).toISOString(),
    warnings: ['No research conclusion can be drawn from this unavailable source.'] });
  const access = (args, status, count, reason = null) => ({ id: [args.provider, args.kind, args.statement ?? '', args.period ?? ''].join(':'),
    query: args, checked_at: new Date(now()).toISOString(), status, reason, row_count: count });

  return {
    status() {
      const channels = channelStatus(configuration());
      const checks = new Map();
      for (const row of saved('research_access').sort(byCheckTime)) if (!checks.has(row.id)) checks.set(row.id, row);
      return {
        plugin_id: host.context.pluginId,
        channels: channels.map(channel => ({ ...channel, last_checks: [...checks.values()]
          .filter(row => row.query.provider === channel.id && channel.kinds.includes(row.query.kind)).map(({ id, ...row }) => row) })),
        credentials: Object.fromEntries(channels.flatMap(channel => Object.keys(channel.fields).map(field => [field, channel.configured]))),
        recent_snapshots: snapshots().slice(0, 20).map(row => ({ dataset_id: row.id, raw_dataset_id: row.raw_dataset_id, query: row.query,
          retrieved_at: row.retrieved_at, row_count: row.row_count })),
      };
    },

    read({ dataset_id: id, offset = 0, limit = 20 }) {
      check(Number.isInteger(offset) && offset >= 0 && offset <= 10000 && Number.isInteger(limit) && limit >= 1 && limit <= 100, 'Invalid evidence page.');
      const { snapshot, dataset } = findDataset(host, id);
      return { status: 'saved_evidence', dataset_id: id, ref: dataset.ref, evidence: evidenceRef(id), provenance: dataset.provenance,
        ...(dataset.provenance.series && { series: dataset.provenance.series }), ...page(dataset.rows, offset, limit), warnings: snapshot.warnings };
    },

    queryEvidence({ dataset_id: id }, { cursor, limit }) {
      check(cursor === undefined || typeof cursor === 'string' && /^(0|[1-9]\d*)$/.test(cursor), 'Invalid evidence cursor.');
      const offset = Number(cursor ?? 0);
      check(Number.isSafeInteger(offset) && Number.isInteger(limit) && limit >= 1 && limit <= 1000, 'Invalid evidence page.');
      // Older host DataRefs can address a frozen dataset directly, independently of the discovery index.
      const { dataset: { rows, ...metadata } } = findDataset(host, id, false);
      check(offset <= rows.length, 'Evidence cursor exceeds the saved dataset.');
      const end = Math.min(rows.length, offset + limit);
      return { items: rows.slice(offset, end), ...(end < rows.length && { nextCursor: String(end) }),
        metadata: { ...metadata, producer_plugin_id: metadata.producer_plugin_id ?? (id.startsWith('financial-research-') ? 'sesame/financial-research' : host.context.pluginId),
          inputs: (metadata.input_ids ?? []).map(datasetId => ({ datasetId, query: { dataset_id: datasetId } })) } };
    },

    async query(input, signal) {
      signal?.throwIfAborted();
      if (['news', 'filings', 'macro', 'sentiment', 'cot'].includes(input.kind)) {
        return { ...unavailable(input, 'SOURCE_MOVED'), warnings: ['Use sesame/news-stream news_channels, news_fetch and news_query. Existing evidence remains readable with sources_query action=read.'] };
      }
      const args = await normalizeQuery(input, now());
      signal?.throwIfAborted();
      const channel = profileFor(args.provider, 'structured');
      if (args.as_of && (channel.history ?? 'saved_snapshot') === 'saved_snapshot') {
        const key = identity(args);
        const record = snapshots().find(row => identity(row.query) === key && Date.parse(row.retrieved_at) <= Date.parse(args.as_of));
        if (!record) return unavailable(args, 'HISTORICAL_SNAPSHOT_UNAVAILABLE');
        const { dataset } = findDataset(host, record.id);
        const rows = selected(dataset.rows, args);
        return { status: rows.length ? 'saved_evidence' : 'partial', provider: args.provider, kind: args.kind,
          dataset_id: record.id, raw_dataset_id: record.raw_dataset_id, evidence: evidenceRef(record.id), raw_evidence: evidenceRef(record.raw_dataset_id),
          ref: dataset.ref, raw_ref: findDataset(host, record.raw_dataset_id).dataset.ref, ...page(rows, 0, args.limit),
          retrieved_at: record.retrieved_at, as_of: args.as_of, sources: record.sources, coverage: { ...record.coverage, saved_query: record.query, returned: rows.length },
          warnings: [...record.warnings, 'Reused the latest saved matching snapshot acquired before the cutoff; its original bounded coverage still applies.'] };
      }

      const { result, sources, redactResult, reason } = await queryStructured(args, { ...configuration(), now, fetch: fetch ?? globalThis.fetch, timeoutMs, signal });
      signal?.throwIfAborted();
      if (reason) {
        records(host).access(access(args, 'source_unavailable', null, reason));
        return unavailable(args, reason, sources);
      }
      const rows = redactResult(selected(result.candidates, args));
      const retrievedAt = new Date(now()).toISOString();
      const id = 'web-sources-' + randomUUID(), rawId = id + '-raw';
      const warnings = [...result.warnings];
      const excluded = args.as_of ? result.candidates.filter(row => !(Date.parse(row.content_available_at) <= Date.parse(args.as_of))).length : 0;
      if (excluded) warnings.push(excluded + ' source records were excluded because this content was not shown to be available by as_of.');
      if (rows.some(row => row.available_at === null)) warnings.push('Some source publication times are unknown. Their content is known only from this retrieval onward.');
      const coverage = { requested_limit: args.limit, returned: rows.length, source_candidates: result.candidates.length,
        excluded_by_cutoff: excluded, limited: result.limited || rows.length < result.candidates.length, as_of: args.as_of ?? null };
      const metadata = result.series ? { series: redactResult(result.series) } : {};
      const provenance = { kind: 'observed', source_kind: 'external', as_of: retrievedAt, provider: args.provider, sources, query: args,
        retrieved_at: retrievedAt, coverage, ...metadata, untrusted_source_text: true,
        precision: 'Source numbers and decimal strings are retained as received; JSON numbers retain JSON numeric precision.' };
      const raw = { id: rawId, title: args.kind + ' raw source evidence', rows: rows.map((row, index) => ({ index, source_url: row.source_url,
        retrieved_at: row.retrieved_at, available_at: row.available_at, content_available_at: row.content_available_at, availability: row.availability, raw: row.data })),
        provenance: { ...provenance, retention: 'Selected eligible source records; secrets redacted. Full response hashes identify the fetched payloads; excluded future records are not retained in this dataset.' } };
      const normalized = { id, title: [args.kind, args.symbol ?? args.cik].filter(Boolean).join(' '), rows, input_ids: [rawId], provenance };
      const rawRef = await publishRows(host, raw, [], signal);
      const ref = await publishRows(host, normalized, [rawRef], signal);
      signal?.throwIfAborted();
      const repo = records(host), status = !rows.length || coverage.limited ? 'partial' : 'ok';
      repo.transaction(() => {
        repo.add('datasets', { ...raw, ref: rawRef, producer_plugin_id: host.context.pluginId });
        repo.add('datasets', { ...normalized, ref, producer_plugin_id: host.context.pluginId });
        repo.add('research_snapshots', { id, raw_dataset_id: rawId, query: args, retrieved_at: retrievedAt, row_count: rows.length, sources, coverage, warnings });
        repo.access(access(args, status, rows.length));
      });
      return { status, provider: args.provider, kind: args.kind, dataset_id: id, raw_dataset_id: rawId,
        evidence: evidenceRef(id), raw_evidence: evidenceRef(rawId), ref, raw_ref: rawRef, ...page(rows, 0, args.limit),
        retrieved_at: retrievedAt, sources, coverage, ...metadata, warnings };
    },
  };
}

