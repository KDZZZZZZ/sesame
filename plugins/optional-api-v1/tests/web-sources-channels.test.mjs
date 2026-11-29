import { legacySnapshot } from './financial-research-legacy-fixture.mjs';
import { closeRecords as closeLegacy, records as legacyRecords } from '../packages/financial-research/records.js';
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceStore as createService } from '../packages/web-sources/evidence-store.js';
import { createCapabilities } from '../packages/web-sources/index.js';
import { records, closeRecords } from '../packages/web-sources/records.js';
import { hostRoot, nativeHost } from './host-v2-fixture.mjs';

const test = (name, fn) => nodeTest(name, { skip: !hostRoot }, fn);
const legacyHost = f => f.native.attach('financial-research', () => []);
async function readTool(f, dataset_id) {
  const result = await f.host.capabilities.invoke('sesame/web-sources#sources_query', { action: 'read', dataset_id });
  assert.equal(result.type, 'run');
  const { run } = await f.native.runtime.runs.wait(result.run.id, { timeoutMs: 10000 });
  assert.equal(run.status, 'completed', JSON.stringify(run.error));
  return run.output;
}
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

async function fixture(t, responder = () => []) {
  const native = await nativeHost(t), host = native.attach('web-sources', createCapabilities);
  native.onDispose(() => closeRecords(host));
  let time = Date.parse('2026-10-13T17:00:00Z'); const calls = [];
  const env = { FMP_API_KEY: 'fictional-fmp-secret', SEC_USER_AGENT: 'Sesame fixture contact@example.invalid' };
  const fetch = async (address, options) => {
    calls.push({ address: new URL(address), options }); const value = await responder(new URL(address), options);
    return value instanceof Response ? value : json(value);
  };
  const create = options => createService(host, { now: () => time, env, fetch, ...options });
  return { native, host, env, calls, datasets: () => records(host).list('datasets'), dataset: id => records(host).get('datasets', id), create, service: create(), advance: ms => time += ms, time: () => time };
}

test('channel discovery lists all on-demand adapters and reports credential presence without probing providers or exposing values', async t => {
  const f = await fixture(t);
  const status = f.service.status();
  assert.deepEqual(status.channels.map(channel => channel.id), ['duckduckgo_lite', 'http', 'sec', 'fmp']);
  assert.equal(status.channels.every(channel => channel.configured), true);
  delete f.env.FMP_API_KEY;
  assert.equal(f.service.status().channels.find(channel => channel.id === 'fmp').configured, false);
  f.env.SESAME_FINANCIAL_FMP_API_KEY = 'host-fmp-test';
  f.env.FMP_API_KEY = 'legacy-fmp-test';
  f.env.SESAME_FINANCIAL_SEC_USER_AGENT = 'host-sec-test';
  f.env.SEC_USER_AGENT = 'legacy-sec-test';
  assert.doesNotMatch(JSON.stringify(f.service.status()), /(?:host|legacy)-(?:sec|fmp)-test/);
  assert.equal(f.calls.length, 0);
  await f.service.query({kind:'prices',symbol:'FIX'});
  assert.equal(f.calls[0].address.searchParams.get('apikey'), 'host-fmp-test');
  await f.service.query({kind:'fundamentals',cik:'42'});
  assert.equal(f.calls[1].options.headers['User-Agent'], 'host-sec-test');
});

test('existing environment-name mappings are read privately from the retired package and host configuration has precedence', async t => {
  const f = await fixture(t), retired = legacyHost(f);
  legacyRecords(retired).put('research_config', { id: 'default', values: { fmp_key_env: 'CUSTOM_FMP_KEY' } });
  closeLegacy(retired);
  f.env.CUSTOM_FMP_KEY = 'custom-test-key';
  await f.service.query({ kind: 'prices', symbol: 'FIX' });
  assert.equal(f.calls[0].address.searchParams.get('apikey'), f.env.CUSTOM_FMP_KEY);
  f.env.SESAME_FINANCIAL_FMP_API_KEY = 'host-key';
  await f.service.query({ kind: 'prices', symbol: 'FIX' });
  assert.equal(f.calls[1].address.searchParams.get('apikey'), f.env.SESAME_FINANCIAL_FMP_API_KEY);
  delete f.env.SESAME_FINANCIAL_FMP_API_KEY;
  delete f.env.CUSTOM_FMP_KEY;
  assert.ok(f.env.FMP_API_KEY);
  assert.equal(f.service.status().credentials.fmp_api_key, false);
  assert.equal((await f.service.query({ kind: 'prices', symbol: 'FIX' })).reason, 'SOURCE_CREDENTIAL_MISSING');
  f.env.SESAME_FINANCIAL_FMP_API_KEY = 'invalid\r\nheader';
  assert.equal((await f.service.query({ kind: 'prices', symbol: 'FIX' })).reason, 'SOURCE_CREDENTIAL_MISSING');
  assert.equal(f.calls.length, 2);
});

