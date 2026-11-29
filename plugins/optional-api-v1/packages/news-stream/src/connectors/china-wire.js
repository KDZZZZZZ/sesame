import { NewsError, requireThat } from './registry.js';

export function contract(condition) {
  requireThat(condition, 'CONTRACT_CHANGED', 'The public flash response does not match its recorded format.');
}

export function checkBusinessStatus(code, expected) {
  contract(typeof code === 'string' || typeof code === 'number');
  if (String(code) === String(expected)) return;
  if (String(code) === '429') throw new NewsError('RATE_LIMITED', 'The publisher limited this request.', {retryable: true});
  if (['401', '403'].includes(String(code))) throw new NewsError('PERMISSION_DENIED', 'The publisher rejected anonymous access.');
  throw new NewsError('SOURCE_UNAVAILABLE', 'The publisher did not return a successful feed result.', {retryable: true});
}

const whitespace = /\s/;
function skipSpace(text, offset) {
  while (offset < text.length && whitespace.test(text[offset])) offset++;
  return offset;
}

// The input is already validated JSON. Locate original record slices without reserializing
// the objects, losing escape spellings or storing the whole page with each record.
function stringEnd(text, offset) {
  for (let i = offset + 1; i < text.length; i++) {
    if (text[i] === '"') return i + 1;
    if (text[i] === '\\') i++;
  }
  contract(false);
}

function valueEnd(text, offset) {
  if (text[offset] === '"') return stringEnd(text, offset);
  if (text[offset] !== '{' && text[offset] !== '[') {
    while (offset < text.length && !/[\s,}\]]/.test(text[offset])) offset++;
    return offset;
  }
  let depth = 0;
  for (let i = offset; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') i = stringEnd(text, i) - 1;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (!depth) return i + 1;
    }
  }
  contract(false);
}

function member(text, start, name) {
  contract(text[start] === '{');
  let offset = skipSpace(text, start + 1);
  let found;
  while (text[offset] !== '}') {
    const end = stringEnd(text, offset);
    const key = JSON.parse(text.slice(offset, end));
    offset = skipSpace(text, skipSpace(text, end) + 1);
    if (key === name) found = offset; // Match JSON.parse's last-key semantics.
    offset = skipSpace(text, valueEnd(text, offset));
    if (text[offset] === ',') offset = skipSpace(text, offset + 1);
  }
  contract(found !== undefined);
  return found;
}

export function parsePage(bytes, path, unwrap, metadata) {
  let text, payload;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (unwrap) text = unwrap(text);
    payload = JSON.parse(text);
  } catch {
    throw new NewsError('CONTRACT_CHANGED', 'The public endpoint did not return the expected UTF-8 JSON.');
  }
  const page = metadata(payload);
  let items = payload;
  let start = skipSpace(text, 0);
  for (const name of path) {
    contract(items && typeof items === 'object' && Object.hasOwn(items, name));
    items = items[name];
    start = member(text, start, name);
  }
  contract(Array.isArray(items) && text[start] === '[');
  let offset = skipSpace(text, start + 1);
  const rows = items.map(data => {
    contract(data && typeof data === 'object' && !Array.isArray(data));
    const end = valueEnd(text, offset);
    const rawBytes = Buffer.from(text.slice(offset, end));
    offset = skipSpace(text, end);
    if (text[offset] === ',') offset = skipSpace(text, offset + 1);
    return {data, rawBytes};
  });
  contract(text[offset] === ']');
  return {...page, rows};
}

const entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};
export function visibleText(value) {
  if (value == null || value === '') return '';
  contract(typeof value === 'string');
  return value.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:p|div|br|li|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => {
      if (name[0] !== '#') return entities[name.toLowerCase()];
      const hex = name[1].toLowerCase() === 'x';
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
    }).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function upstreamId(value) {
  if (typeof value === 'number') contract(Number.isSafeInteger(value));
  else contract(typeof value === 'string');
  const id = String(value);
  contract(/^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return id;
}

export function cnTime(raw) {
  const sourceTime = {raw: raw == null ? null : String(raw), timezone: 'Asia/Shanghai', precision: 'second', parserVersion: '1'};
  const normalized = typeof raw === 'string' && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(raw) ? raw.replace(' ', 'T') : null;
  let publishedAt = normalized ? Date.parse(normalized + '+08:00') : null;
  if (!Number.isSafeInteger(publishedAt) || publishedAt < 0 ||
      new Date(publishedAt + 8 * 3600000).toISOString().slice(0, 19) !== normalized) publishedAt = null;
  return {sourceTime, publishedAt};
}

export function unixSeconds(raw) {
  const sourceTime = {raw: raw == null ? null : String(raw), timezone: 'UTC', precision: 'second', parserVersion: '1'};
  const ms = /^\d{1,11}$/.test(sourceTime.raw ?? '') ? Number(raw) * 1000 : null;
  return {sourceTime, publishedAt: Number.isSafeInteger(ms) && ms >= 0 ? ms : null};
}

export function cursorId(value) {
  if (value == null || value === 0 || value === '' || value === '0') return null;
  contract((typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{1,22}$/.test(String(value)));
  return String(value);
}

export function headline(title, text) {
  if (title) return title;
  if (!text) return '';
  return /^【([^】]+)】/.exec(text)?.[1] ?? text.split('\n', 1)[0];
}
