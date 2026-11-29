import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '@sesame/plugin-sdk/protocol';
import { onlineDriver } from '../online-driver.js';
import { sideInput } from '../online-inputs.js';

test('registered feed refreshes confirmed coverage even when no new disclosure was published', async () => {
  const now = Date.now(), rows = JSON.stringify([{ id: 'news-1', availableAt: new Date(now - 60000).toISOString() }]);
  const ref = { id: 'test-rows', revision: '1', kind: 'data', schemaVersion: '1.0.0', digest: digest(rows) };
  const feed = { source: { providerId: 'fixture/disclosures#query', revision: '1' }, operation: 'query', input: {}, poll_ms: 1000 };
  const source = { producer: 'sesame/data-access', providerId: feed.source.providerId, revision: '1', operation: 'query' };
  let coverageEnd = now, queries = 0;
  const coverage = at => ({ complete: true, from: now - 86400000, to: at });
  const host = { capabilities: { async invoke(id, args) {
    assert.equal(id, 'sesame/data-access#data_snapshot');
    assert.deepEqual(args.source, feed.source); queries++;
    return { type: 'result', value: { ref } };
  } }, resources: { async read(_ref, { part }) {
    if (part === 'metadata') return { ref, producer: { id: source.producer }, createdAt: now - 40000 };
    if (part === 'manifest') return { kind: 'data', blobs: [{ path: 'rows.json', size: rows.length, digest: digest(rows) }],
      content: { format: 'json-rows', path: 'rows.json', rowCount: 1, coverage: coverage(coverageEnd),
        provenance: { kind: 'derived', origin: 'observed', source: feed.source, operation: 'query' } } };
    return { total: Buffer.byteLength(rows), content: Buffer.from(rows).toString('base64') };
  } } };
  const previous = { ref, source, kind: 'semantic_events', contentDigest: digest(rows), coverageDigest: digest(coverage(now - 1000)) };
  const plan = { id: 'example', createdAt: now - 20000, pendingModelRequests: [],
    spec: { startAt: now - 10000, mode: 'check', seed: { bars: { end: now - 100 } }, timeframe: '5m', pollMs: 60000,
      sides: { news: previous }, feeds: { news: feed } }, cursor: { lastQuotePoll: now } };
  const driver = onlineDriver(host), all = [];
  const accept = batch => { all.push(...batch.events); plan.cursor = batch.cursor; };
  await driver.poll(plan, now, new AbortController().signal, accept);
  assert.equal(all.length, 1); assert.equal(all[0].kind, 'data_update'); assert.equal(all[0].payload.coverageOnly, true);
  assert.equal(all[0].payload.observation.side.coverageDigest, digest(coverage(coverageEnd)));
  await driver.poll(plan, now + 1500, new AbortController().signal, accept);
  assert.equal(queries, 2); assert.equal(all.length, 1);
  coverageEnd = now + 2500;
  await driver.poll(plan, now + 3000, new AbortController().signal, accept);
  assert.equal(all.length, 2);
});

test('a lost commit acknowledgement resends the frozen release before any newer cursor', async () => {
  const now = Date.now(), releaseAt = now - 100;
  const plan = { id: 'observations', createdAt: now - 2000, pendingModelRequests: [],
    spec: { startAt: now - 2000, timeframe: '5m', pollMs: 60000, seed: { bars: { end: now } }, feeds: {},
      sides: { news: { kind: 'semantic_events', releaseTimes: [releaseAt], contentDigest: digest('v1') } } },
    cursor: { lastQuotePoll: now } };
  const driver = onlineDriver({}), commits = [];
  await driver.poll(plan, now, new AbortController().signal, batch => {
    commits.push(structuredClone(batch));
    if (commits.length === 1) throw new Error('Unknown local commit outcome');
    plan.cursor = batch.cursor;
  });
  assert.equal(commits[0].events.length, 1);
  assert.deepEqual(commits[0], commits[1]);
  assert.equal(plan.cursor.releaseThrough, now);
  await driver.poll(plan, now + 1, new AbortController().signal, batch => assert.equal(batch.events.length, 0));

  plan.cursor = { lastQuotePoll: now };
  await assert.rejects(driver.poll(plan, now, new AbortController().signal, () => { throw new Error('Ledger unavailable'); }), /Ledger unavailable/);
  assert.equal(plan.cursor.releaseThrough, undefined);
});

test('an older plan recovers the complete feed binding from its frozen first input', async () => {
  const base = { id: 'initial', revision: '1', kind: 'data', schemaVersion: '1.0.0', digest: digest('initial') };
  const replacement = { ...base, id: 'next', digest: digest('new capture') };
  const older = { producer: 'fixture/news', providerId: 'feed#news' };
  let revision = 'first', operation = 'query';
  const host = { resources: { async read(ref, { part }) {
    if (part === 'metadata') return { ref, producer: { id: older.producer }, createdAt: 100 };
    if (part === 'manifest') return { kind: 'data', blobs: [{ path: 'rows.json', size: 2, digest: digest('[]') }],
      content: { format: 'json-rows', path: 'rows.json', rowCount: 0, provenance: { kind: 'observed',
        source: { providerId: older.providerId, revision: ref.id === base.id ? 'first' : revision }, operation: ref.id === base.id ? 'query' : operation } } };
    return { total: 2, content: Buffer.from('[]').toString('base64') };
  } } };
  assert.deepEqual((await sideInput(host, replacement, 'check', older, base)).source, { ...older, revision, operation });
  revision = 'second';
  await assert.rejects(sideInput(host, replacement, 'check', older, base), { code: 'SOURCE_DATA_INVALID' });
  revision = 'first'; operation = 'alternative';
  await assert.rejects(sideInput(host, replacement, 'check', older, base), { code: 'SOURCE_DATA_INVALID' });
  await assert.rejects(sideInput(host, replacement, 'check', older), { code: 'SOURCE_DATA_INVALID' });
});
