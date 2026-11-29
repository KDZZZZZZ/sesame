import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonical,digest } from '@sesame/plugin-sdk/protocol';
import { records,closeRecords } from '../packages/active-trading/lib/ledger.js';
import { planCapabilities } from '../packages/active-trading/lib/plan-runtime.js';
import { key } from '../packages/active-trading/lib/common.js';

const owner='fixture-main', symbol='EURUSD', ref=(name,kind='resource')=>({id:name,revision:'1',kind,schemaVersion:'1.0.0',digest:digest(name)});
const strategy=ref('fixed-program'),resultRef=ref('fixed-backtest','strategy.result'),assumptions=ref('assumptions'),source=ref('external-observation');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function until(check,message,timeout=4500){
  const end=Date.now()+timeout;
  while(Date.now()<end){const result=check();if(result)return result;await delay(10);}
  assert.fail(message);
}
async function fixture(t,{model=false,quantityUnit='lot',accountModel='margin_lots',nativeUnit='lot',inputs,newsSource}={}){
  const root=await mkdtemp(join(tmpdir(),'sesame-plan-runtime-')),adapterDigest=digest('controlled-adapter');
  const bundle={manifest:{inputs:inputs??{bars:{kind:'bars',primary:true,symbol,quantityUnit,timeframe:'1m'}},modelNodes:model?{sentiment:{timeoutMs:1000}}:{}}};
  const bundleText=canonical(bundle),programDigest=digest(bundle);
  const state={steps:[],orders:[],maintenance:0,quotes:0,broker:[],checks:[],modelQueries:0};
  const binding={id:'b1',accountKey:'paper/account',binding_revision:1,native:{backend:'mt5',environment:'demo',account:{accountId:'123',server:'Test',revision:'1'},revision:digest('native')},
    identity:{accountModel,limits:{unit:nativeUnit},capabilities:{supportedOrderTypes:['limit','close'],shortSelling:true,reduceOnly:false}}};
  const resources={async read(v,{part}){
    if(part==='metadata')return {ref:v,producer:{id:[resultRef.id,assumptions.id].includes(v.id)?'sesame/backtrader':'sesame/strategy-development'}};
    if(v.id===strategy.id)return part==='manifest'?{kind:'resource',content:{type:'strategy-development.program',path:'record.json',digest:digest(bundleText)}}:
      {content:Buffer.from(bundleText).toString('base64'),total:Buffer.byteLength(bundleText)};
    if(v.id===resultRef.id)return {kind:'strategy.result',content:{status:'completed',programRef:strategy,programDigest,adapterDigest,assumptions}};
    if(v.id===assumptions.id)return {kind:'resource',content:{programRef:strategy,parameters:{}}};
    throw Error('Unknown fixture resource '+v.id);
  }};
  const capabilities={async invoke(id,input,{signal}={}){
    if(id.endsWith('#news_inbox'))return {type:'result',value:await state.inbox(input,signal)};
    if(id.endsWith('#backtrader_program_runtime'))return {type:'result',value:{adapterDigest}};
    if(id.endsWith('#strategy_decision')){state.modelQueries++;return {type:'result',value:await state.model(input,signal)};}
    if(id.endsWith('#backtrader_program_step')){
      const e=input.event;state.steps.push(e);
      return {type:'result',value:{status:'completed',eventId:e.id,programDigest,adapterDigest,
        checkpoint:{...input.checkpoint,asOf:e.asOf},intents:[],modelRequests:[],...await state.step?.(e,input)}};
    }
    throw Error('Unexpected fixture operation '+id);
  }};
  const tradingGrants={policy:()=>({enabled:true,allow_live:false,updated_at:1}),
    authorizePlan:({plan_id,scope})=>{state.confirmed=scope;return {authorization_id:digest(plan_id),authorized:true};},
    revokePlan:({plan_id})=>{state.revoked=plan_id;return {revoked:true};}};
  const main={tradingGrants,context:{kind:'main',sessionId:owner,storageRoot:root},capabilities,resources};
  if(newsSource)main.data={sources:async()=>({items:[{available:true,ref:newsSource}]}),watch:async()=>{
    const closed=Promise.withResolvers();return {close:()=>closed.resolve(),events:(async function*(){await closed.promise;})()};
  }};
  const sub={...main,context:{kind:'subagent',ownerSessionId:owner,sessionId:'owning-run-session',runId:'watched-run',storageRoot:root}};
  const execution={provenance:{caller:{pluginId:'sesame/active-trading'},workflow:{runId:sub.context.runId,sessionId:sub.context.sessionId,ownerSessionId:owner}}};
  const services={repository:records(main),now:Date.now,binding:()=>binding,
    async account(){state.quotes++;const at=Date.now();return {observed_at:at,positions:[{symbol,position_id:'101',side:'buy',quantity:'0.02',available_quantity:'0.02'}],
      orders:[],balances:[{currency:'USD',available:'10000',total:'10000'}],quotes:[{symbol,quote:{bid:'1.08',ask:'1.081',observed_at:at},limits:{currency:'USD',unit:nativeUnit}}]};},
    async order(input,ctx){ctx.assertCurrent();state.orders.push({...input,epoch:ctx.epoch});return {state:'working',order_ref:'order-'+input.operation_id,order_version:1};},
    async manualExit(input,ctx){ctx.assertCurrent();state.manualExits=(state.manualExits??[]);state.manualExits.push({...input,epoch:ctx.epoch});return {state:'filled',order_ref:'exit-'+input.operation_id,order_version:1};},
    async check(input){state.checks.push(input);return {state:'checked'};},
    async maintain(){state.maintenance++;},
    async events(_binding,_plan,seq){return {items:state.broker.filter(e=>e.seq>seq),next_seq:state.broker.at(-1)?.seq??seq};}};
  const handles=new Set();
  let mainApi=planCapabilities(main,services),subApi=planCapabilities(sub,services);
  const api={get repo(){return services.repository;},state,binding,programDigest,
    cmd:a=>mainApi.trade_plan(a),event:a=>mainApi.trade_event(a),apiServices:services,
    reopen(){closeRecords(main);services.repository=records(main);mainApi=planCapabilities(main,services);subApi=planCapabilities(sub,services);},
    start(id){const ac=new AbortController(), work=subApi.active_plan_run({plan_id:id},{execution,signal:ac.signal});handles.add(ac);work.catch(()=>{});
      return {work,async close(){ac.abort();await work;handles.delete(ac);}};}};
  t.after(async()=>{for(const ac of handles)ac.abort();await delay(20);closeRecords(main);await rm(root,{recursive:true,force:true,maxRetries:8});});
  api.create=(mode='authorized',changes={})=>{const input={action:'create',operation_id:'create',binding_id:binding.id,binding_revision:1,strategy_ref:strategy,result_ref:resultRef,
    instrument:{instrumentId:symbol},mode,poll_ms:250,timer_interval_ms:60000,expires_at:new Date(Date.now()+60000).toISOString(),
    scope:{symbols:[symbol],actions:['submit','cancel'],sides:['buy','sell'],max_quantity:'1',max_notional:'100000',currency:'USD',max_entries:10},...changes};
    return api.cmd(Object.fromEntries(Object.entries(input).filter(([,v])=>v!==undefined)));};
  api.activate=p=>api.cmd({action:'activate',operation_id:'activate',expected_revision:p.revision,plan_id:p.plan_id});
  api.input=(p,id,payload={})=>({operation_id:'deliver-'+id,plan_id:p.plan_id,expected_revision:p.revision,event_id:id,occurred_at:new Date().toISOString(),source_ref:source,payload});
  api.intent=(intentId,extra={})=>({kind:'order_intent',intentId,orderType:'limit',side:'buy',quantity:'0.01',quantityUnit:'lot',symbol,price:'1.079',priceLimit:'1.08',programDigest,...extra});
  return api;
}

