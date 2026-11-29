import { legacySnapshot } from './financial-research-legacy-fixture.mjs';
import { closeRecords as closeLegacy } from '../packages/financial-research/records.js';
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createService as legacyService } from '../packages/financial-research/service.js';
import { createEvidenceStore as createService } from '../packages/web-sources/evidence-store.js';
import { createCapabilities } from '../packages/web-sources/index.js';
import { closeRecords, records } from '../packages/web-sources/records.js';
import { nativeHost, hostRoot } from './host-v2-fixture.mjs';

const test = (name, fn) => nodeTest(name, { skip: !hostRoot }, fn);
const legacyHost = f => f.native.attach('financial-research', () => []);

test('one adapter file and one profile add a structured provider with its own selectors and restricted origin', async t => {
  const native = await nativeHost(t);
  const root = await mkdtemp(join(tmpdir(), 'sesame-test-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../packages/web-sources/', import.meta.url), root, { recursive: true });
  await appendFile(join(root, 'source-options.yaml'), [
    '\n  sample-api:', '    type: structured', '    fee: none', '    kinds: [observation]',
    '    description: Generated local fixture.', '    fields: {}', '    hosts: [fixture.example]', '',
  ].join('\n'));
  await writeFile(join(root, 'channels', 'sample-api.js'), [
    "import { candidate, check } from './common.js';",
    "export function validate(args) { check(args.parameters?.series === 'X', 'Unsupported series'); }",
    'export async function query(args, ctx) {',
    "  const {parameters} = args, response = await ctx.get(new URL('https://' + (parameters.origin ?? 'fixture.example') + '/series/X'), {format:'text',maxBytes:128});",
    "  const [date, value, label] = response.data.trim().split(',');",
    '  return {candidates: [candidate({date, value:Number(value), label}, response, {observed:date})], limited:false, warnings:[]};',
    '}',
  ].join('\n'));
  const { createCapabilities: extended } = await import(pathToFileURL(join(root, 'index.js')));
  const { closeRecords: close } = await import(pathToFileURL(join(root, 'records.js')));
  const host = native.attach('web-sources', extended);
  native.onDispose(() => close(host));
  let requests = 0;
  let respond = () => new Response(Buffer.from('2026-10-10,12,crème', 'latin1'), { headers: { 'content-type': 'text/csv; charset=windows-1252' } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests++;
    assert.equal(url.hostname, 'fixture.example');
    assert.equal(options.redirect, 'error');
    return respond(options);
  });
  const status = await native.call('sesame/web-sources#sources_channels', {});
  assert.equal(status.channels.find(channel => channel.id === 'sample-api').configured, true);
  const runQuery = async input => {
    const started = await host.capabilities.invoke('sesame/web-sources#sources_query', input);
    assert.equal(started.type, 'run');
    return (await host.runs.wait(started.run, { timeoutMs: 10000 })).run;
  };
  const query = { action: 'query', provider: 'sample-api', kind: 'observation', parameters: { series: 'X' } };
  const live = await runQuery(query);
  assert.equal(live.status, 'completed', JSON.stringify(live.error));
  assert.equal(live.output.rows[0].data.value, 12);
  assert.equal(live.output.rows[0].data.label, 'crème');
  assert.deepEqual((await host.resources.read(live.output.ref, { part: 'manifest' })).dependencies, [live.output.raw_ref]);
  const saved = await runQuery({ action: 'read', dataset_id: live.output.dataset_id });
  assert.deepEqual(saved.output.ref, live.output.ref);
  const invalid = await runQuery({ ...query, parameters: {} });
  assert.equal(invalid.error.code, 'INVALID_ARGUMENT', JSON.stringify(invalid.error));
  const denied = await runQuery({ ...query, parameters: { series: 'X', origin: 'other.example' } });
  assert.equal(denied.output.reason, 'SOURCE_ADDRESS_REJECTED');
  assert.equal(requests, 1);
  respond = () => new Response('x'.repeat(129));
  assert.equal((await runQuery(query)).output.reason, 'SOURCE_TOO_LARGE');
  respond = () => new Response(Uint8Array.of(0xff), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  assert.equal((await runQuery(query)).output.reason, 'SOURCE_PAYLOAD_INVALID');
  const { queryStructured } = await import(pathToFileURL(join(root, 'transport.js')));
  respond = ({signal}) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
  const timeout = await queryStructured(query, { now: Date.now, fetch: globalThis.fetch, timeoutMs: 5 });
  assert.equal(timeout.reason, 'SOURCE_TIMEOUT');
  assert.equal(requests, 4);
});
async function fixture(t, responder) {
  const native = await nativeHost(t), host = native.attach('web-sources', createCapabilities);
  native.onDispose(() => closeRecords(host));
  const calls = [], env = { FMP_API_KEY: 'fixture-research-period-secret' };
  let time = Date.parse('2026-10-18T10:00:00Z');
  const fetch = async address => {
    const url = new URL(address); calls.push(url);
    const value = responder ? responder(url) : [{ symbol: 'AAPL', date: '2026-06-27', period: url.searchParams.get('period') === 'quarter' ? 'Q3' : 'FY', fiscalYear: '2026' }];
    return value instanceof Response ? value : new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  };
  const service = () => createService(host, { env, fetch, now: () => time });
  return { native, host, calls, env, service, advance: ms => time += ms, time: () => time };
}

test('registered FMP statements expose annual and quarterly source periods', async t => {
  const f = await fixture(t);
  for (const statement of ['income', 'balance', 'cashflow']) {
    const r = await f.service().query({ kind: 'fundamentals', provider: 'fmp', symbol: 'AAPL', statement, period: 'quarter', limit: 3 });
    assert.equal(f.calls.at(-1).searchParams.get('period'), 'quarter');
    assert.equal(r.rows[0].data.period, 'Q3');
    assert.equal(records(f.host).get('datasets', r.dataset_id).provenance.query.period, 'quarter');
  }
  await f.service().query({ kind: 'fundamentals', provider: 'fmp', symbol: 'AAPL', statement: 'income' });
  assert.equal(f.calls.at(-1).searchParams.get('period'), 'annual');
});

test('historical statement reuse never substitutes quarterly and annual evidence', async t => {
  const f = await fixture(t), base = { kind: 'fundamentals', provider: 'fmp', symbol: 'AAPL', statement: 'cashflow' };
  const annual = await f.service().query(base); f.advance(1000);
  const quarter = await f.service().query({ ...base, period: 'quarter' }); f.advance(1000);
  const as_of = new Date(f.time()).toISOString();
  const annualPast = await f.service().query({ ...base, as_of });
  const quarterPast = await f.service().query({ ...base, period: 'quarter', as_of });
  assert.equal(annualPast.dataset_id, annual.dataset_id);
  assert.equal(annualPast.rows[0].data.period, 'FY');
  assert.equal(quarterPast.dataset_id, quarter.dataset_id);
  assert.equal(quarterPast.rows[0].data.period, 'Q3');
  assert.equal(f.calls.length, 2);
});

test('an archived FMP dataset is reusable at its original cutoff from an uncheckpointed legacy WAL without creating files there', async t => {
  const f = await fixture(t), retired = legacyHost(f);
  const base = { kind: 'analyst', symbol: 'FIX' };
  const old = legacyService(retired, { env: { FMP_API_KEY: 'fixture-old' }, now: f.time,
    fetch: async () => new Response(JSON.stringify([{ date: '2026-10-17', title: 'Archived grade' }])) });
  f.native.onDispose(() => closeLegacy(retired));
  const original = await old.query(base);
  const temp = await mkdtemp(join(tmpdir(), 'sesame-wal-migration-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const legacyRoot = join(temp, 'financial-research');
  await mkdir(legacyRoot);
  for (const name of ['execution.sqlite', 'execution.sqlite-wal']) {
    await cp(join(retired.context.storageRoot, name), join(legacyRoot, name));
  }
  const migrated = createService({ ...f.host, context: { ...f.host.context, storageRoot: join(temp, 'web-sources') } },
    { env: {}, now: f.time, fetch: () => { assert.fail('Historical query contacted a provider'); } });
  const before = await readdir(legacyRoot);
  const reused = await migrated.query({ ...base, as_of: new Date(f.time()).toISOString() });
  assert.equal(reused.dataset_id, original.dataset_id);
  assert.deepEqual(reused.raw_ref, original.raw_ref);
  assert.equal(reused.rows[0].data.title, 'Archived grade');
  assert.deepEqual(await readdir(legacyRoot), before);
  assert.deepEqual(await readdir(temp), ['financial-research']);
});

test('statement period rejects unsupported combinations before contacting a source', async t => {
  const f = await fixture(t);
  for (const input of [
    { kind: 'fundamentals', provider: 'fmp', symbol: 'AAPL', period: 'monthly' },
    { kind: 'prices', symbol: 'AAPL', period: 'quarter' },
    { kind: 'fundamentals', provider: 'sec', cik: '320193', period: 'quarter' },
  ]) await assert.rejects(f.service().query(input), { code: 'INVALID_ARGUMENT' });
  assert.equal(f.calls.length, 0);
});

test('status separates credential presence from timed endpoint-and-query access evidence', async t => {
  const f = await fixture(t, url => url.pathname.includes('insider-trading')
    ? new Response('subscription restriction', { status: 402 })
    : [{ symbol: 'AAPL', date: '2026-10-16', adjClose: 343.46 }]);
  const prices = { kind: 'prices', symbol: 'AAPL', start: '2026-10-01', end: '2026-10-16', limit: 3 };
  await f.service().query(prices); f.advance(1000);
  await f.service().query({ kind: 'insiders', symbol: 'AAPL', limit: 5 });
  const source = f.service().status().channels.find(item => item.provider === 'fmp');
  assert.equal(source.configured, true);
  const denied = source.last_checks.find(row => row.query.kind === 'insiders');
  const allowed = source.last_checks.find(row => row.query.kind === 'prices');
  assert.equal(denied.status, 'source_unavailable');
  assert.equal(denied.reason, 'SOURCE_HTTP_402');
  assert.equal(denied.query.symbol, 'AAPL');
  assert.equal(denied.query.limit, 5);
  assert.equal(denied.checked_at, '2026-10-18T10:00:01.000Z');
  assert.equal(allowed.status, 'partial');
  assert.equal(allowed.row_count, 1);
  assert.equal(allowed.query.start, prices.start);
  assert.equal(allowed.query.end, prices.end);
  assert.equal(JSON.stringify(source).includes(f.env.FMP_API_KEY), false);
  f.advance(1000);
  await f.service().query({ ...prices, as_of: new Date(f.time()).toISOString() });
  assert.deepEqual(f.service().status().channels.find(item => item.provider === 'fmp').last_checks, source.last_checks);
  assert.equal(f.calls.length, 2);
});


test('historical FRED evidence keeps the original metadata and file reference while new FRED/CFTC observations use news-stream',async t=>{
  const f=await fixture(t,()=>{throw Error('Legacy data sent a network request.');});
  const retired = legacyHost(f), snap = await legacySnapshot(retired, 'macro');
  closeLegacy(retired);
  const saved=f.service().read({dataset_id:snap.dataset_id});
  assert.deepEqual(saved.ref,snap.ref);assert.deepEqual(saved.series,snap.provenance.series);
  for(const query of [{kind:'macro',series_id:'DGS10'},{kind:'cot',market_code:'088691'}]){
    assert.equal((await f.service().query(query)).reason,'SOURCE_MOVED');
  }
  assert.deepEqual(f.service().status().channels.map(s=>s.provider),['duckduckgo_lite','http','sec','fmp']);
  assert.equal(f.calls.length,0);
});