test('current research saves source and raw evidence, redacts API keys, and survives a new service instance', async t => {
  const f = await fixture(t, () => [{ symbol: 'FIX', date: '2026-10-12', open: '100.0000000000000001', close: 103, api_key: 'accidental upstream credential', note: 'fictional-fmp-secret', url: 'https://financialmodelingprep.com/example?apikey=fictional-fmp-secret&api_key=another-hidden-key&access_token=a-hidden-token&symbol=FIX' }]);
  const result = await f.service.query({ kind: 'prices', symbol: 'fix', limit: 3 });
  assert.equal(result.status, 'partial');
  assert.equal(result.rows[0].data.open, '100.0000000000000001');
  assert.equal(result.rows[0].available_at, null);
  assert.equal(result.rows[0].content_available_at, '2026-10-13T17:00:00.000Z');
  assert.equal(f.calls[0].address.hostname, 'financialmodelingprep.com');
  assert.equal(f.calls[0].address.pathname, '/stable/historical-price-eod/non-split-adjusted');
  assert.equal(f.calls[0].address.searchParams.get('apikey'), f.env.FMP_API_KEY);
  assert.equal(f.calls[0].options.redirect, 'error');
  assert.match(result.sources[0].response_sha256, /^sha256:[a-f0-9]{64}$/);
  assert.equal(result.sources[0].url.includes('apikey'), false);
  closeRecords(f.host);
  const saved = f.create().read({ dataset_id: result.raw_dataset_id });
  assert.equal(saved.rows[0].raw.open, '100.0000000000000001');
  assert.equal(saved.rows[0].raw.api_key, '[redacted]');
  assert.equal(saved.rows[0].raw.url, 'https://financialmodelingprep.com/example?symbol=FIX');
  assert.equal(JSON.stringify([...f.datasets(), result, saved]).includes('fictional-fmp-secret'), false);
  assert.equal(f.calls.length, 1);
  const viaCapability = await readTool(f, result.raw_dataset_id);
  assert.deepEqual(viaCapability, saved);
  assert.equal(viaCapability.evidence.source.providerId, 'sesame/web-sources#evidence');
  const content = await f.native.call('host.resources.read', { ref: saved.ref, part: 'content', entry: 'rows.json' });
  assert.deepEqual(JSON.parse(content.content), f.dataset(result.raw_dataset_id).rows);
  assert.deepEqual(f.native.store.list('dataset'), []);
});

test('FMP tools use the documented fixed stable endpoints', async t => {
  const f = await fixture(t, () => [{ date: '2026-10-12' }]);
  for (const [kind, statement, path] of [
    ['fundamentals', 'income', '/stable/income-statement'],
    ['fundamentals', 'balance', '/stable/balance-sheet-statement'],
    ['fundamentals', 'cashflow', '/stable/cash-flow-statement'],
    ['analyst', undefined, '/stable/grades'],
    ['insiders', undefined, '/stable/insider-trading/search'],
  ]) {
    await f.service.query({ kind, ...(statement ? { statement } : {}), symbol: 'FIX', start: '2026-10-01', end: '2026-10-13', limit: 2 });
    const call = f.calls.at(-1);
    assert.equal(call.address.pathname, path);
    assert.equal(call.address.searchParams.get('symbol'), 'FIX');
    assert.equal(call.address.searchParams.get('from'), '2026-10-01');
  }
});

