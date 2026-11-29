import { NewsError, requireThat } from './registry.js';

const ATOM = 'http://www.w3.org/2005/Atom';
const CONTENT = 'http://purl.org/rss/1.0/modules/content/';
const DC = 'http://purl.org/dc/elements/1.1/';
const DCTERMS = 'http://purl.org/dc/terms/';
const FEEDBURNER = 'http://rssnamespace.org/feedburner/ext/1.0';
const invalid = () => { throw new NewsError('CONTRACT_CHANGED', 'The response is not a supported UTF-8 RSS or Atom feed.'); };
const xmlNames = {amp:'&', lt:'<', gt:'>', quot:'"', apos:"'"};
const htmlNames = {...xmlNames, nbsp:' ', ndash:'–', mdash:'—', hellip:'…', lsquo:'‘', rsquo:'’', ldquo:'“', rdquo:'”', copy:'©', reg:'®', trade:'™', euro:'€', pound:'£', yen:'¥', bull:'•'};

function unescape(value, html = false) {
  const names = html ? htmlNames : xmlNames;
  return value.replace(/&(?:#(x[\da-f]+|\d+)|([a-z][a-z\d]+));|&/gi, (match, number, name) => {
    if (name && Object.hasOwn(names, name)) return names[name];
    if (number) {
      const code = /^x/i.test(number) ? parseInt(number.slice(1), 16) : Number(number);
      if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff))) return String.fromCodePoint(code);
    }
    return html ? match : invalid();
  });
}

function webUrl(raw, base) {
  if (!raw) return null;
  const url = URL.parse(raw, base);
  return url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
}

// Read this small XML dialect without a browser or an external entity resolver. Offsets
// identify original entry fragments, including the publisher's CDATA and exact whitespace.
function parseTree(text, feedUrl) {
  const stack = [];
  let root, offset = 0, count = 0;
  const nameAt = /[A-Za-z_:][\w.:-]*/y;
  const attributeAt = /([A-Za-z_:][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  function consumeUntil(marker, from) {
    const end = text.indexOf(marker, from);
    if (end < 0) invalid();
    offset = end + marker.length;
    return end;
  }
  while (offset < text.length) {
    const start = offset, parent = stack.at(-1);
    if (text[offset] !== '<') {
      const end = text.indexOf('<', offset);
      offset = end < 0 ? text.length : end;
      const part = text.slice(start, offset);
      if (parent) parent.children.push(unescape(part));
      else if (part.trim()) invalid();
      continue;
    }
    if (text.startsWith('<!--', offset)) { consumeUntil('-->', offset + 4); continue; }
    if (text.startsWith('<![CDATA[', offset)) {
      if (!parent) invalid();
      const end = consumeUntil(']]>', offset + 9);
      parent.children.push(text.slice(start + 9, end));
      continue;
    }
    if (text.startsWith('<?', offset)) { consumeUntil('?>', offset + 2); continue; }
    if (text.startsWith('</', offset)) {
      nameAt.lastIndex = offset + 2;
      const name = nameAt.exec(text)?.[0];
      offset = nameAt.lastIndex;
      while (/\s/.test(text[offset] ?? '')) offset++;
      if (!parent || parent.name !== name || text[offset++] !== '>') invalid();
      parent.end = offset;
      stack.pop();
      continue;
    }
    nameAt.lastIndex = offset + 1;
    const name = nameAt.exec(text)?.[0];
    if (!name || (!parent && root)) invalid();
    requireThat(++count <= 100000 && stack.length < 64, 'RESOURCE_BUDGET', 'The feed exceeds the XML structure budget.');
    offset = nameAt.lastIndex;
    const attrs = Object.create(null);
    for (;;) {
      const before = offset;
      while (/\s/.test(text[offset] ?? '')) offset++;
      if (text[offset] === '>' || text.startsWith('/>', offset)) break;
      if (before === offset) invalid();
      attributeAt.lastIndex = offset;
      const a = attributeAt.exec(text);
      if (!a || Object.hasOwn(attrs, a[1])) invalid();
      attrs[a[1]] = unescape(a[2] ?? a[3]);
      offset = attributeAt.lastIndex;
    }
    const namespaces = Object.create(parent?.namespaces ?? null);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'xmlns') namespaces[''] = value;
      else if (key.startsWith('xmlns:')) namespaces[key.slice(6)] = value;
    }
    const [prefix, local] = name.includes(':') ? name.split(':') : ['', name];
    if (prefix && !namespaces[prefix]) invalid();
    const base = parent?.base ?? feedUrl;
    const node = {name, local, namespace:namespaces[prefix] ?? '', namespaces, attrs, children:[], start, end:null,
      base:attrs['xml:base'] ? webUrl(attrs['xml:base'], base) : base, language:attrs['xml:lang'] ?? parent?.language ?? null};
    if (parent) parent.children.push(node);
    else root = node;
    if (text.startsWith('/>', offset)) { offset += 2; node.end = offset; }
    else { offset++; stack.push(node); }
  }
  if (!root || stack.length) invalid();
  return root;
}

