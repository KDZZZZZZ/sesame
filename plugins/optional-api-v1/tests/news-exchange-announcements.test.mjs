import test from 'node:test';
import assert from 'node:assert/strict';
import {createBybitConnector} from '../packages/news-stream/src/connectors/bybit-announcements.js';
import {createOkxConnector} from '../packages/news-stream/src/connectors/okx-announcements.js';
import {ConnectorRegistry, validateInput} from '../packages/news-stream/src/connectors/registry.js';
import {openNewsStore} from '../packages/news-stream/src/storage.js';
import {CollectorController} from '../packages/news-stream/src/collector.js';

const budget = {maxPages: 1, maxBytes: 100000, maxDurationMs: 1500};
const channel = (kind, locale = 'en-US', category, id = 'daily') => ({ref: {id, revision: 1},
  spec: {selector: {kind, locale, ...(category && {category})}}});
const bybitChannel = channel('bybit.announcements');
const okxChannel = channel('okx.announcements');
const bybit = (id, at = 1000, extra = {}) => ({title: 'Announcement ' + id, url: 'https://announcements.bybit.com/en-US/article/' + id,
  type: {key: 'latest_activities'}, tags: ['Spot'], description: 'Short publisher description',
  publishTime: at, dateTimestamp: 500, startDateTimestamp: 800, endDateTimestamp: 1200, ...extra});
const okx = (id, at = '1000', extra = {}) => ({title: 'Announcement ' + id, url: 'https://www.okx.com/help/' + id,
  annType: 'announcements-new-listings', pTime: at, businessPTime: '500', ...extra});
const bybitPage = (list, total = list.length) => ({retCode: 0, result: {list, total}});
const okxPage = (details, totalPage = '1') => ({code: '0', data: [{details, totalPage}]});
function wire(...responses) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({url, options});
    assert.ok(responses.length, 'unexpected additional network request');
    const response = responses.shift();
    return response instanceof Response ? response : Response.json(response);
  };
  return {fetchImpl, requests};
}
const poll = (connector, ch, checkpoint) => connector.poll({channels: Array.isArray(ch) ? ch : [ch], checkpoint, budget});
const history = (connector, ch, cursor, window = {startAt: 500, endAt: 1000}, change = {}) =>
  connector.backfillPage({channel: ch, cursor, timeBasis: 'publishedAt', window, budget, ...change});

test('exchange discovery exposes closed, credential-free selectors with separate model permissions', () => {
  const registry = new ConnectorRegistry();
  for (const connector of [createBybitConnector(), createOkxConnector()]) {
    registry.register(connector);
    const d = registry.get(connector.describe().id).description;
    const selector = {kind: d.channelInputSchema.properties.kind.const, locale: 'en-US'};
    validateInput(d.channelInputSchema, selector);
    for (const extra of [{url: 'https://example.org/'}, {locale: 'any'}, {category: 'unknown'}])
      assert.throws(() => validateInput(d.channelInputSchema, {...selector, ...extra}), {code: 'INVALID_INPUT'});
    assert.throws(() => validateInput(d.sourceInputSchema, {connectorId: d.id, label: 'test', configurationProfileId: 'account'}));
    assert.deepEqual(d.historyCapability, {supported: true, timeBases: ['publishedAt']});
    assert.equal(d.accessRequirements.authentication, 'none');
    assert.equal(d.access.useInModel.status, 'unknown');
  }
});

test('Bybit commits attributed excerpts and keeps separately reported time fields and URL-derived revisions', async t => {
  const rig = wire(bybitPage([bybit('same')]), bybitPage([bybit('same', 1000, {description: 'Corrected description'})]));
  const connector = createBybitConnector(rig.fetchImpl);
  const store = openNewsStore(':memory:');
  t.after(() => store.close());
  const first = await poll(connector, bybitChannel);
  assert.equal(rig.requests[0].url.href, 'https://api.bybit.com/v5/announcements/index?locale=en-US&page=1&limit=20');
  assert.equal(rig.requests[0].options.headers.get('authorization'), null);
  const event = first.envelopes[0].event;
  assert.equal(event.publishedAt, 1000);
  assert.equal(event.content.status, 'excerpt');
  assert.deepEqual(event.structuredFacts.map(f => [f.name, f.rawValue]), [['dateTimestamp', '500'], ['startDateTimestamp', '800'], ['endDateTimestamp', '1200']]);
  const ingest = batch => store.ingestBatch({sourceRef: {id: 'bybit', revision: 1}, channelRefs: [bybitChannel.ref],
    collectorId: 'test', ingestMode: 'live', envelopes: batch.envelopes, checkpoint: batch.nextCheckpoint, fence: () => true});
  const inserted = await ingest(first);
  assert.equal(inserted.insertedVersionCount, 1);
  assert.equal((await ingest(first)).duplicateCount, 1);
  assert.equal((await ingest(await poll(connector, bybitChannel, first.nextCheckpoint))).insertedVersionCount, 1);
  const rows = store.db.prepare('SELECT payload FROM news_events ORDER BY seq').all().map(r => JSON.parse(r.payload));
  assert.deepEqual(rows.map(r => [r.revision, r.identityQuality, r.content.status, r.content.rawRef]), [[1, 'derived', 'excerpt', null], [2, 'derived', 'excerpt', null]]);
  assert.equal(rows[0].eventId, rows[1].eventId);
});

