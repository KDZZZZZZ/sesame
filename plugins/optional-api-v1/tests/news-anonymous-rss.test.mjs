import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectorRegistry, validateInput } from '../packages/news-stream/src/connectors/registry.js';
import { createRssConnector } from '../packages/news-stream/src/connectors/rss.js';
import { parseFeed } from '../packages/news-stream/src/connectors/rss-xml.js';
import { prepareEnvelope } from '../packages/news-stream/src/normalize.js';

const sourceRef = {id:'test-rss', revision:1};
const fixedTime = Date.parse('2026-11-26T15:00:00Z');
function channel(feed = 'sec.press', id = feed) {
  return {ref:{id, revision:1}, spec:{selector:{kind:'rss.feed', feed}}};
}
function rss(items) {
  return '<rss version="2.0"><channel><title>Recorded feed</title>' + items.join('') + '</channel></rss>';
}
function item(id, body = 'Summary') {
  return '<item><guid isPermaLink="false">' + id + '</guid><title>Headline ' + id + '</title><description>' + body + '</description></item>';
}
function mock(read) {
  return createRssConnector({now:() => fixedTime, fetchImpl:read});
}
async function readPage(xml, c = channel()) {
  const adapter = mock(async () => new Response(xml));
  return adapter.poll({channels:[c]});
}
function stored(envelope) {
  return prepareEnvelope(envelope, {sourceRef, channelRefs:envelope.channelRefs}, fixedTime);
}

test('discovery accepts only installed feeds without credentials or a destination URL', () => {
  const registry = new ConnectorRegistry();
  registry.register(mock(async () => { throw new Error('unexpected HTTP request'); }));
  const {adapter, description} = registry.get('rss');
  assert.equal(description.accessRequirements.registration, 'none');
  assert.equal(description.historyCapability.supported, false);
  assert.equal(description.access.useInModel.status, 'allowed');
  for (const id of ['fed.press_all','fed.monetary','sec.press']) assert.deepEqual(adapter.restrictChannelAccess(channel(id).spec.selector), {});
  for (const id of ['wscn.articles','boe.news','ecb.press','unlisted']) {
    assert.equal(adapter.restrictChannelAccess(channel(id).spec.selector).useInModel.status, 'unknown');
  }
  validateInput(description.sourceInputSchema, {label:'Local reader', connectorId:'rss', configurationProfileId:null}, 'source');
  for (const id of description.channelInputSchema.properties.feed.enum) validateInput(description.channelInputSchema, channel(id).spec.selector, 'selector');
  for (const selector of [{kind:'rss.feed', feed:'unknown'}, {kind:'rss.feed', feed:'sec.press', url:'https://example.org/rss'}])
    assert.throws(() => validateInput(description.channelInputSchema, selector, 'selector'), {code:'INVALID_INPUT'});
});

test('RSS preserves each original item, deterministic identity, and all text without display truncation', async () => {
  const description = 'A &amp; B '.repeat(130);
  const entry = '<item><title><![CDATA[Research &amp; analysis]]></title><guid isPermaLink="false">id-01</guid>' +
    '<link>https://example.org/news/1</link><description><![CDATA[<p>' + description + '</p><p>尾</p>]]></description>' +
    '<pubDate>Thu, 26 Nov 2026 09:10:24 -0500</pubDate></item>';
  const feed = rss([entry, ...Array.from({length:130}, (_, i) => item(i))]);
  const {envelopes, coverageEvidence} = await readPage(feed);
  assert.equal(envelopes.length, 131);
  assert.deepEqual(coverageEvidence, {channelRefs:[channel().ref], itemCount:131, providerTotal:null, upstreamCursor:null, terminalReason:'rolling_limit'});
  assert.equal(envelopes[0].rawBytes.toString(), entry);
  const original = stored(envelopes[0]);
  assert.equal(original.publicData.title, 'Research & analysis');
  assert.equal(original.publicData.content.status, 'excerpt');
  assert.match(original.text, /A & B/);
  assert.ok(original.text.length > 500);
  assert.equal(original.publicData.publishedAt, Date.parse('2026-11-26T14:10:24Z'));
  assert.equal(original.publicData.sourceTime.timezone, '-0500');
  const changed = stored((await readPage(rss([entry.replace('Research &amp; analysis', 'Correction')]))).envelopes[0]);
  assert.equal(original.providerEventId, changed.providerEventId);
  assert.notEqual(original.semanticHash, changed.semanticHash);
});

