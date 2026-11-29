import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectorRegistry, validateInput } from '../packages/news-stream/src/connectors/registry.js';
import { createEastmoneyConnector } from '../packages/news-stream/src/connectors/eastmoney-public.js';
import { createJin10Connector } from '../packages/news-stream/src/connectors/jin10-public.js';
import { createWscnConnector } from '../packages/news-stream/src/connectors/wscn-public.js';
import { prepareEnvelope } from '../packages/news-stream/src/normalize.js';
import { openNewsStore } from '../packages/news-stream/src/storage.js';

const sourceRef = {id: 'news-wire', revision: 1};
const channelRef = {id: 'alerts', revision: 2};
const jin = 'jin10.public_flash', wscn = 'wscn.live', em = 'eastmoney.flash';
const localGrant = {jin10_grant_reference:'fixture grant stored only in Sesame'};
const options = (kind, extra = {}) => ({
  channels: [{ref: channelRef, spec: {selector: {kind}}}],
  ...(kind === jin ? {configuration:localGrant} : {}),
  budget: {maxBytes: 1000000, maxDurationMs: 5000}, ...extra,
});
const jinRow = (id, data = {content: '【快讯】甲和乙'}, extra = {}) => ({id, type: 0, time: '2026-11-27 12:24:51', data, ...extra});
const newest = rows => 'var newest = ' + JSON.stringify(rows) + ';';
const lives = (items, next_cursor = null) => JSON.stringify({code: 20000, data: {items, next_cursor}});
const liveRow = (id, display_time, extra = {}) => ({id, display_time, content: '<p>正文</p>', ...extra});
const east = (items, sortEnd, total = 5000) => JSON.stringify({code: '1', data: {fastNewsList: items, sortEnd, total}});
const eastRow = (code, showTime) => ({code, showTime, title: '资讯', summary: '摘要'});

function requests(...responses) {
  const calls = [];
  return {
    calls, fetchImpl(url, init) {
      calls.push({url: new URL(url), init});
      assert.ok(responses.length, 'Unexpected extra GET');
      const item = responses.shift();
      return item instanceof Response ? item : new Response(item);
    },
  };
}

test('each public flash feed has one closed selector, one GET for all equivalent channels, and independent model rights', async () => {
  for (const [factory, kind, body] of [
    [createJin10Connector, jin, newest([jinRow('1')])],
    [createWscnConnector, wscn, lives([liveRow(1, 400)])],
    [createEastmoneyConnector, em, east([eastRow('1', '2026-11-27 12:24:51')], '100')],
  ]) {
    const transport = requests(body);
    const connector = factory(transport);
    const registry = new ConnectorRegistry();
    registry.register(connector);
    const d = connector.describe(), config = options(kind);
    validateInput(d.sourceInputSchema, {connectorId: d.id, label: 'Local feed', configurationProfileId: null}, 'source');
    validateInput(d.channelInputSchema, {kind}, 'selector');
    assert.throws(() => validateInput(d.channelInputSchema, {kind, url: 'https://other.invalid/'}, 'selector'), {code: 'INVALID_INPUT'});
    assert.equal(d.accessRequirements.authentication, 'none');
    assert.equal(d.accessRequirements.accessSurface, 'public_web');
    assert.equal(d.access.useInModel.status, 'unknown');
    assert.equal(d.historyCapability.supported, kind !== jin);
    const second = {id: 'another', revision: 3};
    config.channels.push({ref: second, spec: {selector: {kind}}});
    const page = await connector.poll(config);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].init.redirect, 'error');
    assert.equal(transport.calls[0].init.headers.has('authorization'), false);
    assert.deepEqual(page.envelopes[0].channelRefs, [channelRef, second]);
    assert.equal(page.envelopes[0].rights.useInModel, false);
    await assert.rejects(connector.poll(options('unsupported',{configuration:config.configuration})), {code: 'INVALID_INPUT'});
  }
});

