export function parseFxJson(text, codes) {
  const data = JSON.parse(text);
  const base = data?.base || data?.base_code;
  if (typeof base !== 'string' || !base || !data.rates || typeof data.rates !== 'object' || Array.isArray(data.rates)) {
    throw new Error('Expected exchangerate JSON with base and rates');
  }
  if (Object.hasOwn(data, 'result') && data.result !== 'success') {
    throw new Error('Exchange-rate source reports an error: ' + (data['error-type'] ?? data.result));
  }
  const rates = codes.size ? Object.fromEntries([...codes].filter(code => Object.hasOwn(data.rates, code)).map(code => [code, data.rates[code]])) : data.rates;
  const { provider = '', time_last_update_utc = '' } = data;
  return { format: 'exchangerate-json', provider, base, date: data.date || time_last_update_utc,
    total_currencies: Object.keys(data.rates).length, returned_currencies: Object.keys(rates).length, rates };
}

const xmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const fields = { CurrencyName: 'name', Unit: 'unit', ForexBuying: 'forex_buying', ForexSelling: 'forex_selling' };
const invalid = () => { throw new Error('XML parse error: malformed or unsupported TCMB XML'); };

function xmlText(value) {
  return value.replace(/&(?:#x([a-fA-F0-9]+);|#(\d+);|([a-zA-Z]+);)?/g, (raw, hex, decimal, name) => {
    if (Object.hasOwn(xmlEntities, name)) return xmlEntities[name];
    const n = hex ? parseInt(hex, 16) : Number(decimal);
    if (n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff)) {
      return String.fromCodePoint(n);
    }
    invalid();
  });
}

// Read the TCMB document sequentially. Only direct Currency records and their first
// matching fields count; XML declarations never trigger another file or network read.
export function parseFxXml(document, codes) {
  const xml = document.replace(/\r\n?/g, '\n');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\uD800-\uDFFF\uFFFE\uFFFF]/u.test(xml)) invalid();
  const nameAt = /[\p{L}_:][\p{L}\p{M}\p{N}_.:-]*/uy;
  const attrAt = /[ \t\n]+([\p{L}_:][\p{L}\p{M}\p{N}_.:-]*)[ \t\n]*=[ \t\n]*(?:"([^"<]*)"|'([^'<]*)')/uy;
  const stack = [], currencies = [];
  let root, total = 0, offset = 0;
  function until(marker, from) {
    const end = xml.indexOf(marker, from);
    if (end === -1) invalid();
    offset = end + marker.length;
    return xml.slice(from, end);
  }
  function append(value) {
    const current = stack.at(-1);
    if (!current && value.trim()) invalid();
    if (current?.field && !current.hasChild) current.text += value;
  }
  function close(frame) {
    if (frame.field) frame.record[frame.field] = frame.field === 'name' ? frame.text.trim() : frame.text;
    if (frame.currency) currencies.push(frame.currency);
  }
  while (offset < xml.length) {
    if (xml[offset] !== '<') {
      const end = xml.indexOf('<', offset), start = offset;
      offset = end < 0 ? xml.length : end;
      const raw = xml.slice(start, offset);
      if (raw.includes(']]>')) invalid();
      append(xmlText(raw));
      continue;
    }
    if (xml.startsWith('<!--', offset)) {
      if (until('-->', offset + 4).includes('--')) invalid();
      continue;
    }
    if (xml.startsWith('<?', offset)) { until('?>', offset + 2); continue; }
    if (xml.startsWith('<![CDATA[', offset)) {
      if (!stack.length) invalid();
      append(until(']]>', offset + 9));
      continue;
    }
    const closing = xml.startsWith('</', offset);
    nameAt.lastIndex = offset + (closing ? 2 : 1);
    const name = nameAt.exec(xml)?.[0];
    if (!name) invalid();
    offset = nameAt.lastIndex;
    if (closing) {
      const frame = stack.pop();
      while (/[ \t\n]/.test(xml[offset] ?? '')) offset++;
      if (frame?.name !== name || xml[offset++] !== '>') invalid();
      close(frame);
      continue;
    }
    const attrs = Object.create(null);
    attrAt.lastIndex = offset;
    for (let match; (match = attrAt.exec(xml));) {
      if (Object.hasOwn(attrs, match[1])) invalid();
      attrs[match[1]] = xmlText((match[2] ?? match[3]).replace(/[\n\t]/g, ' '));
      offset = attrAt.lastIndex;
    }
    while (/[ \t\n]/.test(xml[offset] ?? '')) offset++;
    const empty = xml.startsWith('/>', offset);
    if (!empty && xml[offset] !== '>') invalid();
    offset += empty ? 2 : 1;

    const parent = stack.at(-1);
    const frame = { name, namespace: attrs.xmlns ?? parent?.namespace ?? '' };
    if (!parent) {
      if (root) invalid();
      if (name !== 'Tarih_Date' || frame.namespace) throw new Error('Expected TCMB Tarih_Date XML');
      root = attrs;
    } else {
      parent.hasChild = true;
      if (stack.length === 1 && name === 'Currency' && !frame.namespace) {
        total++;
        const code = attrs.CurrencyCode || attrs.Kod || '';
        if (!codes.size || codes.has(code.toUpperCase())) {
          frame.currency = { code, name: '', unit: '', forex_buying: '', forex_selling: '' };
          frame.seen = new Set();
        }
      } else if (parent.currency && !frame.namespace && Object.hasOwn(fields, name) && !parent.seen.has(name)) {
        parent.seen.add(name);
        frame.record = parent.currency;
        frame.field = fields[name];
        frame.text = '';
      }
    }
    if (empty) close(frame);
    else stack.push(frame);
  }
  if (stack.length || !root) invalid();
  return { format: 'tcmb-xml', date: root.Date || root.Tarih || '', bulletin_no: root.Bulten_No ?? '',
    total_currencies: total, returned_currencies: currencies.length, currencies };
}
