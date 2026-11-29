import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { closed, integer, requireThat } from './connectors/registry.js';
import { projectFeedXml } from './connectors/rss-xml.js';

const MAX_SOURCE = 2 * 1024 * 1024;
const fail = message => { throw Object.assign(new Error(message), { code:'PARSER_INPUT_INVALID' }); };
async function boundResult(host, name, result, signal) {
  if (Buffer.byteLength(JSON.stringify(result, null, 2)) <= 24 * 1024) return result;
  const rows = JSON.stringify([result], null, 2);
  const files = [{ path: 'rows.json', mediaType: 'application/json', text: rows }];
  if (typeof result.text === 'string') files.push({ path: 'text.txt', mediaType: 'text/plain; charset=utf-8', text: result.text });
  const root = await host.resources.create({ kind: 'directory', lifetime: 'durable', name: `parsed-${randomUUID()}` }, { signal });
  let ref;
  try {
    for (const file of files) await host.resources.create({ kind: 'blob', parent: root, name: file.path, lifetime: 'durable', source: { content: file.text, encoding: 'utf8' } }, { signal });
    const provenance = { kind: result.source_ref ? 'derived' : result.source === 'inline' ? 'user_input' : 'demo', transform: name, derived_at: new Date().toISOString(), data_hash: `sha256:${createHash('sha256').update(rows).digest('hex')}`, ...(result.source_provenance ? { source: result.source_provenance } : {}) };
    ({ ref } = await host.resources.publish(root, {
      kind: 'data', schemaVersion: '1.0.0',
      content: { format: 'json-rows', path: 'rows.json', rowCount: 1, columns: Object.keys(result).map(key => ({ key })), provenance, ...(typeof result.text === 'string' ? { text: { path: 'text.txt', encoding: 'utf-8', characters: result.text_length, bytes: Buffer.byteLength(result.text) } } : {}) },
      dependencies: result.source_ref ? [result.source_ref] : [],
      blobs: files.map(file => ({ entry: file.path, path: file.path, mediaType: file.mediaType })),
    }, { signal }));
  } finally { await host.resources.remove(root, { expectedVersion: root.version, mode: 'permanent' }); }
  const summary = {};
  for (const key of ['title', 'format', 'feed_title', 'feed_updated', 'entry_count', 'text_length', 'word_count', 'link_count', 'base', 'date', 'total_currencies', 'returned_currencies', 'version']) {
    if (typeof result[key] === 'string') summary[key] = result[key].slice(0, 512);
    else if (typeof result[key] === 'number') summary[key] = result[key];
  }
  if (Array.isArray(result.entries)) summary.returned_entries = result.entries.length;
  const bounded = { output_truncated: true, result_ref: ref, result_entries: { structured: 'rows.json', ...(typeof result.text === 'string' ? { text: 'text.txt' } : {}) }, result_bytes: Buffer.byteLength(rows), ...(result.source_ref ? { source_ref: result.source_ref } : {}) };
  const preview = { ...summary,
    ...(typeof result.text === 'string' ? { text_preview: result.text.slice(0, 4000) } : { result_preview: rows.slice(0, 4000) }),
    // Complete original provenance is retained in rows.json even for unusually long URLs.
    ...(Buffer.byteLength(JSON.stringify(result.source_provenance ?? {})) < 4096 ? { source: result.source, ...(result.source_provenance ? { source_provenance: result.source_provenance } : {}) } : {}),
  };
  for (const [key, value] of Object.entries(preview)) if (Buffer.byteLength(JSON.stringify({ ...bounded, [key]: value }, null, 2)) <= 24 * 1024) bounded[key] = value;
  return bounded;
}

async function entryBytes(host, ref, path, maxBytes, signal) {
  const chunks = []; let offset = 0, total;
  for (;;) {
    signal?.throwIfAborted();
    const part = await host.resources.read(ref, { part: 'content', entry: path, offset, length: 256 * 1024, encoding: 'base64' });
    if (!Number.isSafeInteger(part.total) || part.total > maxBytes || total !== undefined && total !== part.total) fail('Source snapshot exceeds its read limit or changed during reading');
    total = part.total;
    const bytes = Buffer.from(part.content, 'base64');
    if (part.offset !== offset || bytes.length !== part.length) fail('Source snapshot returned an invalid byte range');
    chunks.push(bytes); offset += bytes.length;
    if (offset === total) break;
    if (!bytes.length || part.nextOffset !== offset) fail('Source snapshot reading made no progress');
  }
  return Buffer.concat(chunks);
}

async function sourceInput(host, ref, signal) {
  if (ref?.kind !== 'data') fail('source_ref must be the exact data artifact returned by the fetch capability');
  const manifest = await host.resources.read(ref, { part: 'manifest' }), content = manifest.content;
  if (content?.format !== 'json-rows') fail('source_ref must contain a frozen source snapshot in json-rows format');
  let text;
  if (content.raw?.path) text = new TextDecoder(content.raw.encoding ?? 'utf-8', { fatal: true }).decode(await entryBytes(host, ref, content.raw.path, MAX_SOURCE, signal));
  else {
    // Existing snapshots retain HTML/XML in one text row, or a JSON object as one row.
    const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await entryBytes(host, ref, content.path, 12 * MAX_SOURCE, signal)));
    if (!Array.isArray(rows) || rows.length !== 1) fail('Snapshot lacks original source bytes; expected one original text or JSON-object row');
    text = typeof rows[0]?.text === 'string' ? rows[0].text : JSON.stringify(rows[0]);
  }
  if (typeof text !== 'string' || !text.length || Buffer.byteLength(text) > 4 * MAX_SOURCE) fail('Decoded source text exceeds the 8 MiB UTF-8 limit');
  return { text, provenance: content.provenance ?? {} };
}

export async function parseNewsFeed(host,input,signal) {
  closed(input,['xml_content','file_path','source_ref','max_entries'],[]);
  requireThat(['xml_content','file_path','source_ref'].filter(key=>key in input).length===1,'INVALID_INPUT','Supply one XML snapshot, inline string or bundled sample.');
  const max = integer(input.max_entries ?? 10,1,100,'max_entries');
  signal?.throwIfAborted();
  let text, source='inline', provenance;
  if (input.source_ref) {
    const snapshot=await sourceInput(host,input.source_ref,signal);
    text=snapshot.text;
    provenance=snapshot.provenance;
    source=provenance.provider ?? 'artifact:'+input.source_ref.id;
  } else if (input.file_path !== undefined) {
    requireThat(input.file_path==='sample.atom','INVALID_INPUT','Select the bundled sample.atom feed.');
    source=input.file_path;
    text=await readFile(new URL('../sample.atom',import.meta.url),'utf8');
  } else {
    text=input.xml_content;
    requireThat(typeof text==='string' && text.length && Buffer.byteLength(text)<=MAX_SOURCE,'INVALID_INPUT','Inline XML must be 1 byte to 2 MiB.');
  }
  const {version}=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const result={...projectFeedXml(text,max),source,version,...(input.source_ref?{source_ref:input.source_ref,source_provenance:provenance}:{})};
  return boundResult(host,'news_parse_feed',result,signal);
}
