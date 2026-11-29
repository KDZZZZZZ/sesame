import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync,writeFileSync,rmSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import test from 'node:test';
import { publicRssFetch,customRssUrl,publicAddress } from '../packages/news-stream/src/connectors/public-rss-url.js';
import { parseNewsFeed } from '../packages/news-stream/src/parse-feed.js';
import {createFredObservationsConnector} from '../packages/news-stream/src/connectors/fred-observations.js';
import {createFmpStockNewsConnector} from '../packages/news-stream/src/connectors/fmp-stock-news.js';
import {createSecEdgarConnector} from '../packages/news-stream/src/connectors/sec-edgar.js';
import {createRedditConnector} from '../packages/news-stream/src/connectors/reddit-posts.js';
import {ConnectorRegistry} from '../packages/news-stream/src/connectors/registry.js';
import {loadDeclaredConnectors} from '../packages/news-stream/src/connectors/installed.js';
import {verifyConnector} from '../packages/news-stream/scripts/verify-connector.mjs';
import {fetchNews} from '../packages/news-stream/src/on-demand.js';
import {CollectorController} from '../packages/news-stream/src/collector.js';
import {openNewsStore} from '../packages/news-stream/src/storage.js';
import {createWindows} from '../packages/news-stream/src/window.js';
import {newsConsumer} from '../packages/news-stream/src/feed.js';

const ref={id:'ch',revision:1},sourceRef={id:'src',revision:1};
const input=(selector,configuration={})=>({source:{ref:sourceRef},channels:[{ref,spec:{selector}}],configuration,query:{},budget:{maxDurationMs:2000,maxBytes:65536}});
const toolSetup=(connectorId,configurationProfileId,selector)=>({action:'setup',operation_id:'setup',source_id:sourceRef.id,
  source_spec:{label:connectorId,connectorId,configurationProfileId},channel_id:ref.id,channel_spec:{label:'channel',state:'active',selector},auto_start:false});
const ingest=(store,envelopes)=>store.ingestBatch({envelopes,sourceRef,channelRefs:[ref],collectorId:'collector',ingestMode:'live',fence:()=>true});
const start=store=>({...store.barrier(),seq:'0'});

test('custom HTTPS uses one public DNS result and strips callers’ headers; refused destinations and redirects never receive a follow-up connection',async()=>{
  for(const host of ['127.0.0.1','169.254.169.254','192.168.0.1','[::1]','[::ffff:127.0.0.1]','example.local','localhost']) assert.throws(()=>customRssUrl('https://'+host+'/rss'),{code:'INVALID_INPUT'});
  for(const url of ['http://example.com','https://a:b@feed.example.com/f','https://feed.example.com/?access_token=private']) assert.throws(()=>customRssUrl(url));
  assert.equal(publicAddress('2606:4700:4700::1111'),true);
  assert.equal(publicAddress('2001:db8::123'),false);
  const name='https://feed.example.com/news.xml';
  let sends=0,resolutions=0,status=200;
  const send=(url,opts,reply)=>{
    sends++;
    assert.equal(url.hostname,'feed.example.com');
    assert.equal(opts.rejectUnauthorized,true);
    assert.deepEqual(opts.headers,{accept:'application/xml'});
    opts.lookup(url.hostname,{},(err,ip,family)=>{assert.equal(err,null);assert.equal(ip,'1.1.1.1');assert.equal(family,4);});
    const request=new EventEmitter();request.end=()=>{
      const response=Readable.from([Buffer.from('<rss/>')]);response.statusCode=status;response.headers={location:'https://redirect.invalid/'};reply(response);
    };return request;
  };
  const safe=publicRssFetch({resolve:async()=>{resolutions++;return [{address:'1.1.1.1',family:4}];},send});
  const headers=new Headers({Accept:'application/xml',Authorization:'private',Cookie:'private'});
  assert.equal(await (await safe(name,{headers})).text(),'<rss/>');
  status=302;await assert.rejects(safe(name,{headers}),{code:'PERMISSION_DENIED'});
  assert.equal(sends,2);assert.equal(resolutions,2);
  await assert.rejects(publicRssFetch({resolve:async()=>[{address:'1.1.1.1',family:4},{address:'10.0.0.5',family:4}],send})(name),{code:'PERMISSION_DENIED'});
  assert.equal(sends,2);
});

