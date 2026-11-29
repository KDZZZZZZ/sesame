import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBlockBeatsConnector } from '../packages/news-stream/src/connectors/blockbeats-pro.js';
import { createBinanceAnnouncementsConnector } from '../packages/news-stream/src/connectors/binance-announcements.js';
import { ConnectorRegistry } from '../packages/news-stream/src/connectors/registry.js';

const channel = selector => ({ref:{id:'feed',revision:1},spec:{selector}});
const flash = channel({kind:'blockbeats.rss',feed:'newsflash'});
const announcements = [channel({kind:'binance.cms.en'})];
const cfg = {binance_news_key:'fixture-news-only',binance_news_secret:'fixture-signing-only'};

test('BlockBeats keeps its key in the fixed-origin header, retains attributed headlines, and resumes a rolling window', async () => {
  const urls=[], requests=[];
  const rss = (id) => '<rss><channel><ttl>10</ttl><item><guid>'+id+'</guid><title>Fixture</title><description>Unretained licensed text</description>' +
    '<link>https://m.theblockbeats.info/flash/'+id+'</link><pubDate>Thu, 26 Nov 2026 12:30:01 GMT</pubDate></item></channel></rss>';
  const replies=[new Response(rss(17),{headers:{ETag:'"a"'}}),new Response(null,{status:304}),new Response(rss(55))];
  const adapter=createBlockBeatsConnector({fetchImpl:async (url,req)=>{urls.push(url);requests.push(req);return replies.shift();}});
  new ConnectorRegistry().register(adapter);
  await assert.rejects(()=>adapter.poll({channels:[flash]}),{code:'MISSING_CONFIGURATION'});
  assert.equal(urls.length,0);
  const opts={channels:[flash],configuration:{blockbeats_api_key:'fixture-key'}};
  const page=await adapter.poll(opts);
  assert.equal(urls[0].href,'https://api-pro.theblockbeats.info/v1/rss/newsflash?page=1&size=50');
  assert.equal(requests[0].headers.get('api-key'),'fixture-key');
  assert.equal(requests[0].redirect,'error');
  assert.equal(page.envelopes[0].event.providerEventId,'blockbeats-pro.newsflash#17');
  assert.equal(page.envelopes[0].event.kind,'flash');
  assert.equal(page.envelopes[0].rights.useInModel,false);
  assert.equal(page.envelopes[0].event.sourceUrl,'https://m.theblockbeats.info/flash/17');
  assert.doesNotMatch(JSON.stringify(page),/fixture-key|Unretained licensed text/);
  const same=await adapter.poll({...opts,checkpoint:page.nextCheckpoint});
  assert.equal(same.notModified,true);
  assert.equal(same.nextIntervalMs,600000);
  assert.equal(requests[1].headers.get('If-None-Match'),'"a"');
  const replaced=await adapter.poll({...opts,checkpoint:same.nextCheckpoint});
  assert.equal(replaced.windowGap,true);
});

test('BlockBeats handles API-level authentication and quota errors without exposing the response', async () => {
  const expected=[['api-key is required','PERMISSION_DENIED'],['rate limit exceeded','RATE_LIMITED'],['other error','CONTRACT_CHANGED']];
  for (const [message,code] of expected) {
    const adapter=createBlockBeatsConnector({fetchImpl:async()=>Response.json({status:100,message:message+' private-fixture'})});
    await assert.rejects(()=>adapter.poll({channels:[channel({kind:'blockbeats.rss',feed:'article'})],
      configuration:{blockbeats_api_key:'key'}}),e=>e.code===code && !e.message.includes('private-fixture'));
  }
  const xmlError = createBlockBeatsConnector({fetchImpl:async()=>new Response(
    '<?xml version="1.0"?><response><status>100</status><message>Missing API key</message><data/></response>')});
  await assert.rejects(()=>xmlError.poll({channels:[flash],configuration:{blockbeats_api_key:'key'}}),{code:'PERMISSION_DENIED'});
});

function recordedSpawn(responses,calls) {
  return (file,args,opts)=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();
    child.exitCode=null;
    child.stdin=new Writable({write(chunk,_encoding,done){calls.input+=chunk;done();},final(done){
      for (const frame of responses) child.stdout.write(JSON.stringify(frame)+'\n');
      child.stdout.end();done();
    }});
    child.kill=()=>{calls.kills++;child.exitCode=0;return true;};
    calls.launch={file,args,opts};
    return child;
  };
}