test('one fixed strategy window emits independent orders; durable event and command replays keep each original operation',async t=>{
  const f=await fixture(t),p=await f.activate(await f.create());
  f.state.step=e=>e.kind==='semantic_event'?{intents:[f.intent(e.id+'/a'),f.intent(e.id+'/b')]}:{};
  const input=f.input(p,'event-a');
  assert.equal((await f.event(input)).state,'accepted');
  assert.equal((await f.event({...input,operation_id:'same-content-other-call'})).state,'duplicate');
  await assert.rejects(f.event({...input,operation_id:'changed',payload:{revision:2}}),{code:'IDEMPOTENCY_CONFLICT'});
  const second=f.input(p,'event-b');await f.event(second);
  const job=f.start(p.plan_id);
  await until(()=>f.state.orders.length===4,'Four independent intents did not reach the authorized order service');
  const operationIds=f.state.orders.map(o=>o.operation_id);assert.equal(new Set(operationIds).size,4);
  assert.ok(f.repo.list('plan_operations').every(o=>o.state==='done'));await job.close();
  f.reopen();
  assert.equal((await f.event(input)).state,'accepted');
  const restarted=f.start(p.plan_id);await delay(170);await restarted.close();
  assert.equal(f.state.orders.length,4);assert.deepEqual(f.repo.list('plan_operations').map(o=>o.id).sort(),operationIds.sort());
  const paused=await f.cmd({action:'pause',operation_id:'pause',plan_id:p.plan_id,expected_revision:p.revision});
  assert.equal((await f.event(input)).state,'accepted','Already-committed messages remain replayable after the plan revision changes');
  const resumed=await f.cmd({action:'resume',operation_id:'resume',plan_id:p.plan_id,expected_revision:paused.revision});
  assert.equal(resumed.epoch,p.epoch+1);
  assert.equal((await f.event({...input,expected_revision:resumed.revision,operation_id:'old-observation-new-envelope'})).state,'stale');
});

