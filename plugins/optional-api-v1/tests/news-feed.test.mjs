import assert from 'node:assert/strict';
import test from 'node:test';
import { NewsFeed, newsConsumer, newsPurpose } from '../packages/news-stream/src/feed.js';
import { openNewsStore } from '../packages/news-stream/src/storage.js';
import { createWindows } from '../packages/news-stream/src/window.js';

function fixture(t) {
  const clock = Date.now, store = openNewsStore(':memory:', { clock });
  const source = { id: 'source', revision: 1 }, channel = { id: 'channel', revision: 1 };
  const consumer = newsConsumer({ provenance: { caller: { pluginId: 'fixture/consumer', sessionId: 'one' } } });
  const foreign = newsConsumer({ provenance: { caller: { pluginId: 'fixture/consumer', sessionId: 'two' } } });
  const catalog = { channel: () => ({ ref: channel, spec: { sourceRef: source, state: 'active' } }), source: () => ({ ref: source }),
    resolveAccess: () => true, retentionMs: () => 60_000 };
  const feed = new NewsFeed({ store, windows: createWindows(store, { authorize: catalog.resolveAccess }), catalog, clock, maxBacklog: 2, heartbeatMs: 20 });
  t.after(() => { feed.close(); store.close(); });
  const config = { channelRefs: [channel], requiredLookbackMs: 5000 };
  const binding = feed.bind(config, consumer);
  const watch = (query = {}, as = consumer, bound = binding) => feed.subscribe(bound, { lookbackMs: 5000, filter: { topics: ['included'] }, ...query }, as);
  const append = (...ids) => store.ingestBatch({ collectorId: 'fixture', sourceRef: source, channelRefs: [channel],
    ingestMode: 'live', fence: () => true, envelopes: ids.map(([id, include = true]) =>
      ({ event: { providerEventId: id, kind: 'news', title: id, topics: [include ? 'included' : 'filtered'] } })) });
  return { feed, store, catalog, binding, consumer, foreign, config, watch, append };
}

test('snapshot pulls scan once, pin the baseline across new arrivals and release each consumed range', async t => {
  const f = fixture(t), count = 427, chunkSize = 7;
  const ids = Array.from({ length: count }, (_, i) => ['baseline-' + i]);
  await f.append(...ids);
  const project = f.store.projectEvent;
  let projected = 0;
  f.store.projectEvent = (...args) => { projected++; return project(...args); };
  const rowsPinned = () => f.store.db.prepare('SELECT COUNT(*) AS n FROM temp.news_snapshot_members').get().n;
  const handle = f.watch({initialPageSize: chunkSize}), iterator = handle.events[Symbol.asyncIterator]();
  assert.equal(projected, count); assert.equal(rowsPinned(), count);
  const seen = [];
  for (let i = 0; seen.length < count; i++) {
    const frame = (await iterator.next()).value;
    assert.equal(frame.type, 'snapshot_chunk'); assert.equal(frame.chunkIndex, i);
    assert.ok(frame.items.length > 0 && frame.items.length <= chunkSize);
    seen.push(...frame.items.map(item => item.event.eventId));
    assert.equal(rowsPinned(), count - seen.length);
    if (i === 0) await f.append(['after-barrier']);
    assert.equal(frame.isLastChunk, seen.length === count);
    if (frame.isLastChunk) assert.equal(frame.manifest.materialization.materializedCount, count);
  }
  assert.equal(projected, count * 2);
  assert.deepEqual(new Set(seen), new Set(ids.flat()));
  const delta = (await iterator.next()).value;
  assert.equal(delta.type, 'event'); assert.equal(delta.payload.eventId, 'after-barrier');
  await iterator.return();
});

test('unfinished snapshot members are released on abort, caller close, or access loss between pulls', async t => {
  const f = fixture(t);
  await f.append(['one'], ['two'], ['three']);
  const rowsPinned = () => f.store.db.prepare('SELECT COUNT(*) AS n FROM temp.news_snapshot_members').get().n;
  const abort = new AbortController();
  const unread = f.feed.subscribe(f.binding, {lookbackMs:5000,initialPageSize:1}, f.consumer, abort.signal);
  assert.equal(rowsPinned(), 3); abort.abort(); assert.equal(rowsPinned(), 0); await unread.close();
  const abandoned = f.watch({initialPageSize:1}), partial = abandoned.events[Symbol.asyncIterator]();
  await partial.next(); assert.equal(rowsPinned(), 2);
  await partial.return(); assert.equal(rowsPinned(), 0);
  const restricted = f.watch({initialPageSize:1}), frames = restricted.events[Symbol.asyncIterator]();
  await frames.next(); assert.equal(rowsPinned(), 2);
  f.catalog.resolveAccess = () => { throw Object.assign(new Error('Fixture access revoked'), {code:'PERMISSION_DENIED'}); };
  await assert.rejects(frames.next(), {code:'PERMISSION_DENIED'});
  assert.equal(rowsPinned(), 0);
});