test('missing access, denied sources and provider errors remain distinct from empty successful samples', async t => {
  const f = await fixture(t, () => []);
  delete f.env.FMP_API_KEY;
  const missing = await f.service.query({ kind: 'analyst', symbol: 'FIX' });
  assert.equal(missing.status, 'source_unavailable');
  assert.equal(missing.reason, 'SOURCE_CREDENTIAL_MISSING');
  assert.equal(f.calls.length, 0);
  f.env.FMP_API_KEY = 'fictional-fmp-secret';
  const empty = await f.service.query({ kind: 'analyst', symbol: 'FIX' });
  assert.equal(empty.status, 'partial');
  assert.ok(empty.dataset_id);
  const denied = await fixture(t, () => new Response('credential refused', { status: 403 }));
  assert.equal((await denied.service.query({ kind: 'analyst', symbol: 'FIX' })).reason, 'SOURCE_HTTP_403');
  const failed = await fixture(t, () => { throw new Error('https://financialmodelingprep.com/stable/news?apikey=fictional-fmp-secret'); });
  const failure = await failed.service.query({ kind: 'analyst', symbol: 'FIX' });
  assert.equal(failure.reason, 'SOURCE_REQUEST_FAILED');
  assert.equal(JSON.stringify(failure).includes('fictional-fmp-secret'), false);
  const bad = await fixture(t, () => ({ 'Error Message': 'Plan required: fictional-fmp-secret' }));
  assert.equal((await bad.service.query({ kind: 'analyst', symbol: 'FIX' })).reason, 'SOURCE_PAYLOAD_INVALID');
  assert.equal(bad.datasets().length, 0);
});

test('mutable historical queries never backfill old analyst evidence with a newly fetched current version', async t => {
  let headline = 'Original headline';
  const f = await fixture(t, () => [{ publishedDate: '2026-09-01T12:00:00Z', date: '2026-09-01', title: headline }]);
  const query = { kind: 'analyst', symbol: 'FIX' };
  const absent = await f.service.query({ ...query, as_of: '2026-10-12T17:00:00Z' });
  assert.equal(absent.reason, 'HISTORICAL_SNAPSHOT_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
  const original = await f.service.query(query);
  f.advance(3600000); headline = 'Revised headline learned later';
  await f.service.query(query);
  const past = await f.create().query({ ...query, as_of: '2026-10-13T17:30:00Z' });
  assert.equal(past.status, 'saved_evidence');
  assert.equal(past.dataset_id, original.dataset_id);
  assert.equal(past.rows[0].data.title, 'Original headline');
  assert.equal(f.calls.length, 2);
});

test('legacy news snapshots reopen by their exact IDs without credentials or a network and preserve raw evidence lineage',async t=>{
  const f = await fixture(t, () => { throw Error('Historical read contacted upstream'); });
  const retired = legacyHost(f), original = await legacySnapshot(retired);
  closeLegacy(retired);
  delete f.env.FMP_API_KEY;closeRecords(f.host);
  const direct=f.create().read({dataset_id:original.dataset_id});
  const via = await readTool(f, original.raw_dataset_id);
  assert.deepEqual(direct.ref,original.ref);assert.deepEqual(via.ref,original.raw_ref);assert.equal(via.rows[0].raw.amount,'1.0000000000000001');
  assert.deepEqual((await f.host.resources.read(direct.ref,{part:'manifest'})).dependencies,[original.raw_ref]);
  assert.equal(f.create().queryEvidence({dataset_id:original.dataset_id},{limit:1}).metadata.inputs[0].datasetId,original.raw_dataset_id);
  assert.equal(f.calls.length,0);
});

test('SEC throttling remains shared across service instances and a cancelled slot does not block later requests', async t => {
  const starts = [];
  let firstStarted;
  const firstStart = new Promise(resolve => { firstStarted = resolve; });
  const f = await fixture(t, () => {
    starts.push(Date.now()); firstStarted();
    return {facts:{}};
  });
  const first = f.service.query({ kind: 'fundamentals', cik: '42' });
  await firstStart;
  const controller = new AbortController();
  const cancelled = f.create().query({ kind: 'fundamentals', cik: '43' }, controller.signal);
  controller.abort(new Error('fixture queued SEC cancellation'));
  const last = f.create().query({ kind: 'fundamentals', cik: '44' });
  await assert.rejects(cancelled, /fixture queued SEC cancellation/);
  await Promise.all([first, last]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.some(call => call.address.pathname.includes('0000000043')), false);
  assert.ok(starts[1] - starts[0] >= 180, `SEC requests were only ${starts[1] - starts[0]} ms apart`);
  assert.equal(records(f.host).list('research_snapshots').length, 2);
});

test('moved events route to the unified hub without network access or synthetic records',async t=>{
  const f=await fixture(t);
  for(const kind of ['news','filings','macro','sentiment','cot']) {
    const result=await f.service.query({kind,symbol:'FIX'});assert.equal(result.reason,'SOURCE_MOVED');assert.deepEqual(result.rows,[]);
    assert.match(result.warnings[0],/news-stream/);
  }
  assert.equal(f.calls.length,0);assert.deepEqual(f.datasets(),[]);
});

test('SEC fundamentals use filing availability, preserve amended facts independently and require CIK historically', async t => {
  const f = await fixture(t, () => ({ facts: { 'us-gaap': { NetIncomeLoss: { units: { USD: [
    { val: 10, end: '2026-03-31', filed: '2026-05-01', accn: '0000000042-26-000001' },
    { val: 12, end: '2026-03-31', filed: '2026-09-01', accn: '0000000042-26-000002' },
  ] } } } } }));
  const result = await f.service.query({ kind: 'fundamentals', cik: '42', metric: 'us-gaap:NetIncomeLoss', as_of: '2026-06-01T00:00:00Z' });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].data.val, 10);
  assert.equal(result.rows[0].available_at, '2026-05-02T14:00:00.000Z');
  const sameDay = await f.service.query({ kind: 'fundamentals', cik: '42', metric: 'NetIncomeLoss', as_of: '2026-05-01T23:00:00Z' });
  assert.equal(sameDay.rows.length, 0);
  const currentMap = await f.service.query({ kind: 'fundamentals', symbol: 'FIX', as_of: '2026-10-01T00:00:00Z' });
  assert.equal(currentMap.rows.length, 0);
  assert.match(currentMap.warnings[0], /require cik/);
  assert.equal(f.calls.length, 2);
});

