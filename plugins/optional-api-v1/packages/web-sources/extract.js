import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import manifest from './package.json' with { type: 'json' };
import { publishFiles } from './artifact-files.js';
import { digest } from './support.js';
import { extractHtml } from './extract-html.js';
import { parseFxJson, parseFxXml } from './extract-fx.js';

const SOURCE_BYTES = 2 * 1024 * 1024;
const DECODED_BYTES = 8 * 1024 * 1024;
const OUTPUT_BYTES = 24 * 1024;
const PAGE_BYTES = 256 * 1024;
const aliases = { html: 'html_content', fx_json: 'json_content', fx_xml: 'xml_content' };
const inputKeys = ['source_ref', 'file_path', 'content', ...Object.values(aliases)];
const invalid = message => { throw Object.assign(new Error(message), { code: 'PARSER_INPUT_INVALID' }); };
const byteSize = value => Buffer.byteLength(JSON.stringify(value, null, 2));

function decode(bytes, encoding = 'utf-8') {
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { invalid('Source cannot be decoded with the declared encoding'); }
}

async function entryBytes(host, ref, entry, limit, signal) {
  const chunks = [];
  let offset = 0, total;
  for (;;) {
    signal?.throwIfAborted();
    const page = await host.resources.read(ref, { part: 'content', entry, offset, length: PAGE_BYTES, encoding: 'base64' });
    if (!Number.isSafeInteger(page.total) || page.total < 0 || page.total > limit || (total !== undefined && page.total !== total)) {
      invalid('Source snapshot exceeds its read limit or changed during reading');
    }
    total = page.total;
    if (page.offset !== offset || !Number.isSafeInteger(page.length) || page.length < 0 || page.length > Math.min(PAGE_BYTES, total - offset) ||
        typeof page.content !== 'string' || page.content.length !== 4 * Math.ceil(page.length / 3)) invalid('Invalid source byte range');
    const bytes = Buffer.from(page.content, 'base64');
    if (bytes.length !== page.length) invalid('Invalid source page encoding');
    chunks.push(bytes);
    offset += bytes.length;
    if (offset === total) return Buffer.concat(chunks, total);
    if (!bytes.length || page.nextOffset !== offset) invalid('Source read made no progress');
  }
}

async function frozenInput(host, ref, signal) {
  if (ref?.kind !== 'data') invalid('source_ref must be an exact data artifact');
  const { content } = await host.resources.read(ref, { part: 'manifest' });
  if (content?.format !== 'json-rows') invalid('Expected a frozen source in json-rows format');
  let text;
  if (content.raw?.path) {
    text = decode(await entryBytes(host, ref, content.raw.path, SOURCE_BYTES, signal), content.raw.encoding ?? 'utf-8');
  } else {
    // Older snapshots stored a single decoded text or JSON-object row. Its JSON
    // escaping can exceed the original byte budget; bound both container and decoded value.
    if (!content.path) invalid('Source snapshot lacks an original entry');
    const serialized = decode(await entryBytes(host, ref, content.path, 12 * SOURCE_BYTES, signal));
    let rows;
    try { rows = JSON.parse(serialized); } catch { invalid('Invalid frozen rows JSON'); }
    if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') {
      invalid('Snapshot lacks original bytes; expected one text or JSON-object row');
    }
    text = typeof rows[0].text === 'string' ? rows[0].text : JSON.stringify(rows[0]);
    // Row-only fetches stored UTF-8 text and had no original bytes or encoding.
    // Only a raw entry proves that a larger decoded value came from a <=2 MiB response.
    if (Buffer.byteLength(text) > SOURCE_BYTES) invalid('Legacy source row exceeds the 2 MiB input limit');
  }
  if (!text || Buffer.byteLength(text) > DECODED_BYTES) invalid('Decoded source must be nonempty and at most 8 MiB UTF-8');
  const provenance = content.provenance ?? {};
  return { text, origin: { source: provenance.provider || 'artifact:' + ref.id, source_ref: ref, source_provenance: provenance } };
}

async function sampleInput(file, signal) {
  if (typeof file !== 'string' || !file || win32.parse(file).root || isAbsolute(file) || /[:\x00-\x1f]/.test(file)) {
    invalid('file_path must be relative to the plugin package');
  }
  const root = await realpath(import.meta.dirname);
  const inside = target => {
    const path = relative(root, target);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) invalid('file_path escapes the plugin package');
    return target;
  };
  const target = inside(await realpath(inside(resolve(root, file))));
  const handle = await open(target, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > SOURCE_BYTES) invalid('Expected a package file of at most 2 MiB');
    const bytes = await handle.readFile({ signal });
    if (!bytes.length || bytes.length > SOURCE_BYTES) invalid('Package sample must be nonempty and at most 2 MiB');
    return { text: decode(bytes), origin: { source: file } };
  } finally { await handle.close(); }
}

