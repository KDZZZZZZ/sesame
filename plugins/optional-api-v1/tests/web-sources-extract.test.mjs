import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSource } from '../packages/web-sources/extract.js';

const offline = input => extractSource({}, input);
const ref = { id: 'original', revision: '1', kind: 'data', schemaVersion: '1.0.0', digest: 'sha256:' + 'a'.repeat(64) };
const provenance = { kind: 'observed', provider: 'https://example.org/filings/2025/index.html', as_of: '2026-10-25T00:00:00Z' };

function snapshot(content, bytes, pageSize = 256 * 1024) {
  const reads = [];
  const resources = { async read(actual, request) {
    assert.deepEqual(actual, ref);
    if (request.part === 'manifest') return { content: { format: 'json-rows', provenance, ...content } };
    reads.push(request);
    assert.equal(request.encoding, 'base64');
    const offset = request.offset, chunk = bytes.subarray(offset, offset + Math.min(pageSize, request.length));
    const end = offset + chunk.length;
    return { offset, length: chunk.length, total: bytes.length, content: chunk.toString('base64'), ...(end < bytes.length && { nextOffset: end }) };
  } };
  return { resources, reads };
}

test('HTML preserves Unicode character counts, entities, metadata, raw script text and repeated link counts', async () => {
  const emoji = '😀'.repeat(301);
  const links = Array.from({ length: 53 }, (_, i) => `<a href="https://example.org/p/${i}"></a>`).join('');
  const value = await offline({ content: `<title>CAD &amp; &pound;</title><meta content="x > y &copy;" name="description"><header>menu</header><aside>sidebar</aside><style>.x { }</style><nav>index</nav><footer>legal</footer><script>const raw = "</body><p>bad";</script><p>${emoji}</p><a href="/missing-base">R</a><a href="mailto:x@y">M</a><a href="https://example.org/p/0"></a>${links}` });
  assert.equal(value.title, 'CAD & £');
  assert.equal(value.meta_description, 'x > y ©');
  assert.equal(value.text, emoji + ' R M');
  assert.equal(value.text_length, 305);
  assert.equal(value.text_preview, '😀'.repeat(300));
  assert.equal(value.word_count, 3);
  assert.deepEqual(value.links, Array.from({ length: 50 }, (_, i) => `https://example.org/p/${i}`));
  assert.equal(value.link_count, 54);
  assert.equal(value.source, 'inline');
});

test('frozen HTML pages inherit exact evidence and resolve relative links against the final URL', async () => {
  const html = '<p>café</p><a href="../report?a=1&amp;b=2">Report</a>';
  const host = snapshot({ raw: { path: 'source.txt', encoding: 'windows-1252' } }, Buffer.from(html, 'latin1'), 7);
  const value = await extractSource(host, { source_ref: ref });
  assert.equal(value.text, 'café Report');
  assert.deepEqual(value.links, ['https://example.org/filings/report?a=1&b=2']);
  assert.deepEqual(value.source_ref, ref);
  assert.deepEqual(value.source_provenance, provenance);
  assert.equal(value.source, provenance.provider);
  assert.ok(host.reads.length > 1);
});

test('currency documents retain date, field strings, direct-child scope and case-insensitive filters', async () => {
  const json = await offline({ format: 'fx_json', content: JSON.stringify({ base_code: 'USD', time_last_update_utc: 'fixture date', rates: { EUR: 0.9, JPY: 123 } }), codes: ['jPy', 'JPY', 'unlisted'] });
  assert.equal(json.format, 'exchangerate-json');
  assert.equal(json.date, 'fixture date');
  assert.equal(json.total_currencies, 2);
  assert.equal(json.returned_currencies, 1);
  assert.deepEqual(json.rates, { JPY: 123 });
  const xml = '<?xml version="1.0"?><Tarih_Date Tarih="01.01.2025" Bulten_No="25/1"><Currency Kod="USD"><Unit>1</Unit><CurrencyName> A &amp; B </CurrencyName><ForexSelling><![CDATA[1.0500]]></ForexSelling></Currency><Ignored><Currency Kod="EXTRA"/></Ignored><Currency Kod="EUR"/></Tarih_Date>';
  const result = await offline({ format: 'fx_xml', xml_content: xml, codes: ['uSd'] });
  assert.equal(result.format, 'tcmb-xml');
  assert.equal(result.bulletin_no, '25/1');
  assert.equal(result.date, '01.01.2025');
  assert.equal(result.total_currencies, 2);
  assert.equal(result.returned_currencies, 1);
  assert.deepEqual(result.currencies, [{ code: 'USD', name: 'A & B', unit: '1', forex_buying: '', forex_selling: '1.0500' }]);
});