test('SEC live ticker lookup is bounded to official mapping and SEC response shape errors are explicit', async t => {
  const f = await fixture(t, address => address.pathname.endsWith('company_tickers.json') ? { '0': { ticker: 'FIX', cik_str: 42 } } : {facts:{}});
  await f.service.query({ kind: 'fundamentals', symbol: 'FIX' });
  assert.equal(f.calls[1].address.pathname, '/api/xbrl/companyfacts/CIK0000000042.json');
  const invalid = await fixture(t, () => ({}));
  assert.equal((await invalid.service.query({ kind: 'fundamentals', cik: '42' })).reason, 'SOURCE_PAYLOAD_INVALID');
});



test('network response byte limits, cancellation and timeouts fail without registering invented data', async t => {
  const tooBig = await fixture(t, () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024) } }));
  assert.equal((await tooBig.service.query({ kind: 'analyst', symbol: 'FIX' })).reason, 'SOURCE_TOO_LARGE');
  assert.equal(tooBig.datasets().length, 0);
  const streamed = await fixture(t, () => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
  assert.equal((await streamed.service.query({ kind: 'analyst', symbol: 'FIX' })).reason, 'SOURCE_TOO_LARGE');
  const f = await fixture(t, (_address, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })));
  const timeout = await f.create({ timeoutMs: 5 }).query({ kind: 'analyst', symbol: 'FIX' });
  assert.equal(timeout.reason, 'SOURCE_TIMEOUT');
  const controller = new AbortController(); controller.abort(new Error('fixture cancellation'));
  await assert.rejects(f.service.query({ kind: 'analyst', symbol: 'FIX' }, controller.signal), /fixture cancellation/);
  assert.equal(f.calls.length, 1);
});