async function boundResult(host, format, result, signal) {
  if (byteSize(result) <= OUTPUT_BYTES) return result;
  const rows = JSON.stringify([result]);
  const isHtml = format === 'html';
  const entries = { structured: 'rows.json' };
  const files = { 'rows.json': rows };
  const provenance = {
    kind: result.source_ref ? 'derived' : result.source === 'inline' ? 'user_input' : 'demo',
    transform: 'sources_extract', format, derived_at: new Date().toISOString(), data_hash: digest(rows),
    ...(result.source_ref && { source: result.source_provenance }),
  };
  const content = { format: 'json-rows', path: 'rows.json', rowCount: 1, columns: Object.keys(result).map(key => ({ key })), provenance };
  if (isHtml) {
    entries.text = 'text.txt';
    files['text.txt'] = { bytes: result.text, mediaType: 'text/plain; charset=utf-8' };
    content.text = { path: entries.text, encoding: 'utf-8', characters: result.text_length, bytes: Buffer.byteLength(result.text) };
  }
  const ref = await publishFiles(host, { kind: 'data', content, files, dependencies: result.source_ref ? [result.source_ref] : [] }, signal);
  const summary = { output_truncated: true, result_ref: ref, result_entries: entries, result_bytes: Buffer.byteLength(rows), version: result.version,
    ...(isHtml && { links: [] }),
    ...(result.source_ref && { source_ref: result.source_ref }) };
  const fields = isHtml
    ? { title: result.title.slice(0, 512), text_preview: result.text_preview, text_length: result.text_length,
        word_count: result.word_count, link_count: result.link_count, meta_description: result.meta_description.slice(0, 512) }
    : { format: result.format, date: result.date, base: result.base, total_currencies: result.total_currencies,
        returned_currencies: result.returned_currencies, result_preview: rows.slice(0, 4000) };
  for (const [key, value] of Object.entries({ ...fields, source: result.source, source_provenance: result.source_provenance })) {
    if (value !== undefined && byteSize({ ...summary, [key]: value }) <= OUTPUT_BYTES) summary[key] = value;
  }
  if (isHtml) {
    for (const url of result.links) {
      if (byteSize({ ...summary, links: [...summary.links, url] }) > OUTPUT_BYTES) break;
      summary.links.push(url);
    }
  }
  return summary;
}

export async function extractSource(host, input, signal) {
  signal?.throwIfAborted();
  const format = input.format ?? 'html';
  if (!Object.hasOwn(aliases, format)) invalid('format must be html, fx_json or fx_xml');
  const selected = inputKeys.filter(key => input[key] !== undefined);
  if (selected.length !== 1 || !['content', 'file_path', 'source_ref', aliases[format]].includes(selected[0])) {
    invalid('Provide exactly one source_ref, file_path, content or matching format-specific content');
  }
  if (input.codes !== undefined && (format === 'html' || !Array.isArray(input.codes) || input.codes.some(code => typeof code !== 'string'))) {
    invalid('codes must be an array of currency codes for an FX document');
  }
  const key = selected[0];
  let text, origin;
  if (key === 'source_ref') ({ text, origin } = await frozenInput(host, input.source_ref, signal));
  else if (key === 'file_path') ({ text, origin } = await sampleInput(input.file_path, signal));
  else {
    text = input[key];
    if (typeof text !== 'string' || !text || Buffer.byteLength(text) > SOURCE_BYTES) invalid('Inline source must be nonempty UTF-8 text of at most 2 MiB');
    origin = { source: 'inline' };
  }
  signal?.throwIfAborted();
  let result;
  try {
    if (format === 'html') result = extractHtml(text, origin.source_provenance?.provider);
    else {
      const codes = new Set((input.codes ?? []).map(code => code.toUpperCase()));
      result = format === 'fx_xml' ? parseFxXml(text, codes) : parseFxJson(text, codes);
    }
  } catch (error) { throw Object.assign(error, { code: 'PARSE_ERROR' }); }
  return boundResult(host, format, { ...result, ...origin, version: manifest.version }, signal);
}