const children = (node, name, ns = '') => node.children.filter(child => typeof child === 'object' && child.local === name && child.namespace === ns);
const child = (node, name, ns) => children(node, name, ns)[0];
const rawText = node => node ? node.children.map(part => typeof part === 'string' ? part : rawText(part)).join('') : '';
const field = (node, name, ns) => rawText(child(node, name, ns)).trim() || null;
const normalize = text => text.replace(/[ \t\r\f]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// Credit and licensing extensions can appear under a media group as well as directly
// on a channel or item. Collect them for the publisher policy without entering other items.
function publicationNotices(node, notices = []) {
  for (const part of node.children) {
    if (typeof part === 'string' || ['item', 'entry'].includes(part.local)) continue;
    if (/^(?:author|creator|contributor|publisher|source|rights|rightsHolder|copyright|license|credit)$/i.test(part.local)) {
      const label = normalize(rawText(part));
      if (label) notices.push(label);
      for (const key of ['url','href','rdf:resource']) if (part.attrs[key]) notices.push(part.attrs[key]);
    } else publicationNotices(part, notices);
  }
  return notices;
}
const blockElement = /^(?:p|br|div|li|blockquote|h[1-6]|tr)$/i;
function htmlText(value) {
  const markup = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const parts = [];
  let cursor = 0, hidden = null;
  for (const match of value.matchAll(markup)) {
    if (!hidden) parts.push(value.slice(cursor, match.index));
    const tag = match[2]?.toLowerCase();
    if (tag === 'script' || tag === 'style') {
      if (!hidden && !match[1]) hidden = tag;
      else if (tag === hidden && match[1]) hidden = null;
    } else if (!hidden && blockElement.test(tag)) parts.push('\n');
    cursor = match.index + match[0].length;
  }
  if (!hidden) parts.push(value.slice(cursor));
  return unescape(parts.join(''), true);
}

function richNode(node, atom = false) {
  if (!node || (atom && node.attrs.src)) return null;
  const type = atom ? (node.attrs.type ?? 'text').toLowerCase() : 'html';
  if (['text', 'text/plain'].includes(type)) return normalize(rawText(node)) || null;
  if (!['html','text/html','xhtml','application/xhtml+xml'].includes(type)) return null;
  function render(n) {
    return n.children.map(part => {
      if (typeof part === 'string') return type === 'xhtml' || type === 'application/xhtml+xml' ? part : htmlText(part);
      if (part.local === 'script' || part.local === 'style') return '';
      const value = render(part);
      return blockElement.test(part.local) ? '\n' + value + '\n' : value;
    }).join('');
  }
  return normalize(render(node)) || null;
}

const unique = values => [...new Set(values.filter(Boolean))];
const values = (node, name, ns) => children(node, name, ns).map(part => normalize(rawText(part)));
const articleHost = url => URL.parse(url)?.hostname;

function atomAuthors(node) {
  return children(node, 'author', ATOM).map(person => field(person, 'name', ATOM)).filter(Boolean);
}

function rightsNotices(node) {
  const fields = [['copyright', ''], ['rights', ATOM], ['rights', DC], ['rights', DCTERMS], ['license', DCTERMS]];
  return fields.flatMap(([name, ns]) =>
    children(node, name, ns).map(part => normalize(rawText(part)) || part.attrs['rdf:resource'])).filter(Boolean);
}

function feedAttribution(entry, feedCredits, atom, preset, url, topics) {
  const source = child(entry, 'source', atom ? ATOM : '');
  const sourceName = (atom && source ? field(source, 'title', ATOM) : normalize(rawText(source))) ||
    field(entry, 'publisher', DC) || field(entry, 'publisher', DCTERMS) || null;
  const sourceLink = atom && source ? children(source, 'link', ATOM).find(n => (n.attrs.rel ?? 'alternate') === 'alternate') : null;
  const sourceUrl = webUrl(atom ? sourceLink?.attrs.href : source?.attrs.url, sourceLink?.base ?? source?.base);
  const authors = atom ? atomAuthors(entry) : values(entry, 'author');
  authors.push(...values(entry, 'creator', DC), ...values(entry, 'creator', DCTERMS));
  if (atom && !authors.length && source) authors.push(...atomAuthors(source));
  if (atom && !authors.length) authors.push(...feedCredits.authors);
  // An RSS source URL identifies its channel, not an original story. For a
  // syndicator retain its article link as sourceUrl, unless an original is identified.
  const originalLink = child(entry, 'origLink', FEEDBURNER);
  const explicitOriginal = webUrl(rawText(originalLink).trim(), originalLink?.base);
  const host = articleHost(url);
  const sourceArticle = sourceUrl && host && articleHost(sourceUrl) === host && url !== sourceUrl;
  const originalUrl = explicitOriginal ?? (sourceArticle ? url : null);
  const labels = topics.map(label => label.toLowerCase());
  const contentType = labels.includes('opinion') ? 'opinion' : labels.includes('analysis') || labels.includes('technical analysis') ? 'analysis' :
    preset.contentType ?? 'unknown';
  return {feedPublisher:{id:preset.publisherId, name:preset.publisher},
    namedSource:sourceName || sourceUrl ? {name:sourceName, url:sourceUrl} : null,
    authors:unique(authors), rightsNotices:unique([...feedCredits.rights, ...rightsNotices(entry)]), contentType, originalUrl};
}

function readDate(raw) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(raw ?? '');
  const rfc = /^(?:[A-Z]{3},\s*)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(UT|UTC|GMT|Z|[ECMP][SD]T|[+-]\d{2}:?\d{2})$/i.exec(raw ?? '');
  const parsed = iso ?? rfc;
  const timezone = parsed?.at(-1) ?? null;
  let timestamp = null;
  if (parsed) {
    const month = iso ? Number(iso[2]) : 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(rfc[2].toLowerCase()) + 1;
    const day = Number(iso?.[3] ?? rfc[1]), year = Number(iso?.[1] ?? rfc[3]);
    const t = Date.parse(raw);
    if (month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() &&
        Number(parsed[4]) < 24 && Number(parsed[5]) < 60 && Number(parsed[6] ?? 0) < 60 &&
        (!/^[+-]/.test(timezone) || (Number(timezone.slice(1,3)) < 24 && Number(timezone.slice(-2)) < 60)) &&
        Number.isSafeInteger(t) && t >= 0) timestamp = t;
  }
  return {timestamp, evidence:{raw, timezone, precision:iso?.[7] ? 'fractional_second' : parsed?.[6] ? 'second' : parsed ? 'minute' : null, parserVersion:'rss-date/1'}};
}