test('legacy RSS and Atom snapshots preserve the total, original dates, links, Unicode snippet length, and artifact provenance',async()=>{
  const xml='<rss><channel><title>Title</title><item><title>&lt;i&gt;A&lt;/i&gt;</title><link>relative</link><guid>g</guid><pubDate>old date</pubDate><description><![CDATA[<b>'+ '😀'.repeat(302)+'</b>]]></description></item><item/></channel></rss>';
  const parsed=await parseNewsFeed({},{xml_content:xml,max_entries:1});
  assert.equal(parsed.entry_count,2);assert.deepEqual(parsed.entries,[{title:'A',link:'relative',published:'old date',id:'g',content_snippet:'😀'.repeat(300)}]);
  const atom=await parseNewsFeed({},{file_path:'sample.atom',max_entries:3});
  assert.equal(atom.format,'atom');assert.equal(atom.feed_title,'Release notes from trafilatura');assert.equal(atom.entry_count,10);assert.equal(atom.entries.length,3);
  assert.equal(atom.entries[0].title,'trafilatura-2.3.0');assert.equal(atom.entries[0].content_snippet.startsWith('Major changes: Downloads and decompression overhaul'),true);
  const ref={kind:'data',id:'snapshot',revision:'r1',digest:'sha256:'+'0'.repeat(64),schemaVersion:'1.0.0'};
  const bytes=Buffer.from(xml),provider='https://feeds.example.org/rss';
  const host={resources:{read:async(_ref,args)=>args.part==='manifest'?{content:{format:'json-rows',raw:{path:'raw.xml'},provenance:{provider}}}:
    {total:bytes.length,offset:0,length:bytes.length,content:bytes.toString('base64')}}};
  const from=await parseNewsFeed(host,{source_ref:ref});
  assert.equal(from.source,provider);assert.deepEqual(from.source_ref,ref);
  await assert.rejects(parseNewsFeed({},{file_path:'../package.json'}),{code:'INVALID_INPUT'});
  await assert.rejects(parseNewsFeed({},{xml_content:'<!DOCTYPE foo><rss/>'}),{code:'CONTRACT_CHANGED'});
});

test('FRED preserves vintage boundaries and missing values, FMP keeps attributed index fields, SEC resolves ticker then retains filed metadata and history limitations',async()=>{
  const v={kind:'fred.observations',seriesId:'GDP',realtime_start:'2024-01-01',realtime_end:'2024-12-31'};
  const f=createFredObservationsConnector(async url=>{
    assert.equal(url.searchParams.get('realtime_start'),v.realtime_start);assert.equal(url.searchParams.get('offset'),'2');
    return Response.json({count:5,offset:2,observations:[{date:'2023-01-01',realtime_start:'2024-03-01',realtime_end:'2024-05-31',value:'.'}]});
  });
  const fr=await f.onDemandFetch({...input(v,{fred_api_key:'fixture-key'}),query:{offset:2,limit:1}});
  assert.equal(fr.envelopes[0].event.providerEventId,'GDP:2023-01-01:2024-03-01');assert.equal(fr.envelopes[0].event.structuredFacts[2].numericValue,null);
  assert.equal(fr.coverageEvidence.providerTotal,5);assert.equal(fr.coverageEvidence.terminalReason,'provider_cap');
  await assert.rejects(f.poll(input({...v,realtime_start:'2024-02-30'},{fred_api_key:'f'})),{code:'INVALID_INPUT'});
  const m=createFmpStockNewsConnector(async url=>{assert.equal(url.pathname,'/stable/news/stock');return Response.json([{symbol:'AAPL',publisher:'Wire',title:'Filing',url:'https://publisher.example/a',text:'paid content',publishedDate:'2026-01-05 09:30:00'}]);});
  const fm=(await m.poll(input({kind:'fmp.stock_news',symbol:'AAPL'},{fmp_api_key:'private'}))).envelopes[0];
  assert.equal(fm.event.publishedAt,null);assert.equal(fm.event.sourceTime.raw,'2026-01-05 09:30:00');assert.equal(fm.event.publisher.name,'Wire');assert.doesNotMatch(JSON.stringify(fm),/paid content|private/);
  const paths=[];
  const sec=createSecEdgarConnector(async url=>{
    paths.push(url.href);
    if(url.host==='www.sec.gov') return Response.json({0:{ticker:'AAPL',cik_str:320193}});
    return Response.json({cik:320193,name:'Apple Inc.',tickers:['AAPL'],exchanges:['Nasdaq'],filings:{files:[{name:'older.json'}],recent:{
      accessionNumber:['0000320193-25-000001'],filingDate:['2025-02-01'],acceptanceDateTime:['2025-02-01T16:00:00.000Z'],form:['8-K'],primaryDocument:['apple.htm'],reportDate:['2025-01-31'],fileNumber:['001-00001']}}});
  });
  const sc=await sec.poll(input({kind:'sec.submissions',ticker:'AAPL'},{sec_user_agent:'Sesame contact@example.org'}));
  assert.equal(paths.length,2);assert.match(paths[1],/CIK0000320193\.json$/);assert.equal(sc.coverageEvidence.terminalReason,'provider_cap');
  assert.ok(sc.envelopes[0].event.structuredFacts.some(x=>x.name==='reportDate'&&x.rawValue==='2025-01-31'));
  await sec.poll(input({kind:'sec.submissions',ticker:'AAPL'},{sec_user_agent:'Sesame contact@example.org'}));assert.equal(paths.length,3);
});