test('Atom resolves alternate links and xml:base; separates update time, summary and external content', async () => {
  const xml = '<a:feed xmlns:a="http://www.w3.org/2005/Atom" xml:lang="fr" xml:base="https://example.org/reports/">' +
    '<a:entry xml:base="2026/"><a:id>urn:news:1</a:id><a:title>1 &lt; 2</a:title>' +
    '<a:link rel="self" href="self"/><a:link rel="alternate" type="text/html" href="release"/>' +
    '<a:summary type="html">&lt;b&gt;Analysis&lt;/b&gt; &amp;amp; evidence</a:summary><a:content src="attachment.xml"/>' +
    '<a:updated>2026-11-26T12:13:14.123Z</a:updated></a:entry>' +
    '<a:entry><a:id>urn:news:2</a:id><a:title>Full release</a:title><a:content type="xhtml">' +
    '<div xmlns="http://www.w3.org/1999/xhtml"><p>Item <b>two</b>.</p><p>Second paragraph.</p></div></a:content></a:entry></a:feed>';
  const {envelopes} = await readPage(xml);
  const first = stored(envelopes[0]), second = stored(envelopes[1]);
  assert.equal(first.publicData.title, '1 < 2');
  assert.equal(first.publicData.sourceUrl, 'https://example.org/reports/2026/release');
  assert.equal(first.publicData.publishedAt, null);
  assert.equal(first.publicData.sourceUpdatedAt, Date.parse('2026-11-26T12:13:14.123Z'));
  assert.equal(first.publicData.language, 'fr');
  assert.equal(first.publicData.content.status, 'excerpt');
  assert.equal(first.text, 'Analysis & evidence');
  assert.equal(second.publicData.content.status, 'full_text');
  assert.equal(second.text, 'Item two.\n\nSecond paragraph.');
});

test('model grants are limited to attributed Fed/SEC index headlines with canonical official release links', async () => {
  const url = 'https://www.sec.gov/newsroom/press-releases/2026-100-official-release';
  const fragment = (link, extra = '') => '<item><title>Official release</title><link>' + link + '</link><description>Unreleased for model use</description>' + extra + '</item>';
  const {envelopes} = await readPage(rss([
    fragment(url), fragment('https://other.example/newsroom/press-releases/release'),
    fragment('https://www.sec.gov/Archives/company-submission'), fragment(url, '<source>Third-party publisher</source>'),
    fragment(url, '<credit xmlns="urn:credits">Copyright Owner</credit>'), fragment(url, '<extra>Used with permission</extra>'),
  ]));
  const permitted = {title:true, sourceUrl:true, text:false, raw:false, structuredFacts:false, provenance:false};
  assert.deepEqual(stored(envelopes[0]).rights.useInModel, permitted);
  for (const entry of envelopes.slice(1)) assert.deepEqual(stored(entry).rights.useInModel, {...permitted, title:false, sourceUrl:false});
  const fedUrl = 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261124a.htm';
  const fedPage = await readPage(rss([fragment(fedUrl, '<source>Federal Reserve Board</source>'), fragment(url)]), channel('fed.press_all'));
  assert.deepEqual(stored(fedPage.envelopes[0]).rights.useInModel, permitted);
  assert.equal(stored(fedPage.envelopes[1]).rights.useInModel.title, false);
  const creditedFeed = rss([fragment(url)]).replace('<channel>', '<channel><copyright>© licensed index</copyright>');
  assert.equal(stored((await readPage(creditedFeed)).envelopes[0]).rights.useInModel.title, false);
  assert.equal(stored((await readPage(rss([fragment(url)]), channel('boe.news'))).envelopes[0]).rights.useInModel, false);
});

test('conditional poll preserves overlap across an empty feed, 304, restart and complete replacement', async () => {
  const replies = [rss([item('a'), item('b')]), rss([]), null, rss([item('b'), item('c')]), rss([item('different')])];
  let etag = 0, checkpoint;
  const channels = [channel()];
  for (const [index, reply] of replies.entries()) {
    const adapter = mock(async (_url, request) => {
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.get('If-None-Match'), etag ? '"' + etag + '"' : null);
      if (reply === null) return new Response(null, {status:304});
      return new Response(reply, {headers:{ETag:'"' + (++etag) + '"'}});
    });
    const result = await adapter.poll({channels, checkpoint});
    assert.equal(result.windowGap, index === 4);
    assert.equal(result.coverageEvidence.terminalReason, reply === null ? null : 'rolling_limit');
    assert.equal(result.coverageEvidence.itemCount, result.envelopes.length);
    checkpoint = structuredClone(result.nextCheckpoint);
  }
});