test('a pure news strategy coalesces overlapping bursts and acknowledges its persisted result after restart',async t=>{
  const newsSource={providerId:'sesame/news-stream#feed',revision:'feed-1',binding:{channelRefs:[{id:'wire',revision:1}],requiredLookbackMs:100000}};
  const f=await fixture(t,{inputs:{gate:{kind:'semantic_events'}},newsSource});
  const p=await f.activate(await f.create('authorized',{result_ref:undefined,news_inputs:{gate:{source:newsSource,coalesceMs:100000}}}));
  const plan=f.repo.get('plans',p.plan_id),at=Date.now();
  assert.equal(plan.spec.primary,null);assert.equal(plan.spec.quantityUnit,'lot');assert.equal(plan.spec.observedBacktest,false);
  const items=[1,2].map(n=>({deliveryId:'receipt-'+n,availableAt:at,sourceId:'source',eventId:String(n),revision:1,subscriptionIds:['gate'],priority:1}));
  let allowAck=false,confirmed=false;const acks=[];
  f.state.inbox=async args=>{
    if(args.action==='ack'){
      assert.deepEqual(args.delivery_ids,['receipt-1','receipt-2']);
      assert.equal(f.repo.get('plan_events',args.result_id).state,'processed');
      acks.push(args.result_id);if(!allowAck)throw Error('Transient ack failure');confirmed=true;
    }
    return {status:'ok',data:args.action==='read'?{items:confirmed?[]:items,coverage:'no_reported_gaps',gaps:[],catchingUp:false}:{}};
  };
  const first=f.start(p.plan_id);await until(()=>acks.length,'a failed acknowledgment');
  await first.close();f.reopen();allowAck=true;
  const second=f.start(p.plan_id);await until(()=>confirmed,'durable acknowledgment after restart');
  await second.close();
  const events=f.state.steps.filter(e=>e.kind==='semantic_event');
  assert.equal(events.length,1);assert.equal(events[0].payload.triggerRefs.length,2);
  assert.equal(new Set(acks).size,1);
});

