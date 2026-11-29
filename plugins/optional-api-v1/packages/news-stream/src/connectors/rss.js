import { createHash } from 'node:crypto';
import { conditionalGet } from '../transport.js';
import { publicMetadata } from './public-metadata.js';
import { requireThat,withPinnedFetch } from './registry.js';
import { parseFeedDocument } from './rss-xml.js';
import { customRssUrl, publicRssFetch } from './public-rss-url.js';

// These public subscriptions expose a rolling index for an individual reader.
// Some deliver an article in the same XML; leave it out of every envelope.
const headlineFeeds = [
  {id:'investinglive.news', publisherId:'investinglive', publisher:'investingLive',
    url:'https://images.investinglive.com/feed/news/', contentType:'reporting'},
  {id:'investinglive.technical', publisherId:'investinglive', publisher:'investingLive',
    url:'https://images.investinglive.com/feed/technicalanalysis/', contentType:'analysis'},
  {id:'coindesk.latest', publisherId:'coindesk', publisher:'CoinDesk',
    url:'https://www.coindesk.com/arc/outboundfeeds/rss', contentType:'mixed'},
  {id:'cnbc.top', publisherId:'cnbc', publisher:'CNBC', url:'https://www.cnbc.com/id/100003114/device/rss/rss.html', contentType:'mixed'},
  {id:'seekingalpha.news', publisherId:'seekingalpha', publisher:'Seeking Alpha',
    url:'https://seekingalpha.com/market_currents.xml', contentType:'reporting'},
  {id:'seekingalpha.articles', publisherId:'seekingalpha', publisher:'Seeking Alpha', url:'https://seekingalpha.com/feed.xml', contentType:'mixed'},
  {id:'panews.flash', publisherId:'panews', publisher:'PANews', language:'zh-CN',
    url:'https://www.panewslab.com/rss.xml?lang=zh&type=NEWS', contentType:'reporting'},
  {id:'panews.articles', publisherId:'panews', publisher:'PANews', language:'zh-CN',
    url:'https://www.panewslab.com/rss.xml?lang=zh&type=NORMAL', contentType:'mixed'},
  {id:'newsquawk.delayed_headlines', publisherId:'newsquawk', publisher:'Newsquawk', language:'en-GB',
    url:'https://www.newsquawk.com/headlines-feed.xml', contentType:'reporting'},
  {id:'bls.latest', publisherId:'bls', publisher:'U.S. Bureau of Labor Statistics', url:'https://www.bls.gov/feed/bls_latest.rss', contentType:'reporting'},
].map(feed => ({language:'en', kind:'news', ...feed, discoveryOnly:true, headlinesOnly:true}));

const feedReferences = [
  'https://images.investinglive.com/rss/', 'https://investinglive.com/terms-of-use/',
  'https://www.coindesk.com/coindesk-news/2021/09/17/coindesk-rss', 'https://www.coindesk.com/terms',
  'https://www.cnbc.com/rss-feeds/', 'https://www.cnbc.com/terms/',
  'https://about.seekingalpha.com/feeds', 'https://about.seekingalpha.com/terms',
  'https://www.panewslab.com/zh/rss', 'https://www.panewslab.com/zh/user-agreement',
  'https://www.newsquawk.com/headlines', 'https://www.newsquawk.com/terms', 'https://www.bls.gov/help/hlp_rss.htm',
];

const feeds = [
  {id:'wscn.articles', publisherId:'wscn', publisher:'华尔街见闻', language:'zh-CN', kind:'news',
    url:'https://dedicated.wallstreetcn.com/rss.xml', discoveryOnly:true},
  {id:'fed.press_all', publisherId:'federal-reserve', publisher:'Board of Governors of the Federal Reserve System',
    language:'en', kind:'news', url:'https://www.federalreserve.gov/feeds/press_all.xml'},
  {id:'fed.monetary', publisherId:'federal-reserve', publisher:'Board of Governors of the Federal Reserve System',
    language:'en', kind:'news', url:'https://www.federalreserve.gov/feeds/press_monetary.xml'},
  {id:'ecb.press', publisherId:'ecb', publisher:'European Central Bank', language:'en', kind:'news',
    url:'https://www.ecb.europa.eu/rss/press.html'},
  {id:'boe.news', publisherId:'boe', publisher:'Bank of England', language:'en', kind:'news',
    url:'https://www.bankofengland.co.uk/rss/news', discoveryOnly:true},
  {id:'sec.press', publisherId:'sec', publisher:'U.S. Securities and Exchange Commission', language:'en', kind:'news',
    url:'https://www.sec.gov/news/pressreleases.rss'},
  ...headlineFeeds,
];
const byId = new Map(feeds.map(feed => [feed.id, feed]));
const pressPaths = {
  'federal-reserve':/^\/newsevents\/pressreleases\/[a-z]+\d{8}[a-z]?\.htm$/,
  sec:/^\/newsroom\/press-releases\/[a-z0-9-]+\/?$/,
};
const pressCredits = {
  'federal-reserve':/^(?:Board of Governors of the Federal Reserve System|Federal Reserve Board|Federal Reserve)$/i,
  sec:/^(?:(?:U\.?S\.?|United States) )?Securities and Exchange Commission$|^SEC$/i,
};
const reuseReferences = ['https://www.federalreserve.gov/disclaimer.htm', 'https://www.sec.gov/files/about/webmaster-faq.htm'];
const restrictedModelAccess = {status:'unknown', basis:'This feed has no verified publisher grant for model input.'};

