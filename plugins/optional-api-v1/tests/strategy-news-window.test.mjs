import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { AgentDecisionService } from '../../api-v1/packages/strategy-authoring/lib/agent-decisions.js';
import { DecisionRecords } from '../../api-v1/packages/strategy-authoring/lib/decision-records.js';
import { loadDecisionInputs } from '../../api-v1/packages/strategy-authoring/lib/decision-service.js';
import { fitNewsRows, liveProgramChoice } from '../../api-v1/packages/strategy-authoring/lib/program-choices.js';
import { openNewsStore } from '../packages/news-stream/src/storage.js';
import { createWindows } from '../packages/news-stream/src/window.js';
import { newsLeases, newsWake } from '../retired/strategy-development-online/online-news.js';
import { planDriver } from '../packages/active-trading/lib/plan-driver.js';
import { publishRecord } from '../packages/strategy-development/records.js';

function resources() {
  const dirs=new Map(), artifacts=new Map();
  return {
    async create(input,{operationId}) {
      if(input.kind==='directory') { if(!dirs.has(operationId)) dirs.set(operationId,new Map()); }
      else dirs.get(input.parent.id).set(input.name,Buffer.from(input.source.content,input.source.encoding));
      return {id:operationId,version:1};
    },
    async publish(root,manifest,{operationId}) {
      const id='artifact_'+digest(operationId).slice(7,43),files=dirs.get(root.id);
      const ref={id,revision:'revision_'+digest(id).slice(7,43),digest:digest(manifest),kind:manifest.kind,schemaVersion:manifest.schemaVersion};
      const producer=manifest.kind==='news.window'?'sesame/news-stream':manifest.content.type==='strategy-program-window'?'sesame/strategy-authoring':manifest.content.type.startsWith('active-trading.')?'sesame/active-trading':'sesame/strategy-development';
      const blobs=manifest.blobs.map(b=>({...b,size:files.get(b.entry).length,digest:digest(files.get(b.entry))}));
      artifacts.set(id,{ref,manifest:{...manifest,blobs},files,producer});return {ref};
    },
    async read(ref,{part,entry,offset=0,length=262144}) {
      const row=artifacts.get(ref.id);
      if(part==='metadata') return {ref:row.ref,producer:{id:row.producer,digest:row.ref.kind==='news.window'?'package-revision':digest(row.producer)}};
      if(part==='manifest') return row.manifest;
      const b=row.files.get(entry),end=Math.min(b.length,offset+length);
      return {content:b.subarray(offset,end).toString('base64'),total:b.length,...(end<b.length?{nextOffset:end}:{})};
    }
  };
}
const binding = id => ({providerId:'sesame/news-stream#feed',revision:'package-revision',binding:{channelRefs:[{id,revision:1}],requiredLookbackMs:60000}});
test('a completed poll can expire without releasing the active strategy retention lease',async()=>{
  const watches=[], source=binding('retention'), poll=new AbortController();
  const leases=newsLeases({data:{watch:async(_input,{signal})=>{
    const closed=Promise.withResolvers();watches.push(signal);
    return {close:()=>closed.resolve(),events:(async function*(){await closed.promise;})()};
  }}});
  await leases.pin(source,poll.signal);
  poll.abort();
  await leases.pin(source,new AbortController().signal);
  assert.equal(watches.length,1);assert.equal(watches[0].aborted,false);
  await leases.close();assert.equal(watches[0].aborted,true);
});
test('an oversized revision blocks the model and identifies every omitted revision',()=>{
  const fixed = {id:'artifact',revision:'1',digest:digest('sample'),kind:'resource',schemaVersion:'1.0.0'};
  const def = {at:1,node:{choices:['wait']},prompt:'Classify the observation.',newsAccess:{channelRefs:[{id:'source',revision:1}],dataCutoffAt:1},evidence:{eventId:'e',news:{}}};
  const rows=['大'.repeat(9000),'Short release','Short follow-up'].map((content,i)=>({ref:{sourceId:'s',eventId:String(i),revision:1},content}));
  assert.throws(()=>fitNewsRows(def,rows,{runId:'run'},fixed,{kind:'derived',references:[fixed]},4096),error=>
    error.code==='MODEL_INPUT_BUDGET' && error.statistics.observedEligibleCount===3 && error.statistics.materializedCount===2 &&
    error.statistics.omittedRefs[0].eventId==='0');
  assert.deepEqual(fitNewsRows(def,[rows[1],rows[1],rows[2]],{},fixed,{},4096),rows.slice(1));
  assert.throws(()=>fitNewsRows({...def,prompt:'x'.repeat(9000)},rows,{},fixed,{},4096),{code:'MODEL_INPUT_BUDGET'});
});
test('a delayed poll coalesces closed intervals and retains every trigger in bounded audit pages',async()=>{
  const input=binding('alerts'), articles=Array.from({length:401},(_,i)=>({event:{sourceId:'fixture',eventId:'event-'+i,revision:1,ingestMode:'live'}}));
  let pages=0;
  const host={resources:resources(),data:{query:async args=>{
    const offset=Number(args.cursor ?? 0), end=offset+args.limit;
    assert.equal(args.input.request.window.endAt,10999);
    pages++;
    return {items:articles.slice(offset,end),...(end<articles.length?{nextCursor:String(end)}:{})};
  }}};
  const plan={id:'burst',spec:{startAt:1000,expiresAt:20000},createdAt:1000};
  const batch=await newsWake(host,plan,'gate',{source:input,coalesceMs:250},11000,null);
  assert.equal(batch.through,10999); assert.equal(batch.events.length,1); assert.equal(pages,3);
  const payload=batch.events[0].payload, seen=new Set();
  assert.equal(payload.triggerCount,401); assert.deepEqual(payload.triggerRefs,[]);
  for(let ref=payload.triggerRefsRef;ref;) {
    const page=await host.resources.read(ref,{part:'content',entry:'record.json'});
    const audit=JSON.parse(Buffer.from(page.content,'base64'));
    assert.ok(audit.triggerRefs.length<=128);
    audit.triggerRefs.forEach(item=>seen.add(item.eventId));
    ref=audit.previous;
  }
  assert.equal(seen.size,401);
});
test('independent trigger and input scopes freeze once, retain every revision and submit actual news and market inputs to one model call',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'sesame-evaluation-news-')), end=Date.now(), start=end-3000;
  const trigger=binding('us-macro'), input=binding('policy-and-energy'), control=new AbortController();
  const model={provider:'fixture',id:'local',configurationDigest:digest('local')}, budget=300000;
  const node={promptFile:'gate.md',feedback:'account',model,choices:['wait','allow'],timeoutMs:30000,ttlMs:30000};
  const program={manifest:{strategyId:'test.news',modelNodes:{gate:node}},files:{'gate.md':'Classify the frozen evidence.'}};
  let journalTime=start+1000;
  const store=openNewsStore(join(dir,'facts'),{clock:()=>journalTime});
  const ledger=new DecisionRecords(join(dir,'decisions'));
  const host={resources:resources(),context:{ownerSessionId:'owner'}};
  const windows=createWindows(store,{host,authorize:()=>{}});
  const freezes=[],sent=[];
  const service=new AgentDecisionService({records:ledger,models:async()=>[model],readInputs:(request,signal)=>loadDecisionInputs(host,request,signal),verifyRefs:async()=>{},emit:()=>{},
    complete:async request=>{sent.push(request);return {model,text:JSON.stringify({choice:'wait',reason:'fixture',evidence:[request.input.inputs[0].ref]}),usage:{input:1,output:1},modelRevisionVerified:false};}});
  t.after(async()=>{await service.close();ledger.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const terms={collect:true,retain:true,readStored:true,freeze:true,useInModel:true};
  const add=(s,events)=>store.ingestBatch({collectorId:s.binding.channelRefs[0].id,sourceRef:{id:'publisher',revision:1},
    channelRefs:s.binding.channelRefs,ingestMode:'live',fence:()=>true,envelopes:events.map(event=>({event,rights:terms}))});
  await add(trigger,[{providerEventId:'trigger',title:'High importance wake',kind:'flash',classifications:[{label:'high',author:'desk',version:'1',availableAt:start}]},
    {providerEventId:'low',title:'Low importance',kind:'flash'}]);
  await add(input,Array.from({length:140},(_,i)=>({providerEventId:'article-'+i,kind:'news',title:'Energy '+i,priority:140-i,
    text:'ACTUAL CONTENT '+i+' '+'市況'.repeat(80)})));
  const programRef=await publishRecord(host,'strategy-development.program',program,'test-program');
  const row={kind:'model_request',programDigest:digest(program),requestKey:digest('request'),inputsDigest:digest('inputs'),scopeKey:digest('scope'),epoch:0,
    eventId:null,decisionId:'decision-1',node:'gate',feedback:'account',asOf:new Date(end).toISOString(),
    inputs:['bars'],windows:[{ref:'bars',rows:[{close:'1.12345',indicator:'0.75'}],complete:true}]};
  host.data={sources:async()=>({items:[{ref:input,available:true}]}),watch:async()=>{
    const closed=Promise.withResolvers();
    return {close:()=>closed.resolve(),events:(async function*(){await closed.promise;})()};
  },query:async args=>{
    assert.equal(args.source.binding.channelRefs[0].id,'us-macro');
    const p=windows.page({...args.input.request,channelRefs:trigger.binding.channelRefs},{limit:args.limit},{scopeId:'strategy'});
    return {items:p.items,nextCursor:p.nextCursor};
  }};
  host.capabilities={invoke:async(id,arg)=>{
    if(typeof id==='object') {assert.equal(id.revision,'package-revision');id=id.id;}
    let value;
    if(id.endsWith('news_channels')) value={status:'ok',data:{items:[{ref:input.binding.channelRefs[0],health:{observedState:'running',heartbeatAt:end}}],nextCursor:null}};
    else if(id.endsWith('news_query')) {freezes.push(arg);value=await windows.query(arg,control.signal,{scopeId:'strategy',purpose:'useInModel'});}
    else {assert.ok(id.endsWith('backtrader_program_step'));row.eventId=arg.event.id;value={status:'completed',eventId:row.eventId,programDigest:digest(program),
      adapterDigest:digest('adapter'),checkpoint:{},intents:[],modelRequests:[row]};}
    return {type:'result',value};
  }};
  const snapshot={at:end,quote:{sourceTimeMs:end,bid:'1.12',ask:'1.13'},account:{asOf:new Date(end).toISOString(),equity:'15000'}};
  const plan={id:'live-news',epoch:1,ownerSessionId:'owner',createdAt:start,spec:{startAt:start,expiresAt:end+30000,programRef,programDigest:digest(program),
    instrument:{sourceId:'fixture',instrumentId:'EURUSD'},account:{server:'fixture',accountId:'one'},adapterDigest:digest('adapter'),
    modelTimeouts:{gate:30000},modelBudget:2,sides:{},parameters:{},seed:{snapshot},newsInputs:{gate:{source:input,lookbackMs:60000,
      maxStalenessMs:60000,representation:'full_text',modelInputBudget:budget,failurePolicy:'block'}}}};
  journalTime=end;
  const wake=await newsWake(host,plan,'gate',{source:trigger,coalesceMs:2000,classificationLabels:['high']},end,null,control.signal);
  assert.equal(wake.events.length,1);assert.deepEqual(wake.events[0].payload.triggerRefs.map(ref=>ref.eventId),['trigger']);
  const driver=planDriver(host,{});
  t.after(()=>driver.close());
  const step=await driver.step(plan,{...wake.events[0],at:end},control.signal);
  assert.equal(freezes.length,1);assert.deepEqual(freezes[0].request.channelRefs,input.binding.channelRefs);assert.equal(step.requests.length,1);
  const first=await liveProgramChoice(host,service,step.requests[0].requestRef,control.signal);
  for(let i=0;i<80 && !sent.length;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(sent.length,1);assert.equal((await liveProgramChoice(host,service,step.requests[0].requestRef)).jobId,first.jobId);assert.equal(sent.length,1);
  const payload=sent[0], evidence=JSON.parse(payload.input.inputs[0].files[0].content);
  assert.ok(Buffer.byteLength(payload.systemPrompt)+Buffer.byteLength(JSON.stringify(payload.input))<=budget);
  assert.ok(evidence.news.rows.length===140);
  assert.match(evidence.news.rows[0].content,/ACTUAL CONTENT 0/);
  assert.ok(evidence.news.rows.every(row=>row.ref.eventId!=='trigger' && row.availableAt<=end));
  assert.equal(evidence.market.account.equity,'15000');assert.equal(evidence.windows[0].rows[0].indicator,'0.75');
  assert.equal(evidence.news.windowRef.kind,'news.window');
  await service.wait(first.jobId);
  const goodPorts=host.capabilities;
  plan.spec.newsInputs.gate.modelInputBudget=4096;
  host.capabilities={invoke:async(id,args,options)=>(id.id??id).endsWith('strategy_decision')
    ? {type:'result',value:await liveProgramChoice(host,service,args.request_ref,options?.signal)}
    : goodPorts.invoke(id,args,options)};
  for(const [policy,expected] of [['block','failed'],['skip','skipped']]) {
    plan.spec.newsInputs.gate.failurePolicy=policy;
    row.requestKey=digest('overflow-'+policy);
    const frozen=await driver.step(plan,{...wake.events[0],id:'overflow-'+policy,at:end},control.signal);
    const [pending]=frozen.requests;
    await assert.rejects(liveProgramChoice(host,service,pending.requestRef,control.signal),error=>{
      assert.equal(error.code,'MODEL_INPUT_BUDGET');
      assert.equal(error.statistics.observedEligibleCount,140);
      assert.equal(error.statistics.omittedRefs.length,140-error.statistics.materializedCount);
      assert.ok(error.statistics.omittedRefs.every(ref=>ref.sourceId==='publisher' && ref.eventId && ref.revision));
      return true;
    });
    const feedback=[];
    await driver.poll({...plan,pendingModelRequests:[pending]},end,control.signal,batch=>feedback.push(...batch.events),'model');
    assert.deepEqual(feedback.map(e=>[e.payload.status,e.payload.observation.newsError]),[[expected,'MODEL_INPUT_BUDGET']]);
    assert.equal(sent.length,1,'An incomplete input must never reach the model');
  }
  plan.spec.newsInputs.gate.modelInputBudget=budget;
  host.capabilities={invoke:async(id,arg)=>(id.id??id).endsWith('news_query')
    ? {type:'result',value:{status:'blocked',errors:[{code:'PERMISSION_DENIED',message:'Model use revoked'}]}}
    : goodPorts.invoke(id,arg)};
  for(const policy of ['block','skip','expire']) {
    plan.spec.newsInputs.gate.failurePolicy=policy;
    const run=driver.step(plan,{...wake.events[0],at:end},control.signal);
    if(policy==='block') await assert.rejects(run,{code:'PERMISSION_DENIED'});
    else {
      const result=await run;
      assert.equal(result.requests.length,0);
      assert.equal(result.events[0].payload.status,policy==='skip'?'skipped':'expired');
      assert.equal(result.events[0].payload.observation.newsError,'PERMISSION_DENIED');
    }
  }
  assert.equal(sent.length,1);
});