test('broker fills and a verified close keep moving during a delayed decision; a matching sell without a position proof is withheld',async t=>{
  const f=await fixture(t,{model:true}),p=await f.activate(await f.create()),pending=deferred(),requestKey='slow-choice',deadline=Date.now()+3300;
  const row=f.repo.get('plans',p.plan_id);
  const request={requestKey,node:'sentiment',requestRef:ref('request'),asOf:Date.now()-5,deadline};
  f.repo.put('plans',{...row,checkpoint:{engine:{pending:{[requestKey]:{node:'sentiment'}}},modelGates:{sentiment:{requestKey,status:'pending'}}},pendingModelRequests:[request]});
  f.state.model=()=>pending.promise;
  f.state.step=e=>{
    if(e.kind==='fill')return {intents:[
      f.intent('entry'),f.intent('ordinary-sell',{side:'sell'}),
      f.intent('too-large',{side:'sell',orderType:'close',positionId:'101',reduceOnly:true,quantity:'0.05'}),
      f.intent('exact-close',{side:'sell',orderType:'close',positionId:'101',reduceOnly:true})]};
    return {};
  };
  const job=f.start(p.plan_id);
  await until(()=>f.state.modelQueries===1,'No model query');
  f.state.broker.push({event_id:'fill:original',type:'fill',seq:1,available_at:Date.now(),payload:{fill_id:'d1',position_id:'101'}});
  await until(()=>f.state.steps.some(e=>e.id==='fill:original'),'A native fill was held behind the model');
  await until(()=>f.state.orders.length,'A verified reduction was held behind the model');
  assert.deepEqual(f.state.orders.map(o=>o.intent.position_id),['101']);assert.equal(f.state.orders[0].intent.quantity.value,'0.01');
  assert.ok(f.state.quotes>1,'A pending model call held subsequent quote polls');
  await until(()=>f.repo.list('plan_events').find(e=>e.kind==='model_result'&&e.state==='processed'&&e.payload.status==='timed_out'),'Unresponsive model did not generate a timeout observation',2400);
  pending.resolve({requestKey,jobId:'late',status:'completed',output:{choice:'open',availableAt:{unixMs:deadline-1},expiresAt:{unixMs:deadline+60000}}});
  await delay(180);assert.equal(f.state.orders.length,1);assert.equal(f.repo.list('plan_events').filter(e=>e.kind==='model_result').length,1);
  await job.close();
});

test('resuming invalidates late model answers and checks the broker-declared unit at plan validation',async t=>{
  const wrong=await fixture(t,{quantityUnit:'lot',accountModel:'cash_shares',nativeUnit:'share'}),draft=await wrong.create();
  assert.ok((await wrong.cmd({action:'validate',plan_id:draft.plan_id,expected_revision:draft.revision})).validation.gaps.includes('QUANTITY_UNIT'));
  const f=await fixture(t,{model:true}),p=await f.activate(await f.create()),pending=deferred(),row=f.repo.get('plans',p.plan_id),requestKey='old-epoch',at=Date.now();
  f.repo.put('plans',{...row,checkpoint:{engine:{pending:{[requestKey]:{node:'sentiment'}}},modelGates:{sentiment:{requestKey,status:'pending'}}},
    pendingModelRequests:[{requestKey,node:'sentiment',requestRef:ref('old-request'),asOf:at,deadline:at+30000}]});
  f.state.model=()=>pending.promise;const job=f.start(p.plan_id);
  await until(()=>f.state.modelQueries===1,'Pending decision was never polled');
  const paused=await f.cmd({action:'pause',operation_id:'pause',plan_id:p.plan_id,expected_revision:p.revision});
  const resumed=await f.cmd({action:'resume',operation_id:'resume',plan_id:p.plan_id,expected_revision:paused.revision});
  assert.equal(resumed.epoch,p.epoch+1);
  pending.resolve({requestKey,jobId:'old',status:'completed',output:{choice:'open',availableAt:{unixMs:at},expiresAt:{unixMs:at+50000}}});
  await job.work;const current=f.repo.get('plans',p.plan_id);
  assert.equal(current.pendingModelRequests.length,0);assert.equal(current.checkpoint.modelGates.sentiment.status,'expired');
  assert.deepEqual(current.checkpoint.engine.pending,{});assert.ok(!f.repo.get('plan_events',key(p.plan_id,resumed.epoch,'model:'+requestKey),true));
  assert.equal(f.state.orders.length,0);
});

