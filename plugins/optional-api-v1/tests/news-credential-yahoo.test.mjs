import test from 'node:test';
import assert from 'node:assert/strict';
import {createCredentialFeed, credentialFeeds} from '../packages/news-stream/src/connectors/credential-feeds.js';
import {createYahooConnector} from '../packages/news-stream/src/connectors/yahoo-finance.js';
import {prepareEnvelope} from '../packages/news-stream/src/normalize.js';
import {profileFor} from '../packages/news-stream/src/source-options.js';

const ref={id:'selected-index',revision:1}, sourceRef={id:'publisher',revision:1};
const input=(selector,configuration={},checkpoint)=>({channels:[{ref,spec:{selector}}],configuration,checkpoint});
const normalized=envelope=>prepareEnvelope(envelope,{sourceRef,channelRefs:[ref]},Date.now());
const sampleToken='fictional-news-token-do-not-record';
const fred={kind:'fred.release_dates'}, finnhub={kind:'finnhub.market_news',category:'general'},
  crypto={kind:'cryptopanic.posts'}, yahoo={kind:'yahoo.ticker_news',symbol:'AAPL'};
const json=(data,headers)=>Response.json(data,{headers});
const unchanged=()=>new Response(null,{status:304});

test('only installed credential adapters use their YAML profiles and all reject missing fields before transport',async()=>{
  const selections={'fred-releases':fred,'finnhub-news':finnhub,cryptopanic:crypto};
  assert.deepEqual(credentialFeeds.map(c=>c.describe().id).sort(),Object.keys(selections).sort());
  assert.throws(()=>createCredentialFeed('reddit-posts'),{code:'UNSUPPORTED_CONNECTOR'});
  for(const [id,selector] of Object.entries(selections)){
    let calls=0;
    const adapter=createCredentialFeed(id,{fetchImpl:async()=>{calls++;return json([]);}});
    assert.deepEqual(adapter.describe().configurationProfiles,[profileFor(id)]);
    assert.equal(adapter.describe().evidence.endpointReachability,'untested');
    await assert.rejects(adapter.poll(input(selector)),{code:'MISSING_CONFIGURATION'});
    assert.equal(calls,0);
  }
});

test('FRED releases/dates preserves calendar dates and stable release identity, retains validators and sanitizes HTTP 400 key errors',async()=>{
  const keyId=profileFor('fred-releases').fieldIds[0],cfg={[keyId]:sampleToken};
  const row={release_id:10,release_name:'Employment Situation',date:'2026-11-06'};
  let stage=0;
  const adapter=createCredentialFeed('fred-releases',{fetchImpl:async(url,{headers})=>{
    assert.equal(url.origin,'https://api.stlouisfed.org');
    assert.equal(url.pathname,'/fred/releases/dates');
    assert.equal(url.searchParams.get('api_key'),sampleToken);
    assert.equal(url.searchParams.get('order_by'),'release_date');
    assert.equal(url.searchParams.get('include_release_dates_with_no_data'),'false');
    if(stage++===0) return json({release_dates:[row]},{etag:'"release"'});
    if(stage===2) {assert.equal(headers.get('if-none-match'),'"release"');return unchanged();}
    return Response.json({error_code:400,error_message:'Bad Request. The value for variable api_key is not registered: '+sampleToken},{status:400});
  }});
  const first=await adapter.poll(input(fred,cfg));
  const saved=normalized(first.envelopes[0]);
  assert.equal(saved.eventId,'10:2026-11-06');
  assert.equal(saved.publicData.publishedAt,null);
  assert.equal(saved.publicData.sourceTime.precision,'day');
  assert.equal(saved.publicData.structuredFacts[0].rawValue,row.date);
  assert.equal(saved.publicData.content.status,'structured');
  assert.equal(saved.publicData.attribution.feedPublisher.name,'FRED');
  assert.ok(!JSON.stringify(first).includes(sampleToken));
  const next=await adapter.poll(input(fred,cfg,first.nextCheckpoint));
  assert.equal(next.notModified,true);
  assert.equal(next.nextCheckpoint.window,first.nextCheckpoint.window);
  await assert.rejects(adapter.poll(input(fred,cfg)),e=>e.code==='PERMISSION_DENIED' && !JSON.stringify(e).includes(sampleToken));
});

