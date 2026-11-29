import { capability } from '@sesame/plugin-sdk/capabilities';
import { unavailableSource } from './fetch.js';
import { ApiError, digest, now, requireValue } from './support.js';
import { parseRows } from './data.js';
import { publishRows } from './resource-files.js';
import { query as queryChannel } from './channels/registry.js';
import { createEvidenceStore, closeEvidenceStore } from './evidence-store.js';
import { extractSource } from './extract.js';

async function httpRows(url, signal) {
  const source = await queryChannel({ provider: 'http', url }, { type: 'fetch', signal });
  if (source.status === 'unavailable') return source;
  let rows;
  try {
    rows = /json|csv/.test(source.content_type) || /\.(json|csv)(?:$|\?)/i.test(source.url)
      ? parseRows(source.text, /csv/.test(source.content_type) || /\.csv(?:$|\?)/i.test(source.url) ? 'data.csv' : 'data.json')
      : [{ url: source.url, text: source.text }];
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'invalid_request') throw error;
    return unavailableSource(source.url, 'source_content_error', `来源无法规范为数据行：${error.message}`);
  }
  return { source, rows, provenance: { kind: 'observed', source_kind: 'external', provider: source.url, as_of: now(), data_hash: digest(source.bytes), content_type: source.content_type, encoding: source.encoding } };
}

export function createCapabilities(host) {
  const evidence = createEvidenceStore(host);
  return [
    capability('sources_channels', () => evidence.status()),
    capability('sources_search', async (input, signal) => {
      const provider = input.provider ?? 'duckduckgo_lite';
      const value = await queryChannel({ ...input, provider }, { type: 'search', signal });
      if (value.status === 'unavailable') return value;
      const ref = await publishRows(host, { title: `Search: ${value.request.query}`, rows: value.rows, source: value.source,
        provenance: value.provenance, metadata: { kind: 'search_results', query: value.request.query, site: value.request.site,
          time_range: value.request.time_range, coverage: value.coverage } }, [], signal);
      return { status: 'available', provider, query: value.request.query, site: value.request.site,
        time_range: value.request.time_range, ref, results: value.rows, coverage: value.coverage, provenance: value.provenance };
    }),
    capability('sources_fetch', async ({ url, extract = false }, signal) => {
      const value = await httpRows(url, signal);
      if (value.status === 'unavailable') return value;
      const ref = await publishRows(host, { title: value.source.url, rows: value.rows, source: value.source, provenance: value.provenance }, [], signal);
      const result = { status: 'available', ref, text: value.source.text.slice(0, 20000), rowCount: value.rows.length, provenance: value.provenance };
      if (extract && isHtml(value.source)) {
        result.extracted = await extractSource(host, { source_ref: ref }, signal);
        result.text = combinedPreview(result);
      }
      return result;
    }),
    capability('sources_extract', (input, signal) => extractSource(host, input, signal)),
    capability('sources_query', ({ action, ...input }, signal) => {
      if (action === 'read') return evidence.read(input);
      requireValue(action === 'query', 'action 必须是 query 或 read');
      return evidence.query(input, signal);
    }),
    capability('http_query', async ({ query: input }, signal) => {
      const value = await httpRows(input.url, signal);
      if (value.status === 'unavailable') return { items: [], metadata: value };
      return { items: value.rows, metadata: { status: 'available', provenance: value.provenance } };
    }),
    capability('sources_evidence_query', ({ query, page }) => evidence.queryEvidence(query, page)),
    capability('sources_dispose', () => { closeEvidenceStore(host); return { closed: true }; }),
  ];
}

function isHtml(source) {
  const mime = source.content_type.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return true;
  // Some public endpoints omit Content-Type or return a generic binary type.
  return (!mime || mime === 'application/octet-stream') && /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(source.text);
}

// Leave room for the host Run envelope. The fetched bytes and extracted evidence
// have independent, immutable refs, so only the redundant raw preview is shortened.
function combinedPreview(result) {
  const budget = 44 * 1024 - Buffer.byteLength(JSON.stringify({ ...result, text: '' }, null, 2));
  const fits = text => Buffer.byteLength(JSON.stringify(text)) - 2 <= budget;
  if (fits(result.text)) return result.text;
  let low = 0, high = result.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(result.text.slice(0, mid))) low = mid;
    else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(result.text[low - 1])) low--;
  return result.text.slice(0, low);
}