test('a failed event retries independently, freezes fresh exposure, then resumes once by its original event id',async t=>{
  const f=await fixture(t),p=await f.activate(await f.create());
  let attempts=0;
  f.state.step=e=>{
    if(e.id==='recoverable' && ++attempts<=3)throw Object.assign(new Error('fixture temporarily unavailable'),{code:'SOURCE_UNAVAILABLE'});
    return e.kind==='semantic_event'?{intents:[f.intent(e.id)]}:{};
  };
  await f.event(f.input(p,'recoverable'));
  const job=f.start(p.plan_id);
  await until(()=>attempts===1,'The event did not start');
  await f.event(f.input(p,'independent'));
  await until(()=>f.state.orders.length===1,'Another event was lost during backoff');
  const eventId=key(p.plan_id,p.epoch,'recoverable');
  await until(()=>f.repo.get('plan_events',eventId).state==='failed','Failed event did not enter its durable failed state',6000);
  assert.equal(f.repo.get('plan_events',eventId).attempts,3);
  await f.event(f.input(p,'blocked-by-gap'));
  await until(()=>f.repo.list('plan_operations').some(o=>o.code==='EVENT_FAILED'),'Failed information did not block new exposure');
  const retry={action:'retry_event',operation_id:'retry-once',plan_id:p.plan_id,expected_revision:p.revision,event_id:'recoverable'};
  await f.cmd(retry);await f.cmd(retry);
  await until(()=>f.repo.get('plan_events',eventId).state==='processed'&&f.state.orders.length===2,'Explicit retry failed to resume original event');
  assert.equal(attempts,4);assert.equal(new Set(f.state.orders.map(r=>r.operation_id)).size,2);
  await job.close();
});

test('shadow price currency comes from the instrument, and a lost downstream receipt remains attached to its durable native operation',async t=>{
  const f=await fixture(t),p=await f.activate(await f.create('shadow',{scope:undefined}));
  f.state.step=e=>e.kind==='semantic_event'?{intents:[f.intent(e.id)]}:{};
  await f.event(f.input(p,'shadow'));const job=f.start(p.plan_id);
  await until(()=>f.state.checks.length,'No typed shadow order reached preflight');
  assert.equal(f.state.checks[0].intent.price_limit.currency,'USD');assert.equal(f.state.orders.length,0);await job.close();
  const live=await fixture(t),p2=await live.activate(await live.create());
  let nativeCalls=0;
  live.apiServices.order=async args=>{nativeCalls++;
    const id=key(live.binding.accountKey,args.operation_id);
    live.repo.put('operations',{id,operation_id:args.operation_id,order_ref:'original-paper-order',state:'submitting',submission_attempted:null});
    throw Object.assign(new Error('The broker response did not arrive'),{code:'OUTCOME_UNKNOWN'});
  };
  live.state.step=e=>e.kind==='semantic_event'?{intents:[live.intent(e.id)]}:{};
  await live.event(live.input(p2,'native-uncertain'));const second=live.start(p2.plan_id);
  await until(()=>live.repo.list('plan_operations').some(o=>o.state==='needs_reconciliation'),'Broker WAL did not identify the uncertain order');
  await second.close();live.reopen();const reopened=live.start(p2.plan_id);await delay(160);await reopened.close();
  assert.equal(nativeCalls,1);
});

test('manual_exit stays available on expired, paused, and stopped authorized plans while semantic_event still rejects',async t=>{
  const f=await fixture(t);
  const draft=await f.create();
  await assert.rejects(f.event({plan_id:draft.plan_id,expected_revision:draft.revision,operation_id:'draft-exit',event_id:'draft-exit',kind:'manual_exit',limit_price:{value:'1.079',currency:'USD'}}),{code:'INVALID_STATE'});
  const active=await f.activate(draft);
  const paused=await f.cmd({action:'pause',operation_id:'pause-for-exit',plan_id:active.plan_id,expected_revision:active.revision});
  const pausedExit=await f.event({plan_id:paused.plan_id,expected_revision:paused.revision,operation_id:'paused-exit',event_id:'paused-exit',kind:'manual_exit',limit_price:{value:'1.079',currency:'USD'}});
  assert.equal(pausedExit.state,'processed');
  await assert.rejects(f.event(f.input(paused,'blocked-semantic')),{code:'INVALID_STATE'});
  const row=f.repo.get('plans',paused.plan_id);
  f.repo.put('plans',{...row,state:'expired',spec:{...row.spec,expiresAt:Date.now()-60000}});
  const expiredExit=await f.event({plan_id:paused.plan_id,expected_revision:paused.revision,operation_id:'expired-exit',event_id:'expired-exit',kind:'manual_exit',limit_price:{value:'1.078',currency:'USD'}});
  assert.equal(expiredExit.state,'processed');
  assert.equal(f.state.manualExits.length,2);
  assert.ok(f.state.maintenance>=2,'manual_exit should reconcile recent fills before submitting exit');
});