test('one request rotates channel selectors and routes only matching locale and category memberships', async () => {
  const zh = channel('bybit.announcements', 'zh-TW', undefined, 'zh');
  const specific = channel('bybit.announcements', 'en-US', 'latest_activities', 'activities');
  const w = wire(...Array(3).fill(bybitPage([bybit('x')])));
  const connector = createBybitConnector(w.fetchImpl);
  let cursor;
  for (let i = 0; i < 3; i++) {
    const out = await poll(connector, [bybitChannel, zh, specific], cursor);
    const locale = w.requests[i].url.searchParams.get('locale');
    assert.deepEqual(out.envelopes[0].channelRefs, locale === 'zh-TW' ? [zh.ref] : [bybitChannel.ref, specific.ref]);
    cursor = out.nextCheckpoint;
  }
  assert.equal(new Set(w.requests.map(r => r.url.href)).size, 3);
  assert.equal(w.requests.length, 3);
});

test('news-window overlap survives empty and unchanged responses, and older-page rescans do not manufacture gaps', async () => {
  const w = wire(Response.json(okxPage([okx('a')]), {headers: {etag: '"A"'}}),
    new Response(null, {status: 304}), okxPage([], '0'), okxPage([okx('b')], '5'),
    okxPage([okx('older')], '5'), okxPage([okx('b', '1000', {title: 'Corrected headline'})], '5'));
  const c = createOkxConnector(w.fetchImpl);
  let cursor;
  const observed = [];
  for (let i = 0; i < 6; i++) {
    const out = await poll(c, okxChannel, cursor);
    observed.push(out.windowGap);
    cursor = out.nextCheckpoint;
    if (i === 4) assert.equal(out.envelopes[0].event.sourceUrl, 'https://www.okx.com/help/older');
  }
  assert.deepEqual(observed, [false, false, false, true, false, false]);
  assert.deepEqual(w.requests.map(r => r.url.searchParams.get('page')), ['1', '1', '1', '1', '2', '1']);
  assert.equal(w.requests[1].options.headers.get('if-none-match'), '"A"');
  assert.equal(w.requests[4].options.headers.get('if-none-match'), null);
  assert.equal(w.requests[0].options.headers.get('accept-language'), 'en-US');
  assert.equal(w.requests[0].options.headers.get('ok-access-key'), null);
});

test('an isolated category read keeps the matching broad subscription on the same event',async()=>{
  const specific=channel('bybit.announcements','en-US','latest_activities','activities');
  const w=wire(bybitPage([bybit('both')]));
  const result=await createBybitConnector(w.fetchImpl).poll({channels:[specific],attributionChannels:[bybitChannel,specific],budget});
  assert.deepEqual(result.envelopes[0].channelRefs,[bybitChannel.ref,specific.ref]);
  assert.deepEqual(result.coverageEvidence.channelRefs,[specific.ref]);
  assert.equal(w.requests.length,1);
});

test('published-time history scans past pinned/out-of-order rows, accounts bytes and respects exact window edges', async () => {
  const leading = Array.from({length: 19}, (_, i) => bybit('older-' + i, 20 + i));
  const w = wire(bybitPage([...leading, bybit('boundary', 500)], 23),
    bybitPage([bybit('eligible', 1000), bybit('too-new', 2000), bybit('older-again', 40)], 23));
  const c = createBybitConnector(w.fetchImpl);
  const first = await history(c, bybitChannel, null);
  assert.equal(first.envelopes.length, 0);
  assert.equal(first.exhausted, false);
  assert.equal(first.coverageEvidence.itemCount, 20);
  assert.equal(first.coverageEvidence.providerTotal, 23);
  assert.ok(first.bytesRead > 0);
  const second = await history(c, bybitChannel, first.nextCursor);
  assert.deepEqual(second.envelopes.map(e => e.event.title), ['Announcement eligible']);
  assert.equal(second.coverageEvidence.terminalReason, 'exhausted');
  assert.equal(second.nextCursor, null);
  assert.equal(second.exhausted, true);
  assert.equal(w.requests[1].url.searchParams.get('page'), '2');
});