test('Jin10 enforces a local written grant for both legacy and explicit profiles and keeps its reference out of transport and event data',async () => {
  const transport=requests(newest([jinRow('grant-fixture')]));
  const connector=createJin10Connector(transport);
  const d=connector.describe();
  assert.equal(d.defaultConfigurationProfileId,'jin10_web_grant');
  assert.equal(d.allowAnonymous,true);
  assert.deepEqual(d.configurationProfiles,[{id:'jin10_web_grant',fieldIds:['jin10_grant_reference'],
    environment:{jin10_grant_reference:'SESAME_NEWS_JIN10_GRANT_REFERENCE'}}]);
  for (const configurationProfileId of [null,'jin10_web_grant'])
    validateInput(d.sourceInputSchema,{connectorId:'jin10-public',label:'jin10',configurationProfileId},'source');
  assert.throws(()=>validateInput(d.sourceInputSchema,{connectorId:'jin10-public',label:'jin10',configurationProfileId:'another'},'source'),{code:'INVALID_INPUT'});
  assert.deepEqual([d.accessRequirements.registration,d.accessRequirements.authentication,d.accessRequirements.vendorFee],['conditional','none','unknown']);
  assert.deepEqual(Object.values(d.access).map(x=>x.status),['unknown','unknown','unknown','unknown']);
  assert.ok(d.evidence.referenceUrls.includes('https://flash.jin10.com/agreement'));
  for (const invalid of [undefined, {}, {jin10_grant_reference:true}, {jin10_grant_reference:'  '}, {jin10_grant_reference:'bad\r\nvalue'}]) {
    await assert.rejects(connector.checkAccess({configuration:invalid}),{code:'MISSING_CONFIGURATION'});
    await assert.rejects(connector.poll(options(jin,{configuration:invalid})),{code:'MISSING_CONFIGURATION'});
  }
  const {access}=await connector.checkAccess({configuration:localGrant});
  assert.deepEqual([access.collect.status,access.readStored.status,access.freeze.status,access.useInModel.status],
    ['allowed','allowed','allowed','unknown']);
  assert.equal(transport.calls.length,0);
  const page=await connector.poll(options(jin));
  const [call]=transport.calls;
  assert.equal(call.url.href,'https://www.jin10.com/flash_newest.js');
  assert.equal(call.init.body,undefined);
  assert.equal(JSON.stringify([...call.init.headers, access, page]).includes(localGrant.jin10_grant_reference),false);
  assert.equal(page.envelopes[0].rights.useInModel,false);
  await assert.rejects(connector.poll(options(jin,{configuration:{},checkpoint:page.nextCheckpoint})),{code:'MISSING_CONFIGURATION'});
  assert.equal(transport.calls.length,1);
});

