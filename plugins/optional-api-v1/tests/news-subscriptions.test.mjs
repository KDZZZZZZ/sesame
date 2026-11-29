import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openNewsStore} from '../packages/news-stream/src/storage.js';
import {NewsSubscriptions} from '../packages/news-stream/src/subscriptions.js';
import {CollectorController} from '../packages/news-stream/src/collector.js';
import {ConnectorRegistry} from '../packages/news-stream/src/connectors/registry.js';

test('overlapping channels share a receipt only inside one durable consumer, and acknowledge only a persisted result',async t=>{
  let now=1000,store,service,controller;const path=mkdtempSync(join(tmpdir(),'sesame-news-inbox-'));
  const a={id:'a',revision:1},b={id:'b',revision:1},scope={ownerSessionId:'owner'};
  const catalog={resolveAccess(){},covering(){return [];}};
  function open(){store=openNewsStore(path,{clock:()=>now});controller=new CollectorController(store,{registry:new ConnectorRegistry()});
    service=new NewsSubscriptions({store,catalog});}
  open();t.after(async()=>{await controller.dispose();store.close();rmSync(path,{recursive:true,force:true});});
  const call=(action,args={},consumer='one',context=scope)=>service.execute({consumer_id:consumer,action,...args},null,{provenance:{caller:{pluginId:'sesame/active-trading',runId:'transient'}}},context);
  const sub=(subscription_id,channel_refs,extra={},consumer)=>call('subscribe',{subscription_id,channel_refs,...extra},consumer);
  const add=async(id,channels)=>store.ingestBatch({collectorId:'fixture',channelRefs:channels,sourceRef:{id:'source',revision:1},fence:()=>true,ingestMode:'live',
    envelopes:[{event:{providerEventId:id,title:id,kind:'news'},rights:{collect:true,retain:true,readStored:true,freeze:true,useInModel:true}}]});
  assert.equal(sub('s1',[a],{priority:1}).status,'ok');sub('s2',[b],{priority:10});sub('s3',[a],{},'two');
  await add('shared',[a,b]);await add('lower',[a]);
  const first=call('read',{limit:1}).data.items[0];assert.deepEqual(first.subscriptionIds,['s1','s2']);assert.equal(first.priority,10);
  assert.equal(call('ack',{delivery_ids:[first.deliveryId],result_id:'foreign'},'two').status,'blocked');
  const second=call('read',{limit:1}).data.items[0];assert.equal(second.eventId,'lower');
  call('ack',{delivery_ids:[second.deliveryId],result_id:'done-lower'});
  const partial=call('status',{limit:1}).data;
  assert.equal(partial.history[0].state,'outstanding');assert.equal(partial.subscriptions[0].settledThrough.seq,'0');
  assert.equal(call('status',{after_seq:partial.nextAfterSeq}).data.history[0].resultId,'done-lower');
  await controller.dispose();store.close();open();
  assert.equal(call('read').data.items[0].deliveryId,first.deliveryId);
  for(let i=0;i<2;i++)assert.equal(call('ack',{delivery_ids:[first.deliveryId],result_id:'result-1'}).data.counts.acknowledged,2);
  assert.equal(call('status').data.subscriptions[0].settledThrough.seq,second.journalPosition.seq);
  assert.equal(call('ack',{delivery_ids:[first.deliveryId],result_id:'other'}).errors[0].code,'IDEMPOTENCY_CONFLICT');
  assert.equal(call('read').data.items.length,0);assert.equal(call('read',{},'two').data.items.length,2);
  assert.equal(call('read',{},'two',{ownerSessionId:'stranger'}).data.subscriptions.length,0);
  assert.equal(sub('expiry',[b],{coalesce_ms:50,max_age_ms:100},'expiry-task').status,'ok');await add('expires',[b]);
  assert.equal(call('read',{},'expiry-task').data.items.length,0);now+=110;
  assert.equal(call('read',{},'expiry-task').data.counts.expired,1);
  assert.equal(call('status',{},'expiry-task').data.history[0].state,'expired');
  sub('g',[a],{},'gap-task');await add('retention-gap',[a]);
  store.db.prepare("UPDATE news_state SET journal_floor=seq").run();
  store.db.prepare("INSERT INTO news_definitions VALUES('collector','collect-a',1,?)").run(JSON.stringify({spec:{channelRefs:[a]}}));
  store.db.prepare("INSERT INTO news_collection_gaps(collector_id,revision,start_at,end_at,state) VALUES('collect-a',1,?,?, 'pending')").run(now-10,now);
  const coverage=call('read',{},'gap-task').data;
  assert.equal(coverage.coverage,'gaps_reported');assert.deepEqual(new Set(coverage.gaps.map(g=>g.kind)),new Set(['retention','collection']));
});

test('a quiet connected channel, an outage and an unobserved interval retain distinct as-of coverage',async t=>{
  let clock=105;const path=mkdtempSync(join(tmpdir(),'sesame-news-coverage-'));
  const store=openNewsStore(path,{clock:()=>clock}), controller=new CollectorController(store,{registry:new ConnectorRegistry(),clock:()=>clock});
  t.after(async()=>{await controller.dispose();store.close();rmSync(path,{recursive:true,force:true});});
  const channel={id:'quiet',revision:1},job={def:{ref:{id:'poller'}}};
  const req={channelRefs:[channel],window:{startAt:101,endAt:105},timeBasis:'availableAt',dataCutoffAt:clock};
  assert.equal(controller.windowCoverage(req).state,'unknown');
  controller.recordCoverage(job,[channel],100,105,'observed');
  assert.equal(controller.windowCoverage(req).state,'observed');
  clock=111;controller.recordCoverage(job,[channel],105,110,'disconnected');
  const later={...req,window:{startAt:102,endAt:109}};
  assert.equal(controller.windowCoverage({...later,dataCutoffAt:109}).state,'unknown');
  assert.deepEqual(controller.windowCoverage({...later,dataCutoffAt:clock}).gaps,[{channelRef:channel,startAt:105,endAt:109,reason:'disconnected'}]);
  assert.equal(controller.windowCoverage({...req,channelRefs:[{...channel,revision:2}]}).state,'unknown');
});