test('multiple channel revisions share one request per preset, rotate, and retain separate validators', async () => {
  const requested = [];
  const adapter = mock(async (url, request) => {
    requested.push([url.href, request.headers.get('If-None-Match')]);
    if (request.headers.has('If-None-Match')) return new Response(null, {status:304});
    return new Response(rss([item('native', 'Private body')]), {headers:{ETag:'"first"'}});
  });
  const feeds = [channel('wscn.articles','one'), channel('wscn.articles','two'), channel('fed.monetary')];
  const first = await adapter.poll({channels:feeds});
  const second = await adapter.poll({channels:feeds, checkpoint:first.nextCheckpoint});
  const third = await adapter.poll({channels:feeds, checkpoint:second.nextCheckpoint});
  assert.deepEqual(requested, [
    ['https://www.federalreserve.gov/feeds/press_monetary.xml',null], ['https://dedicated.wallstreetcn.com/rss.xml',null],
    ['https://www.federalreserve.gov/feeds/press_monetary.xml','"first"'],
  ]);
  assert.deepEqual(second.envelopes[0].channelRefs, feeds.slice(0,2).map(c => c.ref));
  assert.deepEqual(third.envelopes, []);
  assert.equal(stored(second.envelopes[0]).text, null);
  assert.equal(stored(second.envelopes[0]).raw, null);
  assert.ok(stored(second.envelopes[0]).rawDigest);
  assert.equal(stored(first.envelopes[0]).text, 'Private body');
});

test('unknown times stay null, URL-only identity stays derived and invalid documents fail before checkpoint', async () => {
  const xml = rss(['<item><title>Discovery</title><link>/news/1</link><pubDate>2026-11-27 08:10:00</pubDate></item>',
    '<item><description>Description only</description><pubDate>Tue, 31 Feb 2026 08:00:00 GMT</pubDate></item>']);
  const {envelopes} = await readPage(xml);
  assert.equal(stored(envelopes[0]).identityQuality, 'derived');
  assert.equal(stored(envelopes[0]).publicData.publishedAt, null);
  assert.equal(stored(envelopes[0]).publicData.sourceTime.raw, '2026-11-27 08:10:00');
  assert.equal(stored(envelopes[1]).publicData.publishedAt, null);
  assert.equal(stored(envelopes[1]).identityQuality, 'weak');
  for (const malformed of ['<html><body>Unavailable</body></html>', '<rss><channel><item></channel></rss>', '<!DOCTYPE rss><rss><channel/></rss>'])
    await assert.rejects(() => readPage(malformed), {code:'CONTRACT_CHANGED'});
  await assert.rejects(() => mock(async () => new Response(xml)).poll({channels:[channel()], budget:{maxBytes:4}}), {code:'RESOURCE_BUDGET'});
});

test('publisher subscriptions keep human-readable index metadata and separate the named source from its host', async () => {
  const xml = '<rss xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' +
    '<copyright>Local reading only</copyright><item><guid>1</guid><title>Wire item</title><link>https://www.cnbc.com/reprint</link>' +
    '<source url="https://wire.example/feed">Original Wire</source><dc:creator>Editor One</dc:creator><author>Editor Two</author>' +
    '<category>Rates</category><category>Rates</category><category>Opinion</category>' +
    '<description>Summary excluded</description><content:encoded>Paid body excluded</content:encoded></item>' +
    '<item><guid>2</guid><link>https://www.cnbc.com/without-title</link><description>Private excerpt</description></item></channel></rss>';
  const {envelopes} = await readPage(xml, channel('cnbc.top'));
  const [{event, rawBytes, rights}, second] = envelopes;
  assert.equal(rawBytes, null);
  assert.equal(event.text, null);
  assert.equal(rights.useInModel, false);
  assert.deepEqual(event.topics, ['Rates', 'Opinion']);
  assert.deepEqual(event.publisher, {id:null, name:'Original Wire', verification:'upstream_credit'});
  assert.deepEqual(event.attribution, {
    feedPublisher:{id:'cnbc', name:'CNBC'}, namedSource:{name:'Original Wire', url:'https://wire.example/feed'},
    authors:['Editor Two','Editor One'], rightsNotices:['Local reading only'], originalUrl:null, contentType:'opinion',
  });
  assert.equal(second.event.title, '');
  assert.equal(second.event.content.status, 'unavailable');
  assert.equal(second.event.attribution.originalUrl, null);
  assert.doesNotMatch(JSON.stringify(envelopes), /Paid body excluded|Summary excluded|Private excerpt/);
});