// This projection preserves the parse_feed snapshot contract, including literal source dates and relative links.
export function projectFeedXml(xml,limit) {
  const root = parseTree(xml);
  const atom = root.local === 'feed' && root.namespace === ATOM;
  const ns = atom ? ATOM : '';
  const feed = atom ? root : root.local === 'rss' && !root.namespace && child(root,'channel');
  if (!feed) invalid();
  const firstText = node => typeof node?.children[0] === 'string' ? node.children[0] : '';
  const value = (node,tag) => firstText(child(node,tag,ns));
  const strip = input => input.replace(/<[^>]+>/g,' ').replace(/\s+/gu,' ').trim();
  const nodes = children(feed,atom ? 'entry' : 'item',ns);
  return {format:atom ? 'atom' : 'rss',feed_title:strip(value(feed,'title')),
    feed_updated:atom ? value(feed,'updated') : value(feed,'lastBuildDate') || value(feed,'pubDate'),entry_count:nodes.length,
    entries:nodes.slice(0,limit).map(node=>{
      const links=children(node,'link',ns);
      const link=atom ? links.find(entry=>(entry.attrs.rel ?? 'alternate')==='alternate')?.attrs.href || links[0]?.attrs.href || '' : value(node,'link');
      const snippet=atom ? value(node,'content') || value(node,'summary') : value(node,'description');
      return {title:strip(value(node,'title')),link,published:atom ? value(node,'published') || value(node,'updated') : value(node,'pubDate'),
        id:value(node,atom?'id':'guid'),content_snippet:Array.from(strip(snippet)).slice(0,300).join('')};
    })};
}