test('invalid documents and ambiguous inputs fail before extraction or publication', async () => {
  for (const input of [{}, {content: 'x', html_content: 'x'}, {source_ref: ref, content: 'x'}, {format: 'html', xml_content: 'x'}, {format:'other', content:'x'}, {content:'x'.repeat(2 * 1024 * 1024 + 1)}]) {
    await assert.rejects(offline(input), {code: 'PARSER_INPUT_INVALID'});
  }
  await assert.rejects(offline({file_path:'../outside.xml'}), /package/);
  for (const xml of ['<other/>', '<Tarih_Date><Currency></Tarih_Date>', '<Tarih_Date>&unbound;</Tarih_Date>', '<!DOCTYPE r [<!ENTITY e "x">]><Tarih_Date>&e;</Tarih_Date>']) {
    await assert.rejects(offline({ format:'fx_xml', content:xml }), {code:'PARSE_ERROR'});
  }
  for (const json of ['{', '[]', '{"base":"USD","rates":[]}', '{"base":"USD","rates":{},"result":"error"}']) {
    await assert.rejects(offline({format:'fx_json', content:json}), {code:'PARSE_ERROR'});
  }
});

test('frozen reads reject oversize, stalled, inconsistent or undecodable source pages', async () => {
  const raw = {raw:{path:'source.txt'}};
  await assert.rejects(extractSource(snapshot(raw, Buffer.alloc(2 * 1024 * 1024 + 1)), {source_ref:ref}), {code:'PARSER_INPUT_INVALID'});
  await assert.rejects(extractSource(snapshot(raw, Buffer.from('x'), 0), {source_ref:ref}), {code:'PARSER_INPUT_INVALID'});
  const host = snapshot(raw, Buffer.from('x'));
  const read = host.resources.read;
  host.resources.read = async (...args) => {
    const page = await read(...args);
    return page.offset === undefined ? page : {...page, offset:1};
  };
  await assert.rejects(extractSource(host, {source_ref:ref}), {code:'PARSER_INPUT_INVALID'});
  await assert.rejects(extractSource(snapshot(raw, Buffer.from([0xff])), {source_ref:ref}), {code:'PARSER_INPUT_INVALID'});
  const legacy = Buffer.from(JSON.stringify([{text:'x'.repeat(2 * 1024 * 1024 + 1)}]));
  await assert.rejects(extractSource(snapshot({path:'rows.json'}, legacy), {source_ref:ref}), {code:'PARSER_INPUT_INVALID'});
});

test('JSON escaping does not count as source bytes; only a sized raw entry permits UTF-8 expansion', async () => {
  const markup = '<script>' + '"'.repeat(1200 * 1024) + '</script>legacy body';
  const serialized = Buffer.from(JSON.stringify([{ text: markup }]));
  assert.ok(serialized.length > 2 * 1024 * 1024);
  const legacy = await extractSource(snapshot({ path: 'rows.json' }, serialized), { source_ref: ref });
  assert.equal(legacy.text, 'legacy body');

  const latin = Buffer.concat([Buffer.from('<script>'), Buffer.alloc(1024 * 1024, 0x80), Buffer.from('</script>raw body')]);
  assert.ok(Buffer.byteLength(new TextDecoder('windows-1252').decode(latin)) > 2 * 1024 * 1024);
  const expanded = await extractSource(snapshot({ raw: { path: 'source.txt', encoding: 'windows-1252' } }, latin), { source_ref: ref });
  assert.equal(expanded.text, 'raw body');
});