test('an installed file plus manifest entry delivers idempotent on-demand observations at actual local availability',async t=>{
  const root=mkdtempSync(join(tmpdir(),'news-dynamic-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const template=createFredObservationsConnector(()=>{}).describe();
  const d={...template,id:'fixture-news',configurationProfiles:[],sourceInputSchema:{type:'object'},onDemandCapability:{supported:true,inputSchema:{type:'object',additionalProperties:false}}};
  const path=join(root,'fixture.js');
  writeFileSync(path,"export const connector={describe:()=>("+JSON.stringify(d)+"),poll:async()=>({envelopes:[]}),async onDemandFetch(){return {envelopes:[{event:{providerEventId:'id',kind:'news',title:'observed'}}]}}};");
  const registry=new ConnectorRegistry();await loadDeclaredConnectors(registry,['fixture.js'],pathToFileURL(root+'/'));
  assert.equal(verifyConnector(registry.get('fixture-news').adapter).onDemand,true);
  let now=1700000000000;
  const store=openNewsStore(':memory:',{clock:()=>now});t.after(()=>store.close());
  const controller=new CollectorController(store,{clock:()=>now,registry});t.after(()=>controller.dispose());
  const setup=await controller.collect(toolSetup('fixture-news',null,{kind:'fred.observations',seriesId:'A'}));
  assert.equal(setup.status,'ok',JSON.stringify(setup));
  const req={operation_id:'read',channel_ref:ref};
  const first=await fetchNews(controller,req);assert.equal(first.status,'ok',JSON.stringify(first));assert.equal(first.data.insertedVersionCount,1);
  assert.deepEqual(await fetchNews(controller,req),first);
  assert.equal((await fetchNews(controller,{...req,operation_id:'another'})).errors[0].code,'RATE_LIMITED');
  assert.equal(store.scanJournal(start(store))[0].availableAt,now);
  const updated=await controller.collect({action:'channel_put',operation_id:'update label',channel_id:ref.id,expected_version:1,channel_spec:{...setup.data.channel.spec,label:'new label'}});
  assert.equal(updated.status,'ok',JSON.stringify(updated));
  const pinned=controller.discover({view:'channels',channel_refs:[ref],include_health:true});
  assert.deepEqual(pinned.data.items[0].ref,ref);assert.equal(pinned.data.items[0].spec.label,'channel');assert.ok(pinned.data.items[0].health);
  assert.equal(controller.discover({view:'channels',ids:[ref.id]}).data.items[0].ref.revision,2);
  for (const provenance of [{caller:{pluginId:'sesame/active-trading'}},{caller:{pluginId:'host'},agent:{pluginId:'sesame/investment-research'}},{caller:{pluginId:'host'},chain:[{pluginId:'sesame/investment-research'}]}]) assert.equal(newsConsumer({provenance}).purpose,'useInModel');
});

test('Reddit rechecks retained ids, erases old revisions and payloads before replay, prevents resurrection and denies immutable or model use',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'news-erase-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=1700000000000, listingRows=[{kind:'t3',data:{name:'t3_abc',subreddit:'stocks',title:'private headline',created_utc:100,author:'user',selftext:'private body'}}],calls=0;
  const adapter=createRedditConnector({fetchImpl:async url=>{calls++;assert.equal(url.protocol,'https:');if(calls===2) assert.equal(url.pathname,'/api/info');return Response.json({kind:'Listing',data:{children:listingRows}});}});
  const registry=new ConnectorRegistry();registry.register(adapter);
  let store=openNewsStore(dir,{clock:()=>now});
  const controller=new CollectorController(store,{registry,clock:()=>now,configuration:{reddit_access_token:'fixture',reddit_user_agent:'Sesame fixture'}});
  const sel={kind:'reddit.new',subreddit:'stocks'};
  await controller.collect(toolSetup('reddit-posts','reddit_oauth',sel));
  assert.throws(()=>controller.catalog.resolveAccess([ref],'freeze'),{code:'PERMISSION_DENIED'});
  assert.throws(()=>controller.catalog.resolveAccess([ref],'useInModel'),{code:'PERMISSION_DENIED'});
  const args=input(sel,{reddit_access_token:'fixture',reddit_user_agent:'Sesame fixture'}),first=await adapter.poll(args);
  await ingest(store,first.envelopes);const held=store.scanJournal(start(store))[0];assert.equal(held.title,'private headline');
  listingRows=[];now+=100;
  const removed=await adapter.poll({...args,checkpoint:first.nextCheckpoint,retainedIds:store.auditCandidates(sourceRef,ref)});
  await ingest(store,removed.envelopes);
  assert.equal(store.projectEvent(held).title,'');assert.equal(store.scanJournal(start(store)).length,2);
  assert.ok(store.scanJournal(start(store)).every(e=>e.erasure.reason==='no_longer_available' && !e.sourceUrl && !e.title));
  assert.equal((await ingest(store,first.envelopes)).insertedVersionCount,0);
  await controller.dispose();store.close();store=openNewsStore(dir,{clock:()=>now});
  assert.ok(store.scanJournal(start(store)).every(e=>e.changeKind==='retracted' && !e.title));
  const extra={...first.envelopes[0],event:{...first.envelopes[0].event,providerEventId:'t3_def'}};
  await ingest(store,[extra]);store.close();now+=49*3600000;
  store=openNewsStore(dir,{clock:()=>now});assert.equal(store.scanJournal(start(store)).at(-1).erasure.reason,'verification_expired');store.close();
  assert.equal(readFileSync(join(dir,'news.sqlite3')).includes(Buffer.from('private headline')),false);
});

test('frozen receipts report later revisions only to a reader, preserve the recorded artifact, and recover older membership from its exact bytes',async t=>{
  let now=100;
  const dirs=new Map(),published=new Map();
  const host={resources:{async create(input,{operationId}){const ref={id:operationId,version:1};if(input.kind==='directory') dirs.set(ref.id,new Map());
    else dirs.get(input.parent.id).set(input.name,Buffer.from(input.source.content,input.source.encoding));return ref;},
    async publish(root,manifest,{operationId}){const ref={id:operationId,revision:'1',digest:'sha256:'+'0'.repeat(64),kind:manifest.kind,schemaVersion:manifest.schemaVersion};
      published.set(ref.id,dirs.get(root.id));return {ref};},
    async read(ref,{entry,offset,length}) {const all=published.get(ref.id).get(entry),bytes=all.subarray(offset,offset+length);
      return {content:bytes.toString('base64'),offset,total:all.length,length:bytes.length};}}};
  const store=openNewsStore(':memory:',{host,clock:()=>now});t.after(()=>store.close());
  const windows=createWindows(store,{host,authorize:()=>true});
  await ingest(store,[{event:{providerEventId:'article',kind:'news',title:'Entry'}}]);
  const req={action:'freeze',operation_id:'first',request:{channelRefs:[ref],window:{startAt:0,endAt:100},representation:'provider_payload'}};
  const human={scopeId:'reader',purpose:'readStored'}, model={scopeId:'strategy',purpose:'useInModel'};
  const first=await windows.query(req,null,human);assert.equal(first.status,'ok',JSON.stringify(first));assert.deepEqual(first.data.revisionNotices.items,[]);
  const frozen=published.get(first.data.windowRef.id).get('window.json').toString();
  now=200;
  await ingest(store,[{event:{providerEventId:'article',kind:'news',title:'Correction'}}]);
  const second=await windows.query(req,null,human);assert.deepEqual(second.data.windowRef,first.data.windowRef);
  assert.deepEqual(second.data.revisionNotices.items,[{sourceId:'src',eventId:'article',frozenRevision:1,revision:2,changeKind:'updated',availableAt:200}]);
  assert.equal(published.get(first.data.windowRef.id).get('window.json').toString(),frozen);
  store.db.exec('DELETE FROM news_freeze_refs; DELETE FROM news_freeze_ref_sets;');
  assert.deepEqual((await windows.query(req,null,human)).data.revisionNotices,second.data.revisionNotices);
  const asof=await windows.query(req,null,model);assert.equal(asof.status,'ok',JSON.stringify(asof));assert.equal(asof.data.revisionNotices,undefined);
});