test('cancelled source queries discard late successful and failed responses without evidence or access observations', async t => {
  for (const outcome of ['success', 'failure']) {
    let started, release;
    const requestStarted = new Promise(resolve => { started = resolve; });
    const response = new Promise((resolve, reject) => { release = () => outcome === 'success' ? resolve([{ title: 'Late response' }]) : reject(new Error('Late failed response')); });
    const f = await fixture(t, () => { started(); return response; });
    const controller = new AbortController();
    const pending = f.service.query({ kind: 'analyst', symbol: 'FIX' }, controller.signal);
    await requestStarted;
    controller.abort(new Error('fixture running source cancellation'));
    release();
    await assert.rejects(pending, /fixture running source cancellation/);
    assert.deepEqual(f.datasets(), []);
    assert.deepEqual(records(f.host).list('research_snapshots'), []);
    assert.deepEqual(records(f.host).list('research_access'), []);
  }
});

test('invalid dates, arbitrary providers, unknown datasets and query injection cannot make network requests', async t => {
  const f = await fixture(t);
  for (const args of [
    { kind: 'analyst', symbol: 'FIX', start: '2026-13-01' },
    { kind: 'analyst', symbol: 'FIX', start: '2026-02-30' },
    { kind: 'analyst', symbol: 'FIX', as_of: '2026-10-12T10:00:00' },
    { kind: 'analyst', symbol: 'FIX', as_of: '2026-02-30T10:00:00Z' },
    { kind: 'analyst', symbol: 'FIX', as_of: '2026-10-14T10:00:00Z' },
    { kind: 'analyst', symbol: 'FIX', provider: 'sec' },
    { kind: 'analyst', symbol: 'FIX&apikey=overridden' },
    { kind: 'analyst', symbol: 'FIX', series_id: 'unsupported' },
    { kind: 'fundamentals', provider: 'fmp', symbol: 'FIX', statement: 'companyfacts' },
  ]) await assert.rejects(f.service.query(args), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => f.service.read({ dataset_id: 'other-plugin' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => f.service.read({ dataset_id: 'financial-research-00000000-0000-0000-0000-000000000000' }), { code: 'NOT_FOUND' });
  assert.equal(f.calls.length, 0);
});

test('evidence paging preserves full records while bounding tool presentation', async t => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ date: '2026-10-12', title: `record-${i}`, text: 'bounded evidence '.repeat(300) }));
  const f = await fixture(t, () => rows);
  const result = await f.service.query({ kind: 'analyst', symbol: 'FIX', limit: 30 });
  assert.ok(result.next_offset > 0 && result.next_offset < 30);
  const next = f.service.read({ dataset_id: result.dataset_id, offset: result.next_offset, limit: 1 });
  assert.equal(next.rows[0].data.title, `record-${result.next_offset}`);
  assert.equal(f.dataset(result.dataset_id).rows.length, 30);
  assert.equal(f.calls.length, 1);
});

test('the evidence source validates cursor scope and returns the original producer and raw ancestry', async t => {
  const f = await fixture(t, () => [{date:'2026-10-10'},{date:'2026-10-11'}]);
  const live = await f.service.query({kind:'prices',symbol:'FIX'});
  const page = f.service.queryEvidence({dataset_id:live.dataset_id},{limit:1});
  assert.equal(page.nextCursor, '1');
  assert.equal(page.metadata.producer_plugin_id, 'sesame/web-sources');
  assert.deepEqual(page.metadata.inputs, [{datasetId:live.raw_dataset_id,query:{dataset_id:live.raw_dataset_id}}]);
  assert.equal(f.service.queryEvidence({dataset_id:live.dataset_id},{limit:1,cursor:'1'}).nextCursor, undefined);
  for (const cursor of ['-1','01','3']) assert.throws(() => f.service.queryEvidence({dataset_id:live.dataset_id},{limit:1,cursor}), {code:'INVALID_ARGUMENT'});
  const retired = legacyHost(f), old = await legacySnapshot(retired);
  closeLegacy(retired);
  assert.equal(f.service.queryEvidence({dataset_id:old.dataset_id},{limit:1}).metadata.producer_plugin_id, 'sesame/financial-research');
  assert.equal(f.calls.length, 1);
});