test('Jin10 parses only its data assignment, retaining exact public row bytes, China local time and content availability', async () => {
  const raw = '{ "id":"900719925474099333", "time":"2026-11-27 12:24:51", "type":0, "data":{"content":"【宏观】议息\\u0020声明 [}] \\"甲\\""} }';
  const card = jinRow('card', {title: '文章', content: '导语'}, {type: 2});
  const locked = jinRow('locked', {lock: true, vip_title: '公开标题', content: 'private body', other: 'private metadata'});
  const release = jinRow('release', {name: '居民价格', actual: '2.30', previous: '2.1', consensus: '-', unit: '%'}, {type: 1});
  const media = jinRow('image', {pic: 'https://fixture.invalid/pic.jpg'}, {time: '2026-02-31 12:00:00'});
  const rows = [raw, ...[card, locked, release, media].map(r => JSON.stringify(r))];
  const body = '\uFEFFvar newest = [ ' + rows.join(',\n') + ' ];\n';
  const connector = createJin10Connector(requests(body));
  const page = await connector.poll(options(jin));
  const [flash, article, hidden, fact, noText] = page.envelopes;
  assert.equal(flash.rawBytes.toString(), raw);
  assert.equal(flash.event.providerEventId, '900719925474099333');
  assert.equal(flash.event.text, '【宏观】议息 声明 [}] "甲"');
  assert.equal(flash.event.title, '宏观');
  assert.equal(flash.event.publishedAt, Date.parse('2026-11-27T04:24:51Z'));
  assert.equal(flash.event.sourceTime.raw, '2026-11-27 12:24:51');
  assert.equal(flash.event.sourceTime.timezone, 'Asia/Shanghai');
  assert.equal(article.event.content.status, 'excerpt');
  assert.equal(hidden.rawBytes, null);
  assert.equal(JSON.stringify(hidden).includes('private'), false);
  assert.equal(hidden.event.title, '公开标题');
  assert.equal(hidden.event.content.availabilityReason, 'subscription_required');
  assert.equal(fact.event.content.status, 'structured');
  assert.equal(fact.event.structuredFacts.find(f => f.role === 'actual').rawValue, '2.30');
  assert.equal(noText.event.content.status, 'unavailable');
  assert.equal(noText.event.publishedAt, null);
  assert.equal(page.coverageEvidence.terminalReason, 'rolling_limit');
  for (const env of page.envelopes) assert.equal(prepareEnvelope(env, {sourceRef, channelRefs: [channelRef]}, 400).identityQuality, 'strong');
  for (const invalid of ['var other = [];', 'var newest = []; var again = [];', 'var newest = call();', 'var newest = [{"id":"x","data":{}}];']) {
    await assert.rejects(createJin10Connector(requests(invalid)).poll(options(jin)), {code: 'CONTRACT_CHANGED'});
  }
  const interstitial = new Response('<html>Service unavailable</html>', {headers: {'content-type': 'text/html; charset=UTF-8'}});
  await assert.rejects(createJin10Connector(requests(interstitial)).poll(options(jin)), {code: 'SOURCE_UNAVAILABLE'});
  await assert.rejects(createJin10Connector(requests(new Response(null, {status: 304}))).poll(options(jin)), {code: 'SOURCE_UNAVAILABLE'});
});

test('rolling overlap survives unchanged and empty responses and records a gap only for disjoint nonempty windows', async () => {
  const transport = requests(
    new Response(newest([jinRow('old')]), {headers: {etag: '"v1"'}}),
    new Response(null, {status: 304}), newest([]), newest([jinRow('old'), jinRow('new')]), newest([jinRow('later')]),
  );
  const connector = createJin10Connector(transport);
  let checkpoint = null;
  for (const [index, expected] of [false, false, false, false, true].entries()) {
    const result = await connector.poll(options(jin, {checkpoint}));
    assert.equal(result.windowGap, expected);
    checkpoint = result.nextCheckpoint;
    if (index === 2) assert.deepEqual(checkpoint.ids, ['old']);
  }
  assert.equal(transport.calls[1].init.headers.get('if-none-match'), '"v1"');
  assert.equal(transport.calls[4].url.href, 'https://www.jin10.com/flash_newest.js');
});

test('WSCN preserves content and content_more, ignores engagement-only changes, and commits edited public content under the same ID', async t => {
  const first = liveRow(73, 400, {content: '<p>A &amp; B</p>', content_more: '<p>后文</p>', comment_count: 0});
  const locked = liveRow(74, 405, {is_priced: true, title: '邀请', content_more: 'private'});
  const transport = requests(lives([locked, first]), lives([{...first, comment_count: 48}]), lives([{...first, content_more: '<p>修订</p>'}]));
  const connector = createWscnConnector(transport);
  const store = openNewsStore(':memory:');
  t.after(() => store.close());
  let checkpoint = null;
  for (const [index, count] of [2, 0, 1].entries()) {
    const page = await connector.poll(options(wscn, {checkpoint}));
    if (index === 0) {
      assert.equal(page.envelopes[0].event.content.status, 'headline_only');
      assert.equal(page.envelopes[0].rawBytes, null);
      assert.equal(page.envelopes[1].event.text, 'A & B\n\n后文');
      assert.equal(page.envelopes[1].event.sourceTime.raw, '400');
      assert.equal(page.envelopes[1].event.publishedAt, 400000);
    }
    const result = await store.ingestBatch({collectorId: 'test', ingestMode: 'live', sourceRef,
      channelRefs: [channelRef], envelopes: page.envelopes, checkpoint: page.nextCheckpoint, ownerEpoch: 1, fence: () => true});
    assert.equal(result.insertedVersionCount, count);
    checkpoint = store.checkpoint('test');
  }
  const events = store.scanJournal({...store.barrier(), seq: '0'});
  assert.deepEqual(events.filter(e => e.eventId === '73').map(e => e.revision), [1, 2]);
  assert.equal(events.at(-1).changeKind, 'updated');
});