function modelFields(preset, entry) {
  const path = pressPaths[preset.publisherId], url = URL.parse(entry.event.sourceUrl);
  const officialRelease = path && url && url.origin === new URL(preset.url).origin && !url.search && !url.hash && path.test(url.pathname);
  const rightsMark = /©|&(?:amp;)?(?:copy|#0*169|#x0*a9);|\bcopyright\b|\ball rights reserved\b|\b(?:used|re(?:printed|produced)) (?:with permission|under licen[cs]e|from)\b|\b(?:courtesy of|licensed (?:from|by)|photo credit)\b/i;
  const owned = Boolean(officialRelease && entry.event.title &&
    entry.publicationNotices.every(value => pressCredits[preset.publisherId].test(value)) &&
    !rightsMark.test(entry.rawBytes.toString('utf8')) && !rightsMark.test(entry.event.title) && !rightsMark.test(entry.event.text ?? ''));
  return {title:owned, sourceUrl:owned, text:false, raw:false, structuredFacts:false, provenance:false};
}

const declaration = {
  id:'rss', version:'1', implementationState:'implemented', transports:['poll'],
  historyCapability:{supported:false, timeBases:[]}, revisionCapability:{supported:true},
  contentKinds:['news'], configurationProfiles:[], minPollIntervalMs:60000, maxRequestsPerMinute:6, isolateSelectors:true,
  access:{
    collect:{status:'allowed', basis:'These fixed publisher feeds are available to ordinary anonymous feed readers.'},
    readStored:{status:'allowed', basis:'Local feed-reader access to retained fields, subject to each entry’s field permissions.'},
    freeze:{status:'allowed', basis:'Local snapshots of permitted fields preserve the publisher and original link.'},
    useInModel:{status:'allowed', basis:'Only Fed/SEC own indexed press-release titles and links with source attribution. Other feeds and all original bytes and body text are restricted.'},
  },
  ...publicMetadata({surface:'official_feed', references:[...feeds.map(f => f.url), ...reuseReferences, ...feedReferences],
    checkedAt:Date.parse('2026-11-27T06:14:27.792Z'), reachability:'reachable'}),
  sourceInputSchema:{type:'object', properties:{connectorId:{type:'string',const:'rss'}, label:{type:'string',minLength:1,maxLength:512},
    configurationProfileId:{type:'null'}}, required:['connectorId','label','configurationProfileId'], additionalProperties:false},
  channelInputSchema:{type:'object', properties:{kind:{enum:['rss.feed','rss.custom_url']},feed:{type:'string',enum:[...byId.keys()]},
    url:{type:'string',pattern:'^https://',minLength:9,maxLength:2048}},required:['kind'],additionalProperties:false,
    anyOf:[{type:'object',properties:{kind:{const:'rss.feed'},feed:{type:'string'}},required:['kind','feed'],additionalProperties:false},
      {type:'object',properties:{kind:{const:'rss.custom_url'},url:{type:'string'}},required:['kind','url'],additionalProperties:false}]},
};

function presetFor(selector) {
  if (selector?.kind==='rss.feed') return byId.get(selector.feed);
  if (selector?.kind!=='rss.custom_url') return null;
  const url=customRssUrl(selector.url);
  return {id:'custom.'+createHash('sha256').update(url.href).digest('hex'),url:url.href,publisherId:url.hostname,publisher:url.hostname,
    kind:'news',language:null,contentType:'unknown',discoveryOnly:true,headlinesOnly:true,aggregator:true,custom:true};
}

// Keep the entire window's identity set, compressed to fixed-size fingerprints. A valid
// empty/304 response must not erase the previous nonempty window needed to detect gaps.
export function compareWindow(envelopes, previous) {
  if (!envelopes.length) return {window:previous, gap:false};
  const ids = envelopes.map(({event}) => event.providerEventId ?? event.identityKey);
  if (ids.some(id => !id)) return {window:previous, gap:false};
  const old = new Set();
  const packed = Buffer.from(previous ?? '', 'base64');
  for (let i = 0; i < packed.length; i += 16) old.add(packed.subarray(i, i + 16).toString('hex'));
  const next = [...new Set(ids)].map(id => createHash('sha256').update(id).digest().subarray(0, 16));
  return {window:Buffer.concat(next).toString('base64'), gap:old.size > 0 && !next.some(key => old.has(key.toString('hex')))};
}

function orderRepeatedIds(entries) {
  const indexed = entries.map((entry,index)=>({entry,index}));
  for (const [id,group] of Map.groupBy(indexed,row=>row.entry.event.providerEventId)) {
    if (!id || group.length < 2) continue;
    const timestamp = row=>row.entry.event.sourceUpdatedAt ?? row.entry.event.publishedAt;
    if (group.some(row=>!Number.isSafeInteger(timestamp(row)))) continue;
    const chronological = group.toSorted((a,b)=>timestamp(a)-timestamp(b));
    group.forEach((row,i)=>{ entries[row.index]=chronological[i].entry; });
  }
  return entries;
}

export function createRssConnector({fetchImpl, publicFetch=publicRssFetch(), now = Date.now} = {}) {
  return {
    describe:() => structuredClone(declaration),
    quotaScope(selector) {
      const preset = presetFor(selector);
      return preset ? new URL(preset.url).origin : null;
    },
    validateSelector(selector) { requireThat(presetFor(selector),'INVALID_INPUT','Select a registered RSS preset or public HTTPS feed.'); },
    restrictChannelAccess(selector) {
      const preset = presetFor(selector);
      if (preset?.headlinesOnly) {
        const local = {status:'allowed', basis:'Individual local feed-reader access to the publisher index, attributed headlines and links only.'};
        return {collect:{...local}, readStored:{...local}, freeze:{...local}, useInModel:{...restrictedModelAccess}};
      }
      return preset && Object.hasOwn(pressPaths, preset.publisherId) ? {} : {useInModel:{...restrictedModelAccess}};
    },
    async poll({channels, checkpoint, budget, signal}) {
      const selected = new Map();
      for (const channel of channels) {
        const preset=presetFor(channel.spec.selector);
        requireThat(preset,'INVALID_INPUT','Select an installed RSS feed preset or a public HTTPS feed.');
        if (!selected.has(preset.id)) selected.set(preset.id, {preset,channelRefs:[]});
        selected.get(preset.id).channelRefs.push(channel.ref);
      }
      const ids = [...selected.keys()].sort();
      requireThat(ids.length, 'INVALID_INPUT', 'An RSS poll requires at least one channel.');
      const index = Math.max(0, ids.indexOf(checkpoint?.nextFeed));
      const id = ids[index], {preset,channelRefs} = selected.get(id);
      const prior = checkpoint?.feeds?.[id] ?? {};
      const page = await conditionalGet({url:preset.url, allowedOrigins:[new URL(preset.url).origin], checkpoint:prior, fetchImpl:preset.custom?publicFetch:fetchImpl, signal,
        maxBytes:budget?.maxBytes, timeoutMs:budget?.maxDurationMs, now,
        headers:{Accept:'application/rss+xml, application/atom+xml, application/xml, text/xml'}});
      const parsed = page.notModified ? {entries:[], ttlMs:prior.ttlMs ?? 0} : parseFeedDocument(page.bytes, preset);
      // Newsquawk can include several revisions of the same GUID on one newest-first page.
      const envelopes = orderRepeatedIds(parsed.entries).map(entry => {
        const useInModel = Object.hasOwn(pressPaths, preset.publisherId) ? modelFields(preset, entry) : false;
        const rights = preset.discoveryOnly ? {retain:{text:false, raw:false}, useInModel} : {useInModel};
        return {rawBytes:entry.rawBytes, mediaType:entry.mediaType, event:entry.event, channelRefs, rights};
      });
      const {window, gap} = compareWindow(envelopes, prior.window ?? null);
      const nextCheckpoint = {nextFeed:ids[(index + 1) % ids.length],
        feeds:{...checkpoint?.feeds, [id]:{...page.nextCheckpoint, window, ttlMs:parsed.ttlMs}}};
      requireThat(Buffer.byteLength(JSON.stringify(nextCheckpoint)) <= 65536, 'RESOURCE_BUDGET',
        'This feed window exceeds the durable checkpoint budget.');
      return {envelopes, notModified:page.notModified, windowGap:gap, checkpointAt:now(), nextCheckpoint, nextIntervalMs:parsed.ttlMs,
        coverageEvidence:{channelRefs, itemCount:envelopes.length, providerTotal:null, upstreamCursor:null,
          terminalReason:page.notModified ? null : 'rolling_limit'}};
    },
  };
}

export const connector = withPinnedFetch(createRssConnector());