test('Finnhub keeps the source, summary and Unix seconds, distinguishes redirect links, and isolates category validators',async()=>{
  const cfg={finnhub_api_key:sampleToken};
  let calls=0;
  const adapter=createCredentialFeed('finnhub-news',{fetchImpl:async(url,{headers})=>{
    assert.equal(headers.get('x-finnhub-token'),sampleToken);
    assert.ok(!url.href.includes(sampleToken));
    assert.equal(url.pathname,'/api/v1/news');
    if(++calls===2){assert.equal(url.searchParams.get('category'),'forex');assert.equal(headers.get('if-none-match'),null);}
    const row={id:calls,category:'general',datetime:1789011001,headline:'Source news',source:'First-party Wire',summary:'An attributed excerpt',
      url:calls===1?'https://finnhub.io/api/news?id=example':'https://wire.example/report'};
    return json([row],{etag:'"news"'});
  }});
  const first=await adapter.poll(input(finnhub,cfg));
  const saved=normalized(first.envelopes[0]);
  assert.equal(saved.publicData.publishedAt,1789011001000);
  assert.equal(saved.text,'An attributed excerpt');
  assert.equal(saved.publicData.content.status,'excerpt');
  assert.equal(saved.publicData.publisher.name,'First-party Wire');
  assert.equal(saved.publicData.attribution.feedPublisher.name,'Finnhub');
  assert.equal(saved.publicData.attribution.originalUrl,null);
  assert.equal(saved.rights.useInModel,false);
  assert.ok(!JSON.stringify(first).includes(sampleToken));
  const other=await adapter.poll(input({...finnhub,category:'forex'},cfg,first.nextCheckpoint));
  assert.equal(other.envelopes[0].event.attribution.originalUrl,'https://wire.example/report');
  assert.equal(other.windowGap,false);
  const spurious=createCredentialFeed('finnhub-news',{fetchImpl:async()=>unchanged()});
  await assert.rejects(spurious.poll(input(finnhub,cfg)),{code:'SOURCE_UNAVAILABLE'});
});

test('CryptoPanic keeps a plan-limited slug and publication pair as a derived identity and does not invent a source or URL',async()=>{
  const opened=[];
  const cfg={cryptopanic_token:sampleToken};
  const bare={slug:'same-news',title:'Market report',kind:'news',published_at:'2026-11-26T11:15:00Z',created_at:'2026-11-26T11:17:00Z'};
  let data=[bare,{...bare,published_at:'2026-11-26T12:15:00Z'},{...bare,id:17,source:{title:'Wire'},description:'Provider summary',
    original_url:'https://wire.example/news/17',url:'https://cryptopanic.com/news/17'}];
  const adapter=createCredentialFeed('cryptopanic',{fetchImpl:async url=>{
    opened.push(url.pathname);assert.equal(url.searchParams.get('auth_token'),sampleToken);
    return json({count:data.length,next:null,previous:null,results:data});
  }});
  const first=await adapter.poll(input(crypto,cfg));
  const [one,two,three]=first.envelopes.map(normalized);
  assert.equal(one.identityQuality,'derived');
  assert.notEqual(one.eventId,two.eventId);
  assert.equal(one.publicData.sourceUrl,null);
  assert.equal(one.publicData.attribution.namedSource,null);
  assert.equal(one.publicData.content.status,'headline_only');
  assert.equal(two.publicData.publishedAt,Date.parse(data[1].published_at));
  assert.equal(three.identityQuality,'strong');
  assert.equal(three.publicData.attribution.namedSource.name,'Wire');
  assert.equal(three.publicData.attribution.originalUrl,'https://wire.example/news/17');
  assert.equal(three.text,'Provider summary');
  data=[{...bare,title:'Corrected wording'}];
  const updated=await adapter.poll(input(crypto,cfg,first.nextCheckpoint));
  assert.equal(normalized(updated.envelopes[0]).eventId,one.eventId);
  data=[{title:'Missing all identity fields'}];
  await assert.rejects(adapter.poll(input(crypto,cfg)),{code:'CONTRACT_CHANGED'});
  assert.deepEqual(new Set(opened),new Set(['/api/developer/v2/posts/']));
  assert.ok(!JSON.stringify(first).includes(sampleToken));
});