test('an overrun is explicit and the last acknowledged token replays a large durable backlog in bounded batches', async t => {
  const f = fixture(t);
  const stream = f.watch(), frames = stream.events[Symbol.asyncIterator]();
  const initial = (await frames.next()).value;
  await f.append(['a'], ['hidden', false], ['b'], ['c'], ['d'], ['e']);
  await assert.rejects(frames.next(), { code: 'SUBSCRIPTION_OVERFLOW' });
  const resumed = f.watch({ resumeToken: initial.recovery.resumeToken });
  const replay = resumed.events[Symbol.asyncIterator]();
  const result = [];
  for (let i = 0; i < 5; i++) {
    const event = (await replay.next()).value;
    result.push([event.payload.eventId, event.seq, event.payload.logPosition.seq]);
  }
  assert.deepEqual(result, [['a', '1', '1'], ['b', '2', '3'], ['c', '3', '4'], ['d', '4', '5'], ['e', '5', '6']]);
  const heartbeat = (await replay.next()).value;
  assert.equal(heartbeat.type, 'heartbeat'); assert.equal(heartbeat.lastPosition.seq, '5');
  await resumed.close(); assert.equal((await replay.next()).done, true);
  assert.deepEqual(f.feed.bindingUsage(f.config.channelRefs), { count: 1, maxLookbackMs: 5000 });
  f.feed.unbind(f.binding, f.consumer);
  assert.deepEqual(f.feed.bindingUsage(f.config.channelRefs), { count: 0, maxLookbackMs: 0 });
});

test('news tokens reject changed callers, filters and forged signatures; pruned journal positions rebuild a snapshot', async t => {
  const f = fixture(t);
  await f.append(['initial']);
  const live = f.watch(), it = live.events[Symbol.asyncIterator]();
  const first = (await it.next()).value, token = first.recovery.resumeToken;
  await live.close();
  const foreignBinding = f.feed.bind(f.config, f.foreign);
  assert.throws(() => f.watch({ resumeToken: token }, f.foreign, foreignBinding), { code: 'CURSOR_MISMATCH' });
  assert.throws(() => f.watch({}, f.foreign), { code: 'PERMISSION_DENIED' });
  assert.throws(() => f.feed.unbind(f.binding, f.foreign), { code: 'PERMISSION_DENIED' });
  assert.throws(() => f.watch({ resumeToken: token, filter: { topics: ['other'] } }), { code: 'CURSOR_MISMATCH' });
  assert.throws(() => f.watch({ resumeToken: token + '.' }), { code: 'CURSOR_MISMATCH' });
  assert.throws(() => f.feed.bind({ ...f.config, requiredLookbackMs: 60_001 }, f.consumer), { code: 'RETENTION_CONFLICT' });
  const wider = f.watch({ lookbackMs: 60_001 });
  assert.equal((await wider.events[Symbol.asyncIterator]().next()).value.items.length, 1);
  await wider.close();
  assert.throws(() => newsConsumer({ context: { pluginId: 'host' } }), { code: 'PERMISSION_DENIED' });
  await f.append(['second']);
  f.store.prune({ channelRefs: f.config.channelRefs, journalBefore: Date.now() + 1 });
  const rebuilt = f.watch({ resumeToken: token }), replay = rebuilt.events[Symbol.asyncIterator]();
  const baseline = (await replay.next()).value;
  assert.equal(baseline.type, 'snapshot_chunk'); assert.equal(baseline.isLastChunk, true);
  assert.deepEqual(baseline.items.map(v => v.event.eventId).sort(), ['initial','second']);
  assert.notEqual(baseline.position.epoch, first.position.epoch);
  await rebuilt.close();
});
test('on-demand research identities retain model-use rights checks on direct and nested news reads', () => {
  for (const pluginId of ['sesame/web-sources', 'sesame/financial-research']) {
    assert.equal(newsPurpose({ provenance: { caller: { pluginId } } }), 'useInModel');
    assert.equal(newsPurpose({ provenance: { caller: { pluginId: 'host' }, chain: [{ pluginId }] } }), 'useInModel');
  }
});