test('a syndicated summary never promotes encoded content or guesses an original publisher or link', () => {
  const preset = {id:'syndicated', publisherId:'portal', publisher:'Portal', kind:'news', language:'en',
    url:'https://portal.example/feed', summaryOnly:true, aggregator:true, contentType:'mixed'};
  const xml = '<rss xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" ' +
    'xmlns:fb="http://rssnamespace.org/feedburner/ext/1.0"><channel>' +
    '<item><title>First</title><link>https://portal.example/copy</link><description>Public excerpt</description>' +
    '<content:encoded>Excluded article</content:encoded><source url="https://wire.example/">Wire</source></item>' +
    '<item><title>Second</title><link>https://redirect.example/2</link><fb:origLink>https://news.example/story/2</fb:origLink></item>' +
    '<item><title>Third</title><link>https://portal.example/3</link></item></channel></rss>';
  const [first, second, third] = parseFeed(Buffer.from(xml), preset);
  assert.equal(first.rawBytes, null);
  assert.equal(first.event.text, 'Public excerpt');
  assert.equal(first.event.content.status, 'excerpt');
  assert.equal(first.event.attribution.originalUrl, null);
  assert.equal(first.event.attribution.namedSource.url, 'https://wire.example/');
  assert.equal(second.event.attribution.originalUrl, 'https://news.example/story/2');
  assert.deepEqual(third.event.publisher, {id:null,name:null});
  assert.equal(third.event.attribution.originalUrl, null);
  assert.equal(third.event.attribution.contentType, 'mixed');
});

test('Atom bylines, source and categories obey Atom scope without merging unrelated bylines', () => {
  const xml = '<feed xmlns="http://www.w3.org/2005/Atom"><author><name>Feed Author</name></author><rights>Feed rights</rights>' +
    '<entry><title>One</title><link href="https://portal.example/repost"/><source><title>Wire</title>' +
    '<link href="https://wire.example"/><author><name>Source Author</name></author></source><category term="rates" label="Interest rates"/>' +
    '<rights>By permission</rights></entry><entry><title>Two</title><author><name>Entry Author</name></author></entry>' +
    '<entry><title>Three</title></entry></feed>';
  const [a, b, c] = parseFeed(Buffer.from(xml), {id:'atom', url:'https://portal.example/feed', publisher:'Portal', publisherId:'portal', kind:'news'});
  assert.deepEqual(a.event.attribution.authors, ['Source Author']);
  assert.deepEqual(a.event.attribution.namedSource, {name:'Wire', url:'https://wire.example/'});
  assert.deepEqual(a.event.topics, ['Interest rates']);
  assert.deepEqual(a.event.attribution.rightsNotices, ['Feed rights', 'By permission']);
  assert.deepEqual(b.event.attribution.authors, ['Entry Author']);
  assert.deepEqual(c.event.attribution.authors, ['Feed Author']);
});

test('each public RSS domain has a distinct quota scope and the publisher TTL survives a 304', async () => {
  let calls = 0;
  const adapter = mock(async () => calls++ ? new Response(null, {status:304}) :
    new Response(rss([item('latest')]).replace('<channel>', '<channel><ttl>60</ttl>'), {headers:{ETag:'"a"'}}));
  const selector = id => channel(id).spec.selector;
  assert.equal(adapter.quotaScope(selector('investinglive.news')), adapter.quotaScope(selector('investinglive.technical')));
  assert.notEqual(adapter.quotaScope(selector('investinglive.news')), adapter.quotaScope(selector('cnbc.top')));
  assert.equal(adapter.quotaScope(selector('unknown')), null);
  for (const id of ['investinglive.news','investinglive.technical','coindesk.latest','cnbc.top','seekingalpha.news',
    'seekingalpha.articles','panews.flash','panews.articles','newsquawk.delayed_headlines','bls.latest']) {
    assert.equal(adapter.restrictChannelAccess(selector(id)).useInModel.status, 'unknown');
  }
  const channels = [channel('cnbc.top')];
  const first = await adapter.poll({channels});
  const next = await adapter.poll({channels,checkpoint:structuredClone(first.nextCheckpoint)});
  assert.equal(first.nextIntervalMs, 3600000);
  assert.equal(next.nextIntervalMs, first.nextIntervalMs);
  assert.equal(next.notModified, true);
});