test('Binance uses an independent credential profile with no child launch on missing configuration', async () => {
  const adapter=createBinanceAnnouncementsConnector({spawnImpl:()=>{throw new Error('child must not start');}});
  await assert.rejects(()=>adapter.openStream({channels:announcements,configuration:{binance_api_key:'trade fixture',binance_api_secret:'trade fixture'}}),
    {code:'MISSING_CONFIGURATION'});
  const invalid=createBinanceAnnouncementsConnector({environment:{SESAME_NEWS_BINANCE_PYTHON:'bad-relative'}});
  await assert.rejects(()=>invalid.openStream({channels:announcements,configuration:cfg}),{code:'MISSING_CONFIGURATION'});
  await assert.rejects(()=>adapter.openStream({channels:[channel({kind:'binance.account'})],configuration:cfg}),{code:'INVALID_INPUT'});
});

test('Binance waits for a confirmed subscription, accepts real heartbeat frames and never invents an article ID, URL or replay', async () => {
  const calls={input:'',kills:0};
  const rec={type:'announcement',title:'Synthetic announcement',catalogId:161,catalogName:'Delisting',publishDate:1795723200123};
  const adapter=createBinanceAnnouncementsConnector({environment:{PATH:'fixture-path',TRADING_SECRET:'not-in-child'},
    spawnImpl:recordedSpawn([{type:'ready'},{type:'heartbeat'},rec,{type:'error',code:'SOURCE_UNAVAILABLE'}],calls)});
  const stream=await adapter.openStream({channels:announcements,configuration:cfg});
  assert.deepEqual(JSON.parse(calls.input),{key:cfg.binance_news_key,secret:cfg.binance_news_secret});
  assert.doesNotMatch(JSON.stringify(calls.launch),/fixture-news-only|fixture-signing-only|TRADING_SECRET/);
  assert.equal(calls.launch.opts.shell,false);
  const it=stream.events[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value,{type:'heartbeat'});
  const page=(await it.next()).value;
  assert.equal(page.nextCheckpoint,null);
  const [{event,rights}]=page.envelopes;
  assert.ok(event.identityKey);
  assert.equal(event.providerEventId,undefined);
  assert.equal(event.sourceUrl,null);
  assert.equal(event.text,undefined);
  assert.equal(event.structuredFacts[0].rawValue,'161');
  assert.equal(rights.useInModel,false);
  await assert.rejects(()=>it.next(),{code:'SOURCE_UNAVAILABLE'});
  stream.close();
  assert.equal(calls.kills,1);
});

test('the Python helper exercises a real local signed upgrade, SUBSCRIBE, PING/PONG, message and disconnect', t => {
  const exe=process.env.SESAME_NEWS_BINANCE_PYTHON || (process.platform==='win32'?'python.exe':'python3');
  const helper=fileURLToPath(new URL('../packages/news-stream/src/connectors/binance-news-stream.py',import.meta.url));
  const check=spawnSync(exe,['-I',helper,'--check'],{encoding:'utf8',windowsHide:true,timeout:5000});
  if (check.error?.code==='ENOENT' || check.stdout?.includes('RUNTIME_UNAVAILABLE')) return t.skip('Optional websocket-client runtime unavailable.');
  assert.equal(check.status,0,check.stderr);
  assert.equal(JSON.parse(check.stdout).ready,true);
  const fixture=fileURLToPath(new URL('./news-binance-local-ws.py',import.meta.url));
  const run=spawnSync(exe,['-I','-B',fixture,helper],{encoding:'utf8',timeout:12000,windowsHide:true});
  assert.equal(run.status,0,run.stderr);
  assert.equal(run.stdout.trim(),'local CMS handshake, topic, ping and data verified');
});

test('oversized headlines and unknown helper errors are bounded without echoing upstream data', async () => {
  for (const [record,code] of [
    [{type:'announcement',title:'x'.repeat(8193),catalogId:1,catalogName:'News',publishDate:100},'CONTRACT_CHANGED'],
    [{type:'error',code:'remote text with fixture-signing-only'},'SOURCE_UNAVAILABLE'],
  ]) {
    const calls={input:'',kills:0};
    const adapter=createBinanceAnnouncementsConnector({spawnImpl:recordedSpawn([{type:'ready'},record],calls)});
    const stream=await adapter.openStream({channels:announcements,configuration:cfg});
    await assert.rejects(()=>stream.events.next(),e=>e.code===code && !e.message.includes('fixture-signing-only') && e.message.length<250);
    assert.equal(calls.kills,1);
  }
});
