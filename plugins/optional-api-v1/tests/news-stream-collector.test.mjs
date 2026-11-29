import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConnectorRegistry, digest } from '../packages/news-stream/src/connectors/registry.js';
import { CollectorController } from '../packages/news-stream/src/collector.js';
import { openNewsStore } from '../packages/news-stream/src/storage.js';
import { conditionalGet, checkedMcpTools, openSse, openWebSocket } from '../packages/news-stream/src/transport.js';
import { publicMetadata } from '../packages/news-stream/src/connectors/public-metadata.js';

const allow = {status:'allowed',basis:'Test entitlement.'};
const access = {collect:allow,readStored:allow,freeze:allow,useInModel:allow};
const sourceSpec = {connectorId:'fixture',label:'Test wire',configurationProfileId:null};
const channel = {label:'Selected stream',selector:{topic:'announcements'},state:'active'};
const channelRef = {id:'edition',revision:1};
const collectorSpec = {mode:'poll',poll:{intervalMs:25,maxBackoffMs:500},retention:{eventMs:100000,rawMs:50000,journalMs:60000},recovery:{backfillWhenSupported:false}};
const setup = (changes = {}) => ({action:'setup',operation_id:'setup 1',source_id:'wire',source_spec:sourceSpec,channel_id:'edition',channel_spec:channel,
  collector_id:'monitor',collector_spec:collectorSpec,auto_start:false,...changes});
const event = id => ({event:{providerEventId:id,title:'Fixture '+id,kind:'news',publishedAt:500},rawBytes:'wire '+id});
const backfillRequest = (id,changes = {}) => ({action:'backfill',operation_id:id,channel_refs:[channelRef],window:{startAt:100,endAt:900},
  resource_budget:{maxBytes:10000,maxPages:1,maxDurationMs:1000},...changes});

function adapter(methods = {}, description = {}) {
  return {describe:() => ({id:'fixture',version:'1',implementationState:'implemented',transports:['poll'],
    historyCapability:{supported:true,timeBases:['publishedAt']},revisionCapability:{supported:false},contentKinds:['news'],configurationProfiles:[],
    minPollIntervalMs:10,access,
    sourceInputSchema:{type:'object',required:['connectorId','label','configurationProfileId'],
      properties:{connectorId:{const:'fixture'},label:{type:'string'},configurationProfileId:{type:['string','null']}},additionalProperties:false},
    channelInputSchema:{type:'object',required:['topic'],properties:{topic:{type:'string',minLength:1}},additionalProperties:false},...description}),
    poll:async() => ({envelopes:[],nextCheckpoint:1}),
    backfillPage:async({cursor}) => ({envelopes:[event(cursor ? 'second':'first')],exhausted:Boolean(cursor),nextCursor:cursor ? null : 'page-2'}),
    ...methods};
}

function rig(t, {connector=adapter(), registry=new ConnectorRegistry(), store=openNewsStore(':memory:'), ...options} = {}) {
  if (connector) registry.register(connector);
  const controller = new CollectorController(store,{registry,requestTimeoutMs:250,leaseMs:300,...options});
  t.after(async() => {await controller.dispose();store.close();});
  return {controller,store,registry};
}

async function until(fn, timeout=1500) {
  const end = Date.now()+timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for fixture progress');
}
const ok = r => {assert.equal(r.status,'ok',JSON.stringify(r));return r.data;};
const code = r => r.errors[0]?.code;

test('a refused anonymous poll retries without revoking the source and disjoint windows leave durable evidence', async t => {
  let attempts=0;
  const connector=adapter({poll:async()=>{
    attempts++;
    if (attempts===1) throw Object.assign(new Error('Access refused'),{status:403});
    const id=attempts===2?'first':'second';
    return {envelopes:[event(id)],nextCheckpoint:id,windowGap:attempts===3,
      coverageEvidence:{itemCount:1,providerTotal:200,upstreamCursor:'public-page-2',terminalReason:'rolling_limit'}};
  }},publicMetadata({surface:'public_web',references:['https://example.org/feed']}));
  const {controller:c,store}=rig(t,{connector});
  c.activate();
  ok(await c.collect(setup({auto_start:true})));
  const gap=await until(()=>store.db.prepare("SELECT * FROM news_collection_gaps WHERE state='unknown'").get());
  assert.equal(gap.collector_id,'monitor');
  assert.equal(store.checkpoint('monitor'),'second');
  const live=ok(await c.collect({action:'read',collector_id:'monitor'})).runtime;
  assert.ok(live.blockers.some(issue=>issue.code==='HISTORY_UNAVAILABLE'));
  assert.equal(live.lastPageEvidence.providerTotal,200);
  assert.equal(live.lastPageEvidence.terminalReason,'rolling_limit');
  assert.equal(live.lastPageEvidence.cursorDigest,digest('public-page-2'));
  assert.ok(store.db.prepare("SELECT count(*) n FROM news_page_observations WHERE json_extract(evidence,'$.windowGap')=1").get().n===1);
  assert.equal(c.catalog.accessFor(channelRef).collect.status,'allowed');
});