test('a provider floor or an unstable paginated index retains available results and terminates without another GET', async () => {
  for (const moved of [false, true]) {
    const head = Array.from({length: 20}, (_, i) => bybit('head-' + i, moved ? 490 + i : 700 + i));
    // The stable case has no observation as old as the requested start. In the moving case one row shifted onto page two.
    const final = [moved ? head[0] : bybit('other', 680), bybit('last', 690)];
    const w = wire(bybitPage(head, 22), bybitPage(final, 22));
    const c = createBybitConnector(w.fetchImpl);
    const first = await history(c, bybitChannel, null);
    const last = await history(c, bybitChannel, structuredClone(first.nextCursor));
    assert.equal(last.exhausted, false);
    assert.equal(last.coverageEvidence.terminalReason, 'provider_cap');
    assert.equal(last.coverageEvidence.upstreamCursor, null);
    assert.ok(last.envelopes.some(e => e.event.title === 'Announcement last'));
    await assert.rejects(history(c, bybitChannel, structuredClone(last.nextCursor)), {code: 'HISTORY_UNAVAILABLE'});
    assert.equal(w.requests.length, 2);
  }
});

test('a resumed collector commits the last available page and returns a terminal partial receipt on a provider cap', async t => {
  let now = 100000;
  const head = Array.from({length: 20}, (_, i) => bybit('head-' + i, 900 - i));
  const w = wire(bybitPage(head, 22), bybitPage([bybit('tail-1', 800), bybit('tail-2', 700)], 22));
  const registry = new ConnectorRegistry();
  registry.register(createBybitConnector(w.fetchImpl));
  const clock = () => now;
  const store = openNewsStore(':memory:', {clock});
  const controller = new CollectorController(store, {registry, clock});
  t.after(async () => { await controller.dispose(); store.close(); });
  const setup = await controller.collect({action:'setup', operation_id:'exchange-setup', source_id:'exchange', channel_id:'daily',
    source_spec:{connectorId:'bybit-announcements', label:'Announcements', configurationProfileId:null},
    channel_spec:{label:'English', selector:bybitChannel.spec.selector, state:'active'}, auto_start:false});
  assert.equal(setup.status, 'ok', JSON.stringify(setup.errors));
  const request = {action:'backfill', operation_id:'exchange-history-1', channel_refs:[bybitChannel.ref],
    window:{startAt:500, endAt:1000}, resource_budget:{maxPages:1, maxBytes:100000, maxDurationMs:2000}};
  const first = await controller.collect(request);
  assert.equal(first.status, 'partial');
  assert.equal(first.data.insertedVersionCount, 20);
  assert.ok(first.data.resumeToken);
  now += 10000;
  const resumed = {...request, operation_id:'exchange-history-2', resume_token:first.data.resumeToken};
  const final = await controller.collect(resumed);
  assert.equal(final.status, 'partial', JSON.stringify(final.errors));
  assert.equal(final.errors[0].code, 'HISTORY_UNAVAILABLE');
  assert.deepEqual([final.data.insertedVersionCount, final.data.exhausted, final.data.resumeToken], [2, false, null]);
  assert.deepEqual(await controller.collect(resumed), final);
  assert.equal(store.barrier().seq, '22');
  assert.equal(w.requests.length, 2);
});

test('a missing publication time is never replaced with the author date or falsely covered by history', async () => {
  const payload = bybitPage([bybit('undated', null, {type: {key: 'maintenance_updates'}})]);
  const c = createBybitConnector(wire(payload, payload).fetchImpl);
  const event = (await poll(c, bybitChannel)).envelopes[0].event;
  assert.equal(event.publishedAt, null);
  assert.deepEqual(event.structuredFacts.map(f => f.name), ['dateTimestamp']);
  await assert.rejects(history(c, bybitChannel, null), {code: 'HISTORY_UNAVAILABLE'});
});

test('rate limits, HTTP denial, malformed indexes, incomplete pages and repeating history do not commit empty success', async () => {
  const c = createOkxConnector(wire({code: '50011'}, new Response('', {status: 403}), okxPage([], '3'),
    okxPage([okx('bad-link', '1000', {url: 'https://else.example/a'})])).fetchImpl);
  for (const code of ['RATE_LIMITED', 'PERMISSION_DENIED', 'SOURCE_UNAVAILABLE', 'SOURCE_UNAVAILABLE'])
    await assert.rejects(poll(c, okxChannel), {code});
  const by = createBybitConnector(wire({retCode: 10006}, bybitPage([bybit('again')], 40), bybitPage([bybit('again')], 40)).fetchImpl);
  await assert.rejects(poll(by, bybitChannel), {code: 'RATE_LIMITED'});
  const first = await history(by, bybitChannel, null);
  await assert.rejects(history(by, bybitChannel, first.nextCursor), {code: 'HISTORY_UNAVAILABLE'});
});