export function parseFeedDocument(bytes, preset) {
  let text;
  try { text = new TextDecoder('utf-8', {fatal:true}).decode(bytes); } catch { invalid(); }
  const encoding = /^\s*<\?xml\s+[^?]*?\bencoding\s*=\s*["']([^"']+)/i.exec(text)?.[1];
  if (encoding && !/^utf-?8$/i.test(encoding)) invalid();
  const root = parseTree(text, preset.url);
  const atom = root.local === 'feed' && root.namespace === ATOM;
  const feed = atom ? root : root.local === 'rss' && !root.namespace && child(root, 'channel');
  if (!feed) invalid();
  const language = feed.language ?? field(feed, 'language') ?? preset.language;
  const ns = atom ? ATOM : '';
  const entries = children(feed, atom ? 'entry' : 'item', ns);
  const notices = publicationNotices(feed);
  const feedCredits = {authors:atom ? atomAuthors(feed) : [], rights:rightsNotices(feed)};
  const ttl = !atom && field(feed, 'ttl');
  const minutes = /^\d+$/.test(ttl ?? '') ? Number(ttl) : 0;
  const ttlMs = minutes > 0 && Number.isSafeInteger(minutes) ? Math.min(2147483647, minutes * 60000) : 0;
  return {ttlMs, entries:entries.map(entry => {
    const title = richNode(child(entry, 'title', ns), atom);
    const fullNode = atom ? child(entry, 'content', ATOM) : child(entry, 'encoded', CONTENT);
    const summaryNode = child(entry, atom ? 'summary' : 'description', ns);
    const omitFull = preset.headlinesOnly || preset.summaryOnly;
    const full = omitFull ? null : richNode(fullNode, atom);
    const summary = preset.headlinesOnly ? null : richNode(summaryNode, atom);
    if (!title && !(omitFull ? fullNode || summaryNode : full || summary)) invalid();
    const publication = readDate(field(entry, atom ? 'published' : 'pubDate', ns) ?? (!atom ? field(entry, 'date', DC) : null));
    const update = readDate(field(entry, 'updated', ATOM));
    const guid = child(entry, atom ? 'id' : 'guid', ns);
    const upstreamId = rawText(guid).trim() || null;
    const links = children(entry, 'link', ns);
    const alternate = atom ? links.find(n => (n.attrs.rel ?? 'alternate') === 'alternate' && (!n.attrs.type || n.attrs.type === 'text/html')) ??
      links.find(n => (n.attrs.rel ?? 'alternate') === 'alternate') : links[0];
    const url = webUrl(atom ? alternate?.attrs.href : rawText(alternate).trim(), alternate?.base) ??
      (!atom && guid && guid.attrs.isPermaLink !== 'false' && /^https?:\/\//i.test(upstreamId ?? '') ? webUrl(upstreamId) : null);
    const body = full ?? (summary === title ? null : summary);
    const topics = unique([...children(entry, 'category', ns).map(n => atom ? n.attrs.label || n.attrs.term : normalize(rawText(n))),
      ...values(entry, 'subject', DC), ...values(entry, 'subject', DCTERMS)]);
    const attribution = feedAttribution(entry, feedCredits, atom, preset, url, topics);
    const creditedPublisher = attribution.namedSource?.name;
    return {
      publicationNotices:[...notices, ...publicationNotices(entry)],
      rawBytes:omitFull ? null : Buffer.from(text.slice(entry.start, entry.end), 'utf8'),
      mediaType:atom ? 'application/atom+xml' : 'application/rss+xml',
      event:{
        // Each subscription feed is its own publisher ID namespace (Fed's feeds overlap).
        providerEventId:upstreamId ? preset.id + '#' + upstreamId : null,
        identityKey:url ? preset.id + '#' + url : null,
        sourceUrl:url, title:title ?? '', text:body, kind:preset.kind, language:entry.language ?? language,
        publisher:creditedPublisher ? {id:creditedPublisher === preset.publisher ? preset.publisherId : null, name:creditedPublisher, verification:'upstream_credit'} :
          preset.aggregator ? {id:null, name:null} : {...attribution.feedPublisher, verification:'feed_publisher'},
        attribution, topics,
        publishedAt:publication.timestamp, sourceUpdatedAt:update.timestamp,
        sourceTime:publication.evidence.raw ? publication.evidence : update.evidence,
        content:{status:full ? 'full_text' : body ? 'excerpt' : title ? 'headline_only' : 'unavailable', transformationVersion:'rss-text/1'},
      },
    };
  })};
}

export function parseFeed(bytes, preset) {
  return parseFeedDocument(bytes, preset).entries;
}