test('preset rights can restrict a channel and cannot override an explicit source denial',async t=>{
  const connector=adapter({restrictChannelAccess:selector=>selector.topic==='private'?
    {useInModel:{status:'unknown',basis:'No grant for this edition.'}}:{useInModel:allow}});
  const {controller:c}=rig(t,{connector});
  const created=ok(await c.collect(setup()));
  const privateDef=ok(await c.collect({action:'channel_put',operation_id:'private',channel_id:'private',
    channel_spec:{...channel,sourceRef:created.source.ref,selector:{topic:'private'}}})).channel;
  assert.equal(c.catalog.accessFor(privateDef.ref).useInModel.status,'unknown');
  assert.throws(()=>c.catalog.resolveAccess([privateDef.ref],'useInModel'),{code:'PERMISSION_DENIED'});
  c.catalog.setAccess(created.source,{...access,useInModel:{status:'denied',basis:'Revoked at source.'}},{});
  assert.equal(c.catalog.accessFor(channelRef).useInModel.status,'denied');
  assert.equal(c.catalog.accessFor(privateDef.ref).useInModel.status,'denied');
});

test('the final accessible history page is committed before reporting a provider cap',async t=>{
  let calls=0;
  const connector=adapter({backfillPage:async()=>{
    calls++;
    return {envelopes:[event('last-accessible')],exhausted:false,nextCursor:{boundary:true},
      coverageEvidence:{itemCount:1,terminalReason:'provider_cap'}};
  }});
  const {controller:c,store}=rig(t,{connector});
  ok(await c.collect(setup()));
  const input=backfillRequest('bounded-history',{resource_budget:{maxPages:1,maxBytes:10000,maxDurationMs:1000}});
  const result=await c.collect(input);
  assert.equal(result.status,'partial');
  assert.equal(code(result),'HISTORY_UNAVAILABLE');
  assert.equal(result.data.insertedVersionCount,1);
  assert.equal(result.data.exhausted,false);
  assert.equal(result.data.resumeToken,null);
  assert.deepEqual(await c.collect(input),result);
  assert.equal(calls,1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM news_page_observations WHERE mode='backfill'").get().n,1);
});

test('empty discovery, dynamic schemas, pinned revisions, atomic setup and durable command receipts', async t => {
  const {controller:c,registry,store} = rig(t,{connector:null});
  assert.deepEqual(ok(c.discover({view:'connectors'})).items,[]);
  assert.equal(code(await c.collect(setup())), 'UNSUPPORTED_CONNECTOR');
  let probes=0;
  const unregister=registry.register(adapter({checkAccess:async()=>{probes++;return access;}}));
  assert.equal(ok(c.discover({view:'connectors',include_schemas:true})).items[0].channelInputSchema.additionalProperties,false);
  assert.equal(probes,0);
  const invalid=setup({channel_spec:{...channel,selector:{topic:123}}});
  assert.equal(code(await c.collect(invalid)),'INVALID_INPUT');
  assert.equal(ok(c.discover({view:'sources'})).items.length,0);
  const original=await c.collect(setup());
  const data=ok(original);
  assert.equal(data.collector.desiredState,'paused');
  assert.equal(data.runtime.observedState,'paused');
  assert.equal(probes,0);
  const changed=ok(await c.collect({action:'channel_put',operation_id:'edition 2',channel_id:'edition',expected_version:1,
    channel_spec:{...channel,sourceRef:data.source.ref,selector:{topic:'other'}}}));
  assert.equal(changed.channel.ref.revision,2);
  assert.deepEqual(changed.affectedCollectorRefs,[data.collector.ref]);
  assert.deepEqual(c.catalog.collector('monitor').spec.channelRefs,[channelRef]);
  assert.deepEqual(c.catalog.channel(channelRef).spec.selector,channel.selector);
  assert.equal(code(await c.collect({action:'channel_put',operation_id:'old CAS',channel_id:'edition',expected_version:1,channel_spec:changed.channel.spec})),'VERSION_CONFLICT');
  const again=new CollectorController(store,{registry});
  assert.deepEqual(await again.collect(setup()),original);
  assert.equal(code(await again.collect(setup({auto_start:true}))),'IDEMPOTENCY_CONFLICT');
  assert.equal(probes,0);
  unregister();
  assert.deepEqual(ok(c.discover({view:'connectors'})).items,[]);
});

test('secret references and known/unknown rights never turn a saved target into a successful read', async t => {
  const secret='private-fixture-56789';
  const cfg={};
  const p={id:'account',fieldIds:['wire.api_key']};
  let calls=0;
  const cdesc={configurationProfiles:[p],access:{...access,useInModel:{status:'unknown',basis:'Not included'}}};
  const {controller:c,store}=rig(t,{configuration:cfg,connector:adapter({
    checkAccess:async({configuration}) => {calls++;assert.equal(configuration['wire.api_key'],secret);return {...access,useInModel:{status:'denied',basis:secret}};}
  },cdesc)});
  c.activate();
  const accepted=ok(await c.collect(setup({auto_start:true,source_spec:{...sourceSpec,configurationProfileId:'account'}})));
  assert.equal(accepted.runtime.observedState,'auth_blocked');
  assert.equal(accepted.checks[0].fieldErrors[0].path,'wire.api_key');
  assert.equal(calls,0);
  assert.throws(()=>c.catalog.resolveAccess([channelRef],'useInModel'),{code:'PERMISSION_DENIED'});
  for (const selector of [{topic:'normal',apiKey:secret},{topic:'https://reader:'+secret+'@example.invalid/'},{topic:'https://example.invalid/?access_token='+secret}]) {
    const result=await c.collect({action:'channel_put',operation_id:'bad '+digest(selector),channel_id:'other',channel_spec:{...channel,sourceRef:accepted.source.ref,selector}});
    assert.equal(code(result),'INVALID_INPUT');
  }
  cfg['wire.api_key']=secret;
  await until(()=>calls && store.checkpoint('monitor') === 1);
  const items=ok(c.discover({view:'sources'})).items;
  assert.equal(items[0].access.useInModel.status,'denied');
  assert.ok(!JSON.stringify(items).includes(secret));
  for (const row of store.db.prepare('SELECT value FROM news_source_access UNION SELECT value FROM news_definitions UNION SELECT result AS value FROM news_control_receipts').all()) {
    assert.ok(!row.value.includes(secret));
  }
});

test('catalog and collector cursors preserve selection, reject tampering and detect revision changes', async t => {
  const {controller:c}=rig(t);
  const d=ok(await c.collect(setup()));
  for (const id of ['edition2','edition3']) ok(await c.collect({action:'channel_put',operation_id:id,channel_id:id,channel_spec:{...channel,sourceRef:d.source.ref}}));
  const first=ok(c.discover({view:'channels',ids:['edition','edition3'],page_size:1}));
  assert.deepEqual(first.items.map(i=>i.ref.id),['edition']);
  assert.deepEqual(ok(c.discover({cursor:first.nextCursor,page_size:10})).items.map(i=>i.ref.id),['edition3']);
  assert.equal(code(c.discover({view:'sources',cursor:first.nextCursor})),'CURSOR_MISMATCH');
  assert.equal(code(c.discover({cursor:first.nextCursor+'z'})),'CURSOR_MISMATCH');
  assert.equal(code(c.discover({cursor:first.nextCursor,ids:['edition2']})),'INVALID_INPUT');
  const two=ok(await c.collect({action:'create',operation_id:'c2',auto_start:false,spec:d.collector.spec}));
  const list=ok(await c.collect({action:'list',desired_state:'paused',page_size:1}));
  assert.equal(ok(await c.collect({action:'list',cursor:list.nextCursor})).items.length,1);
  ok(await c.collect({action:'set_state',operation_id:'retire',collector_id:two.collector.ref.id,desired_state:'retired'}));
  assert.equal(code(c.discover({cursor:first.nextCursor})),'CURSOR_MISMATCH');
  assert.equal(code(await c.collect({action:'set_state',operation_id:'revive',collector_id:two.collector.ref.id,desired_state:'running'})),'VERSION_CONFLICT');
});

test('finite history budgets resume once across operations, keep receipts and isolate live checkpoints', async t => {
  const {controller:c,store}=rig(t);
  ok(await c.collect(setup()));
  const first=await c.collect(backfillRequest('first'));
  assert.equal(first.status,'partial',JSON.stringify(first));
  assert.deepEqual([first.data.readCount,first.data.insertedVersionCount,first.data.budgetUsed.pages],[1,1,1]);
  assert.equal(first.data.exhausted,false);
  assert.deepEqual(await c.collect(backfillRequest('first')),first);
  const resumed=backfillRequest('second',{resume_token:first.data.resumeToken});
  assert.equal(code(await c.collect({...resumed,operation_id:'wrong',window:{startAt:101,endAt:900}})),'CURSOR_MISMATCH');
  const final=ok(await c.collect(resumed));
  assert.equal(final.exhausted,true);
  assert.equal(final.resumeToken,null);
  assert.equal(final.insertedVersionCount,1);
  assert.equal(code(await c.collect({...resumed,operation_id:'fork'})),'CURSOR_MISMATCH');
  assert.equal(code(await c.collect(backfillRequest('otherBasis',{time_basis:'sourceUpdatedAt'}))),'HISTORY_UNAVAILABLE');
  assert.equal(store.checkpoint('monitor'),null);
  assert.equal(store.barrier().seq,'2');
  const small=await c.collect(backfillRequest('too-small',{resource_budget:{maxBytes:1,maxPages:2,maxDurationMs:1000}}));
  assert.equal(small.status,'partial');
  assert.equal(small.data.readCount,0);
  assert.ok(small.data.resumeToken);
});
test('pausing fences an in-flight write, acknowledges only durable work and restarts from the committed cursor', async t => {
  const acks=[];
  const cursors=[];
  let respond;
  const data=adapter({
    poll:async({checkpoint}) => {
      cursors.push(checkpoint);
      if (cursors.length===1) return {envelopes:[event('a')],nextCheckpoint:'committed',checkpointAt:Date.now()-50};
      if (cursors.length===2) return new Promise(r => {respond=r;});
      return {envelopes:[],nextCheckpoint:'next'};
    },
    acknowledge:async({checkpoint}) => {assert.equal(store.checkpoint('monitor'),checkpoint);acks.push(checkpoint);}
  });
  const {controller:c,store}=rig(t,{connector:data});
  c.activate();
  ok(await c.collect(setup({auto_start:true})));
  await until(()=>respond);
  assert.deepEqual(acks,['committed']);
  ok(await c.collect({action:'set_state',operation_id:'pause',collector_id:'monitor',desired_state:'paused'}));
  respond({envelopes:[event('late')],nextCheckpoint:'stale'});
  await delay(15);
  assert.equal(store.barrier().seq,'1');
  assert.equal(store.checkpoint('monitor'),'committed');
  assert.deepEqual(acks,['committed']);
  ok(await c.collect({action:'set_state',operation_id:'resume',collector_id:'monitor',desired_state:'running'}));
  await until(()=>store.checkpoint('monitor')==='next');
  assert.deepEqual(cursors.slice(0,3),[null,'committed','committed']);
  const metrics=ok(await c.collect({action:'read',collector_id:'monitor'})).runtime.metrics;
  assert.ok(metrics.databaseBytes>0 && metrics.requests>=4 && metrics.successfulRequests>=3);
  assert.equal(metrics.insertedVersionCount,1);
  assert.ok(metrics.checkpointLagMs>=50);
});

test('a second resident can take over an expired lease while the old owner is awaiting durable storage', async t => {
  const root=mkdtempSync(join(tmpdir(),'news-controller-owner-'));
  let now=2000;
  const registry=new ConnectorRegistry();
  let poll=0;
  registry.register(adapter({poll:async()=>({envelopes:[event(++poll===1?'stale':'fresh')],nextCheckpoint:poll})}));
  const a=openNewsStore(root,{clock:()=>now});
  const b=openNewsStore(root,{clock:()=>now});
  const opts={registry,clock:()=>now,leaseMs:90};
  const first=new CollectorController(a,opts);
  const second=new CollectorController(b,opts);
  let unblock,oldStarted=false;
  const ingest=a.ingestBatch;
  a.ingestBatch=async input=>{oldStarted=true;await new Promise(r=>{unblock=r;});return ingest(input);};
  t.after(async()=>{
    unblock?.(); await Promise.all([first.dispose(),second.dispose()]);a.close();b.close();
    rmSync(root,{recursive:true,force:true});
  });
  first.activate();
  ok(await first.collect(setup({auto_start:true})));
  await until(()=>oldStarted);
  assert.equal(second.activate().restoredCollectorCount,0);
  clearInterval(first.heartbeat);
  now+=1000;
  assert.equal(second.reconcile(),1);
  await until(()=>b.checkpoint('monitor')===2);
  unblock();
  await delay(15);
  const rows=b.db.prepare('SELECT payload FROM news_events').all();
  assert.deepEqual(rows.map(r=>JSON.parse(r.payload).eventId),['fresh']);
  const r=ok(await second.collect({action:'read',collector_id:'monitor'})).runtime;
  assert.equal(r.ownerEpoch,2);
});

test('an uncommitted malformed batch retries at the same checkpoint and records the rejection', async t => {
  const cursors=[],acks=[];
  const data=adapter({poll:async({checkpoint})=>{
    cursors.push(checkpoint);
    return {nextCheckpoint:'safe',envelopes:cursors.length===1?[event('valid'),{event:{title:null,kind:'news'}}]:[event('valid'),event('fixed')]};
  },acknowledge:async({checkpoint})=>{acks.push(checkpoint);}});
  const {controller:c,store}=rig(t,{connector:data});
  c.activate();ok(await c.collect(setup({auto_start:true})));
  await until(()=>c.recorded('monitor').blockers.some(e=>e.code==='INVALID_EVENT'));
  assert.equal(store.barrier().seq,'0');
  assert.deepEqual(acks,[]);
  await until(()=>store.checkpoint('monitor')==='safe');
  assert.deepEqual(cursors.slice(0,2),[null,null]);
  const r=ok(await c.collect({action:'read',collector_id:'monitor'})).runtime;
  assert.equal(r.metrics.rejectedBatches,1);
  assert.equal(r.metrics.insertedVersionCount,2);
});

test('history cancellation is finite, visible by host Run ID, and independent from live pause', async t => {
  let release;
  const data=adapter({backfillPage:async()=>new Promise(r=>{release=r;})});
  const {controller:c,store}=rig(t,{connector:data});
  ok(await c.collect(setup()));
  const stop=new AbortController();
  const request=backfillRequest('slow');
  const first=c.collect(request,stop.signal,{run:{id:'host-r1'}});
  const duplicate=c.collect(request);
  await until(()=>release);
  assert.deepEqual(ok(await c.collect({action:'read',collector_id:'monitor'})).activeBackfillRuns,['host-r1']);
  const paused=ok(await c.collect({action:'set_state',operation_id:'pause-independent',collector_id:'monitor',desired_state:'paused'}));
  assert.deepEqual(paused.activeBackfillRuns,['host-r1']);
  stop.abort();
  const end=await first;
  assert.equal(end.status,'partial');
  assert.equal(code(end),'CANCELLED');
  assert.ok(end.data.resumeToken);
  assert.deepEqual(await duplicate,end);
  release({envelopes:[event('late')],nextCursor:null,exhausted:true});
  assert.equal(store.barrier().seq,'0');
  assert.deepEqual(ok(await c.collect({action:'read',collector_id:'monitor'})).activeBackfillRuns,[]);
});

test('a shared 429 delays live and manual history together without issuing another request', async t => {
  let live=0,history=0;
  let now=10000;
  const data=adapter({poll:async()=>{live++;throw Object.assign(new Error('private remote body'),{status:429,retryAfterMs:3500});},
    backfillPage:async()=>{history++;return {envelopes:[],exhausted:true};}});
  const {controller:c}=rig(t,{connector:data,clock:()=>now});
  c.activate();ok(await c.collect(setup({auto_start:true})));
  await until(()=>c.recorded('monitor').observedState==='backing_off');
  const runtime=ok(await c.collect({action:'read',collector_id:'monitor'})).runtime;
  assert.equal(runtime.nextAttemptAt,13500);
  assert.equal(runtime.metrics.rateLimitedCount,1);
  assert.equal(runtime.metrics.failedRequests,1);
  assert.equal(live,1);
  const result=await c.collect(backfillRequest('during quota'));
  assert.equal(result.status,'partial');
  assert.equal(code(result),'RATE_LIMITED');
  assert.ok(!JSON.stringify(result).includes('private remote body'));
  assert.equal(history,0);
  now+=4000;
  assert.equal(ok(await c.collect(backfillRequest('after wait',{resume_token:result.data.resumeToken}))).exhausted,true);
  assert.equal(history,1);
});

test('transport uses conditional headers, accepts a 304 and checks authenticated MCP schemas', async () => {
  let seen;
  const options={url:'https://fixture.invalid/docs',allowedOrigins:['https://fixture.invalid'],checkpoint:{etag:'wire-v1'},fetchImpl:async(url,request)=>{
    seen=request;return new Response(null,{status:304});
  }};
  const result=await conditionalGet(options);
  assert.equal(result.notModified,true);
  assert.equal(seen.headers.get('If-None-Match'),'wire-v1');
  assert.equal(seen.redirect,'error');
  await assert.rejects(conditionalGet({...options,url:'https://other.invalid/'}),{code:'PERMISSION_DENIED'});
  await assert.rejects(conditionalGet({...options,fetchImpl:async()=>new Response('oversize'),maxBytes:2}),{code:'RESOURCE_BUDGET'});
  await assert.rejects(conditionalGet({...options,fetchImpl:async()=>new Response('',{status:429,headers:{'retry-after':'3'}})}),
    e=>e.code==='RATE_LIMITED' && e.retryAfterMs===3000);
  const tools=[{name:'read',inputSchema:{type:'object'}}];
  const expected=digest([{...tools[0],outputSchema:null}]);
  assert.equal(checkedMcpTools(tools,['read'],expected)[0].name,'read');
  assert.throws(()=>checkedMcpTools([{...tools[0],inputSchema:{type:'string'}}],['read'],expected),{code:'CONTRACT_CHANGED'});
});
test('quota hints proactively space requests before a 429 and survive a new controller instance', async t => {
  const now=2000;
  const data=adapter({poll:async()=>({envelopes:[],nextCheckpoint:1,rateLimit:{remaining:1,resetAt:now+4000}})});
  const {controller:c,store,registry}=rig(t,{connector:data,clock:()=>now});
  c.activate();ok(await c.collect(setup({auto_start:true})));
  await until(()=>c.recorded('monitor').effectiveIntervalMs===2000);
  assert.equal(ok(await c.collect({action:'read',collector_id:'monitor'})).runtime.metrics.failedRequests,0);
  const second=new CollectorController(store,{registry,clock:()=>now});
  const previous=await second.collect(backfillRequest('check same quota'));
  assert.equal(code(previous),'RATE_LIMITED');
  assert.equal(previous.data.readCount,0);
});

test('a slow history replay does not delay reconnected push events, dispose closes the session', async t => {
  const cursors=[];
  let closed=0,recovery=0,releaseStream;
  const data=adapter({
    openStream:async({checkpoint})=>{
      cursors.push(checkpoint);
      const index=cursors.length;
      let step=0;
      return {events:{[Symbol.asyncIterator](){return this;},async next(){
        step++;
        if (step===1) return {value:{...event('push-'+index),upstreamCursor:'push-'+index}};
        if (index===1) {await delay(12);throw new Error('disconnect');}
        if (step===2) return {value:{type:'heartbeat'}};
        return new Promise(r=>{releaseStream=r;});
      }},close(){closed++;releaseStream?.({done:true});}};
    },
    backfillPage:async()=>{recovery++;return new Promise(()=>{});}
  },{transports:['push'],heartbeatTimeoutMs:5000});
  const {controller:c,store}=rig(t,{connector:data,requestTimeoutMs:250});
  c.activate();
  ok(await c.collect(setup({auto_start:true,collector_spec:{...collectorSpec,mode:'push',poll:null,recovery:{backfillWhenSupported:true}}})));
  await until(()=>store.checkpoint('monitor')==='push-2' && recovery>0,3500);
  assert.equal(store.barrier().seq,'2');
  assert.deepEqual(cursors.slice(0,2),[null,'push-1']);
  const r=ok(await c.collect({action:'read',collector_id:'monitor'})).runtime;
  assert.ok(r.metrics.reconnectCount>=1 && r.heartbeatAt!=null);
  assert.equal(r.metrics.recoveryPages,0);
  await c.dispose();
  assert.equal(closed,2);
});

test('retention changes respect active lookback and expire a shared event only after both channel policies allow it', async t => {
  let now=10000,lookback=70;
  let shared;
  const data=adapter({poll:async({channels})=>({nextCheckpoint:1,envelopes:[{...event('shared'),channelRefs:channels.map(c=>c.ref)}]})});
  const store=openNewsStore(':memory:',{clock:()=>now});
  const {controller:c}=rig(t,{store,connector:data,clock:()=>now,bindingUsage:refs=>({count:refs.some(r=>r.id==='edition')&&lookback ? 1 : 0,
    maxLookbackMs:refs.some(r=>r.id==='edition') ? lookback : 0})});
  const init=ok(await c.collect(setup({collector_spec:{...collectorSpec,retention:{eventMs:100,rawMs:100,journalMs:100}}})));
  assert.equal(code(await c.collect({action:'update',operation_id:'break lookback',collector_id:'monitor',spec:{...init.collector.spec,
    retention:{eventMs:30,rawMs:100,journalMs:100}}})),'RETENTION_CONFLICT');
  lookback=0;
  const ch2=ok(await c.collect({action:'channel_put',operation_id:'two',channel_id:'two',channel_spec:{...channel,sourceRef:init.source.ref}})).channel;
  shared=ok(await c.collect({action:'create',operation_id:'shared',auto_start:true,spec:{...collectorSpec,
    channelRefs:[channelRef,ch2.ref],retention:{eventMs:50,rawMs:50,journalMs:50}}})).collector;
  c.activate();
  await until(()=>store.checkpoint(shared.ref.id)===1);
  ok(await c.collect({action:'set_state',operation_id:'stop shared',collector_id:shared.ref.id,desired_state:'paused'}));
  now+=60;c.prune();
  assert.ok(store.historyRange(ch2.ref));
  now+=41;c.prune();
  assert.equal(store.historyRange(ch2.ref),null);
});
test('SSE parses split UTF-8 and CRLF, forwards comments as heartbeats and resumes from the committed ID', async () => {
  const wire=Buffer.from('\uFEFF: ok\r\nid: e1\r\nevent: alert\r\nretry: 123\r\ndata: 你\r\ndata: 好\r\n\r\ndata: incomplete','utf8');
  let seen;
  const feed=await openSse({url:'https://fixture.invalid/live',allowedOrigins:['https://fixture.invalid'],lastEventId:'last',
    decode:frame=>frame,fetchImpl:async(_url,request)=>{
      seen=request;
      const body=new ReadableStream({start(controller){
        for(const byte of wire) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      }});
      return new Response(body,{headers:{'content-type':'text/event-stream; charset=utf-8'}});
    }});
  const items=[];
  for await(const frame of feed.events)items.push(frame);
  assert.equal(seen.headers.get('last-event-id'),'last');
  assert.deepEqual(items,[{type:'heartbeat'},{data:'你\n好',event:'alert',id:'e1',retryMs:123}]);
  await feed.close();
});

test('WebSocket buffers bounded frames, delivers decoded traffic and releases socket listeners on overflow', async () => {
  let socket,closes=0,heartbeat=0;
  class Socket extends EventTarget {
    readyState=0;
    constructor() {super();socket=this;queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
    close(){closes++;this.readyState=3;this.dispatchEvent(new Event('close'));}
    emit(data){this.dispatchEvent(new MessageEvent('message',{data}));}
  }
  const output=await openWebSocket({url:'wss://fixture.invalid/live',allowedOrigins:['wss://fixture.invalid'],Socket,
    maxPending:1,maxFrameBytes:16,maxBufferedBytes:16,heartbeatIntervalMs:5,heartbeat:()=>heartbeat++,decode:s=>({data:s})});
  await until(()=>heartbeat>0);
  socket.emit('first');
  assert.deepEqual((await output.events.next()).value,{data:'first'});
  socket.emit('two');socket.emit('three');
  await assert.rejects(output.events.next(),{code:'SUBSCRIPTION_OVERFLOW'});
  output.close();
  assert.equal(closes,1);
});




