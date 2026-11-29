// Static WHATWG named character references, including the legacy semicolonless names.
// Source: https://html.spec.whatwg.org/entities.json
import namedReferences from './html-entities.json' with { type: 'json' };

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const hiddenTags = new Set(['script', 'style', 'noscript', 'nav', 'footer', 'header', 'aside', 'ix:hidden']);
const rawEnds = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi };
const hiddenStyle = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i;
const legacyControls = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

function decode(value) {
  return value.replace(/&(?:#x([a-f\d]+);?|#(\d+);?|([a-z][a-z\d]{0,31};?))/gi, (raw, hex, decimal, name) => {
    if (name) {
      for (let end = name.length; end > 1; end--) {
        const prefix = name.slice(0, end);
        if (Object.hasOwn(namedReferences, prefix)) return namedReferences[prefix] + name.slice(end);
      }
      return raw;
    }
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
    if (code >= 0x80 && code <= 0x9f) return legacyControls[code - 0x80];
    if (code === 0x7f || (code < 32 && ![9, 10, 12, 13].includes(code)) ||
        (code >= 0xfdd0 && code <= 0xfdef) || (code & 0xffff) >= 0xfffe) return '';
    return String.fromCodePoint(code);
  });
}

function startTag(html, offset) {
  const attr = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/y;
  const attrs = Object.create(null);
  while (offset < html.length) {
    if (html[offset] === '>') return { attrs, end: offset + 1, empty: false };
    if (html.startsWith('/>', offset)) return { attrs, end: offset + 2, empty: true };
    attr.lastIndex = offset;
    const match = attr.exec(html);
    if (!match) { offset++; continue; }
    attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? '');
    offset = attr.lastIndex;
  }
}

function absoluteLink(href, base) {
  if (typeof href !== 'string') return;
  const absolute = URL.parse(href);
  const url = absolute ?? (base && URL.parse(href, base));
  if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
    // Keep the original spelling of already-absolute links, as in frozen historical results.
    return absolute && /^https?:\/\//i.test(href) ? href : url.href;
  }
}

export function extractHtml(html, base) {
  const markup = /<!--|<!|<\?|<(\/?)([a-z][^\s/>]*)/gi;
  const elements = [], open = new Map(), links = new Set(), parts = [];
  let offset = 0, title = '', description = '', linkCount = 0;
  function data(value) {
    if (!value || elements.at(-1)?.hidden) return;
    const text = decode(value).trim();
    if (!text) return;
    if (elements.at(-1)?.inTitle) title += text;
    else parts.push(text);
  }
  while (offset < html.length) {
    markup.lastIndex = offset;
    const token = markup.exec(html);
    if (!token) { data(html.slice(offset)); break; }
    data(html.slice(offset, token.index));
    const tag = token[2]?.toLowerCase();
    if (!tag || token[1]) {
      const marker = token[0] === '<!--' ? '-->' : '>';
      const end = html.indexOf(marker, markup.lastIndex);
      offset = end < 0 ? html.length : end + marker.length;
      if (tag && open.has(tag)) {
        const index = open.get(tag);
        while (elements.length > index) {
          const frame = elements.pop();
          if (frame.previous === undefined) open.delete(frame.tag);
          else open.set(frame.tag, frame.previous);
        }
      }
      continue;
    }
    const parsed = startTag(html, markup.lastIndex);
    if (!parsed) { data(html.slice(token.index)); break; }
    offset = parsed.end;
    const { attrs, empty } = parsed;
    if (Object.hasOwn(rawEnds, tag) && !empty) {
      // Markup-like text inside scripts and styles cannot close an outer element.
      const end = rawEnds[tag];
      end.lastIndex = offset;
      offset = end.test(html) ? end.lastIndex : html.length;
      continue;
    }
    const parent = elements.at(-1);
    const hidden = parent?.hidden || hiddenTags.has(tag) || Object.hasOwn(attrs, 'hidden') || hiddenStyle.test(attrs.style ?? '');
    if (!hidden && tag === 'a') {
      const link = absoluteLink(attrs.href, base);
      if (link) {
        linkCount++;
        if (links.size < 50) links.add(link);
      }
    }
    if (!hidden && tag === 'meta' && attrs.name?.toLowerCase() === 'description') description = attrs.content ?? '';
    if (!empty && !voidTags.has(tag)) {
      const index = elements.length;
      elements.push({ tag, hidden, inTitle: parent?.inTitle || tag === 'title', previous: open.get(tag) });
      open.set(tag, index);
    }
  }
  const text = parts.join(' ').replace(/[\p{White_Space}\u001c-\u001f]+/gu, ' ').trim();
  let textLength = 0, previewEnd = 0, words = text ? 1 : 0;
  for (const character of text) {
    if (textLength < 300) previewEnd += character.length;
    if (character === ' ') words++;
    textLength++;
  }
  return { title, text, text_preview: text.slice(0, previewEnd), text_length: textLength,
    links: [...links], meta_description: description, word_count: words, link_count: linkCount };
}