test('WSCN history uses the returned cursor and (start, end] time range without treating a provider boundary as success', async () => {
  const transport = requests(lives([liveRow(3, 300), liveRow(2, 200)], 200), lives([liveRow(1, 100)], null));
  const connector = createWscnConnector(transport);
  const input = options(wscn, {timeBasis: 'publishedAt', window: {startAt: 100000, endAt: 210000}});
  const page = await connector.backfillPage(input);
  assert.deepEqual(page.envelopes.map(e => e.event.providerEventId), ['2']);
  assert.equal(page.exhausted, false);
  assert.equal(page.coverageEvidence.itemCount, 2);
  const last = await connector.backfillPage({...input, cursor: page.nextCursor});
  assert.equal(transport.calls[1].url.searchParams.get('cursor'), '200');
  assert.deepEqual(last.envelopes, []);
  assert.equal(last.exhausted, true);
  assert.equal(last.coverageEvidence.terminalReason, 'exhausted');

  const capped = createWscnConnector(requests(lives([liveRow(2, 200)], null)));
  const partial = await capped.backfillPage(input);
  assert.equal(partial.envelopes.length, 1);
  assert.equal(partial.exhausted, false);
  assert.equal(partial.coverageEvidence.terminalReason, 'provider_cap');
  await assert.rejects(capped.backfillPage({...input, cursor: partial.nextCursor}), {code: 'HISTORY_UNAVAILABLE'});
  await assert.rejects(createWscnConnector(requests(lives([liveRow(2, 200), liveRow(3, 300)]))).backfillPage(input), {code: 'HISTORY_UNAVAILABLE'});
});

test('Eastmoney verifies the business result, requests fresh traces, preserves 64-bit sort keys and does not turn summaries into full articles', async () => {
  const a = eastRow('202611271234567890', '2026-11-27 12:10:00'), b = eastRow('202611271234567891', '2026-11-27 12:09:00');
  const next = '97957413350681381234';
  const transport = requests(JSON.stringify({code: '0', data: null}), east([a], next, '5000'), east([b], null, '5000'));
  let tick = 1800000000000;
  const connector = createEastmoneyConnector({...transport, now: () => ++tick});
  await assert.rejects(connector.poll(options(em)), {code: 'SOURCE_UNAVAILABLE'});
  const input = options(em, {timeBasis: 'publishedAt', window: {startAt: Date.parse('2026-11-27T04:09:00Z'), endAt: Date.parse('2026-11-27T04:11:00Z')}});
  const first = await connector.backfillPage(input);
  assert.equal(first.envelopes[0].event.sourceUrl, 'https://finance.eastmoney.com/a/' + a.code + '.html');
  assert.equal(first.envelopes[0].event.content.status, 'excerpt');
  assert.equal(first.coverageEvidence.providerTotal, 5000);
  assert.equal(first.coverageEvidence.upstreamCursor, next);
  assert.equal(first.nextCursor.after, next);
  const last = await connector.backfillPage({...input, cursor: first.nextCursor});
  assert.equal(last.exhausted, true);
  assert.deepEqual(last.envelopes, []);
  const urls = transport.calls.map(c => c.url.searchParams);
  assert.equal(new Set(urls.map(p => p.get('req_trace'))).size, 3);
  assert.equal(urls[2].get('sortEnd'), next);
  assert.equal(urls[0].get('pageSize'), '200');
  assert.equal(urls[0].get('fastColumn'), '102');
  const invalid = east([{code: a.code, renamedTime: a.showTime, renamedSummary: a.summary}], '100');
  await assert.rejects(createEastmoneyConnector(requests(invalid)).poll(options(em)), {code: 'CONTRACT_CHANGED'});
});