test('credential source denials, application-level quota and transport failures never expose the token',async()=>{
  const cfg={cryptopanic_token:sampleToken};
  for(const [status,payload,code] of [[200,{error_code:403,detail:sampleToken},'PERMISSION_DENIED'],
    [200,{error_code:429,detail:sampleToken},'RATE_LIMITED'],[403,{detail:sampleToken},'PERMISSION_DENIED'],
    [429,{detail:sampleToken},'RATE_LIMITED']]){
    const adapter=createCredentialFeed('cryptopanic',{fetchImpl:async()=>Response.json(payload,{status,headers:{'Retry-After':'15'}})});
    await assert.rejects(adapter.poll(input(crypto,cfg)),e=>e.code===code && !String(e).includes(sampleToken)
      && !JSON.stringify(e).includes(sampleToken) && (status!==429 || e.retryAfterMs===15000));
  }
  const offline=createCredentialFeed('cryptopanic',{fetchImpl:async url=>{throw Error(url.href);}});
  await assert.rejects(offline.poll(input(crypto,cfg)),e=>e.code==='SOURCE_UNAVAILABLE' && !String(e).includes(sampleToken));
});

test('Yahoo personal RSS retains the supplied preview, exact byline and original credit; ticker reset, TTL and 304 keep independent windows',async()=>{
  const body='<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:feedburner="http://rssnamespace.org/feedburner/ext/1.0"><channel><title>Yahoo</title><ttl>10</ttl>'+
    '<item><guid>story-1</guid><title>Analyst view</title><link>https://finance.yahoo.com/news/story-1</link><source url="https://wire.example/rss">Example Wire</source><dc:creator>Fixture Author</dc:creator><category>Opinion</category><feedburner:origLink>https://wire.example/story</feedburner:origLink><description>Preview supplied in the feed.</description><content:encoded>Do not retain the full article.</content:encoded></item>'+
    '<item><guid>story-2</guid><title>Second item</title><link>https://link.example/story-2</link></item></channel></rss>';
  let count=0;
  const adapter=createYahooConnector({fetchImpl:async(url,{headers})=>{
    assert.equal(url.origin,'https://feeds.finance.yahoo.com');assert.equal(url.pathname,'/rss/2.0/headline');
    if(++count===2) {assert.equal(headers.get('if-none-match'),'"ticker"');return unchanged();}
    if(count===3) {assert.equal(url.searchParams.get('s'),'EURUSD=X');assert.equal(headers.get('if-none-match'),null);}
    return new Response(body,{headers:{'Content-Type':'application/rss+xml',etag:'"ticker"'}});
  }});
  const first=await adapter.poll(input(yahoo));
  const [row,uncredited]=first.envelopes.map(normalized);
  assert.equal(row.publicData.entities[0].id,'AAPL');
  assert.equal(row.publicData.attribution.feedPublisher.name,'Yahoo Finance');
  assert.equal(row.publicData.attribution.namedSource.name,'Example Wire');
  assert.deepEqual(row.publicData.attribution.authors,['Fixture Author']);
  assert.equal(row.publicData.attribution.contentType,'opinion');
  assert.equal(row.publicData.attribution.originalUrl,'https://wire.example/story');
  assert.equal(uncredited.publicData.attribution.originalUrl,null);
  assert.equal(row.publicData.content.status,'excerpt'); assert.equal(row.text,'Preview supplied in the feed.');
  assert.ok(!JSON.stringify(first).includes('Do not retain the full article.'));
  assert.equal(row.rights.useInModel,false); assert.equal(first.nextIntervalMs,600000);
  const next=await adapter.poll(input(yahoo,{},first.nextCheckpoint));
  assert.equal(next.notModified,true); assert.equal(next.nextIntervalMs,600000);
  assert.equal(next.nextCheckpoint.window,first.nextCheckpoint.window);
  const reset=await adapter.poll(input({...yahoo,symbol:'EURUSD=X'},{},first.nextCheckpoint));
  assert.equal(reset.windowGap,false);
  await assert.rejects(adapter.poll(input({...yahoo,symbol:'AAPL&token=bad'})),{code:'INVALID_INPUT'});
  assert.equal(count,3);
  await assert.rejects(createYahooConnector({fetchImpl:async()=>unchanged()}).poll(input(yahoo)),{code:'SOURCE_UNAVAILABLE'});
});
