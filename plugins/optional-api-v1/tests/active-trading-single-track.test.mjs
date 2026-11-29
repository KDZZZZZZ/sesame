import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { createCapabilities } from '../packages/active-trading/index.js';
import { createService } from '../packages/active-trading/lib/service.js';
import { closeRecords } from '../packages/active-trading/lib/ledger.js';
import { programRuntime } from '../packages/backtrader/program-inputs.js';
import { programStep } from '../packages/backtrader/program-step.js';
import { activateResidentSteps, closeResidentSteps } from '../packages/backtrader/resident-step.js';
import { createBinanceV2 } from '../packages/binance/src/execution-v2.js';
import { fitNewsRows } from '../../api-v1/packages/strategy-authoring/lib/program-choices.js';
import { fixture as spotTransport, response } from './binance-fixture.mjs';

const hostRoot=process.env.SESAME_HOST_ROOT ?? fileURLToPath(new URL('../../../../mt5agent/',import.meta.url));
const fromHost=name=>import(pathToFileURL(join(hostRoot,'modules',name)));
const [{Store},{PluginAuthority},{createTradingGrantPort},{createStatePort},execution]=await Promise.all([
  fromHost('agent/store.js'),fromHost('plugins/plugin-authority.js'),fromHost('plugins/host-v2/trading-grants.js'),
  fromHost('plugins/host-v2/state.js'),fromHost('plugins/execution-v2.js'),
]);
const price=(value,currency='USD')=>({value,currency});
const shares=value=>({value,unit:'share'});
const rule={kind:'limit_order',symbol:'SIM',side:'buy',quantity:shares('3'),limit_price:price('10')};
const sessionId='integration-owner';
const entry=id=>({id,digest:digest(id),permissions:{scopes:[],calls:[]}});
const mapTools=tools=>new Map(tools.map(tool=>[tool.name,tool.execute]));
async function until(check,message,timeout=8000) {
  const deadline=performance.now()+timeout;
  do {
    const observed=await check();
    if(observed)return observed;
    await delay(25);
  } while(performance.now()<deadline);
  assert.fail(typeof message==='function'?message():message);
}

// Only the native venue is simulated. Both sides of verification, the order journal,
// the strategy worker, and the controller run the installed implementation.
function paperVenue(environment){
  const account={accountId:'paper-fixture',revision:'1'}, limits={unit:'share',currency:'USD',contract_size:'1',
    minimum_quantity:'1',quantity_step:'1',price_step:'0.1'};
  const identity=execution.identityEnvelope('mt5',account,environment,'cash_shares',{supportedOrderTypes:['limit'],
    supportedTif:['GTC'],quoteStream:'push',attachedProtection:true,modifyFields:['quantity','limit_price'],shortSelling:false,reduceOnly:false},limits);
  const orders=new Map(), byOperation=new Map(), positions=[], checks=[], writes=[];
  const data={orders,positions,checks,writes,quote:{bid:'9.9',ask:'10'},subscriptions:0};
  let serial=0, version=0;
  const nativeVersion=()=>'venue-'+(++version);
  function fill(order,quantity,at=Date.now()){
    const {symbol,side,limit_price}=order;
    order.fills.push({fill_id:'fill-'+(order.fills.length+1)+'-'+order.orderRef,orderRef:order.orderRef,symbol,side,
      price:limit_price,quantity,fee:'0.01',fee_currency:'USD',time:at,position_id:'P'});
    order.remaining_quantity=Decimal.sub(order.remaining_quantity,quantity);
    order.state=order.remaining_quantity==='0'?'filled':'partially_filled';order.version=nativeVersion();
    const net=Decimal.add(positions[0]?.quantity??'0',side==='buy'?quantity:Decimal.sub('0',quantity));
    if(net==='0')positions.length=0;
    else positions[0]={...positions[0],position_id:'P',symbol,side:'buy',quantity:net,available_quantity:net};
  }
  const receipt=(id,order,state=order.state)=>execution.brokerReceipt(id,state,true,true,
    {orderRef:order.orderRef,version:order.version,expectedVersion:order.version,fills:structuredClone(order.fills)});
  const mechanics={
    identity:()=>identity,
    snapshot:()=>({account,complete:true,limits,observed_at:Date.now(),quote:{...data.quote,observed_at:Date.now()},
      balances:[{currency:'USD',available:'10000',total:'10000'}],positions:structuredClone(positions),
      orders:[...orders.values()].filter(o=>['working','partially_filled'].includes(o.state)).map(o=>structuredClone(o)),
      fills:[...orders.values()].flatMap(o=>structuredClone(o.fills)),gaps:[]}),
    check(args,snap,_signal,action){
      checks.push({action,...structuredClone(args)});
      return {ok:true,check_basis:'native',check_action:action,notional:Decimal.mul(args.intent.limit_price??'10',args.intent.quantity),
        currency:'USD',required_margin:'0',observation:{at:snap.observed_at,symbol:args.intent.symbol}};
    },
    submit(args){
      writes.push({action:'submit',...structuredClone(args)});
      const {quantity,symbol,side,limit_price}=args.intent;
      const order={quantity,symbol,side,limit_price,orderRef:'native-'+(++serial),version:nativeVersion(),remaining_quantity:quantity,state:'working',fills:[]};
      orders.set(order.orderRef,order);byOperation.set(args.operationId,order);
      if(args.intent.reduce_only || data.fillEntries)fill(order,quantity);
      return receipt(args.operationId,order);
    },
    recover(row){
      const order=orders.get(row.orderRef)??byOperation.get(row.operationId);
      return order?receipt(row.operationId,order):null;
    },
    modify(args){
      writes.push({action:'modify',...structuredClone(args)});
      const order=orders.get(args.orderRef);
      order.remaining_quantity=Decimal.sub(order.remaining_quantity,Decimal.sub(order.quantity,args.patch.quantity));
      order.quantity=args.patch.quantity;order.version=nativeVersion();
      return receipt(args.operationId,order,'modified');
    },
    cancel(args){
      writes.push({action:'cancel',...structuredClone(args)});
      const order=orders.get(args.orderRef);order.state='cancelled';order.version=nativeVersion();
      return receipt(args.operationId,order);
    },
    protect(args){
      writes.push({action:'protect',...structuredClone(args)});
      const {position_id,quantity,stop_loss,take_profit}=args.intent;
      Object.assign(positions.find(p=>p.position_id===position_id),{stop_loss,take_profit});
      return execution.brokerReceipt(args.operationId,'protected',true,true,{protection:{state:'confirmed',position_id,quantity,stop_loss,take_profit}});
    },
    async subscribeQuotes(args,signal){
      data.subscriptions++;
      if(data.stream)return data.stream(args,signal);
      throw Object.assign(Error('Local feed disconnected'),{code:'SOURCE_UNAVAILABLE'});
    }
  };
  return {...data,data,mechanics,fill};
}

// Run the actual Backtrader resident worker on an isolated local IPC directory.
async function pythonPort(root,resources){
  const storageRoot=join(root,'python');await mkdir(storageRoot);
  const python=process.env.SESAME_QUANT_PYTHON??'python';
  await writeFile(join(storageRoot,'selection.json'),JSON.stringify({python}));
  const jobs=new Map();
  const host={context:{sessionId,storageRoot,workspaceRoot:root},resources,
    capabilities:{invoke:async(id,{argv,cwd})=>{
      assert.equal(id,'host.process.exec');
      const child=spawn(argv[0],argv.slice(1),{cwd,windowsHide:true,stdio:'ignore'});
      const run={id:'process-'+jobs.size,status:'running'};
      const done=new Promise(resolve=>{
        child.once('error',e=>{run.status='unknown';run.error={code:'PROCESS_EXIT',message:e.message};resolve();});
        child.once('exit',code=>{run.status=code===0?'completed':'cancelled';resolve();});
      });
      jobs.set(run.id,{child,run,done});
      return {type:'run',run:{id:run.id}};
    }},
    runs:{read:({id})=>({run:jobs.get(id).run}),
      cancel:({id})=>jobs.get(id).child.kill(),
      wait:async({id})=>{const job=jobs.get(id);await job.done;return {reason:'settled',run:job.run};}}};
  activateResidentSteps(host);
  return {step:(args,signal)=>programStep(host,args,signal),close:()=>closeResidentSteps(host)};
}

async function fixture(t,{backend='mt5',environment='demo',spot}={}){
  const root=await mkdtemp(join(tmpdir(),'sesame-single-track-'));
  const store=new Store(join(root,'store'));store.put('conversation',{id:sessionId,scope:'main'});
  const controller=entry('sesame/active-trading'),broker=entry('sesame/'+backend),hostEntry=entry('host');
  broker.capabilityManifest={stateCollections:[{name:'execution-v2-operations',mode:'document',access:'private',schema:{type:'object'}}]};
  const runtime={store,plugins:{entries:new Map([controller,broker].map(e=>[e.id,e]))},capabilities:{hostEntry}};
  const authority=runtime.authority=new PluginAuthority(runtime);
  const workflow={sessionId:'workflow',ownerSessionId:sessionId,runId:'run-plan'};
  const context=kind=>authority.bind(authority.bind({kind,storageRoot:join(root,'controller'),...(kind==='main'?{sessionId}:workflow)},hostEntry),controller);
  const venue=paperVenue(environment), calls=[], artifacts=new Map();
  const resources={async read(ref,{part,offset=0,length=262144}){
    const file=artifacts.get(ref.id);assert.ok(file,'Unknown frozen resource '+ref.id);
    if(part==='metadata')return {ref:file.ref,producer:{id:'sesame/strategy-development'}};
    if(part==='manifest')return {kind:ref.kind,content:{type:'strategy-development.program',path:'record.json',digest:digest(file.text)}};
    const bytes=Buffer.from(file.text),end=Math.min(bytes.length,offset+length);
    return {content:bytes.subarray(offset,end).toString('base64'),total:bytes.length,...(end<bytes.length?{nextOffset:end}:{})};
  }};
  let python;
  const addArtifact=(record,id='fixed-program')=>{
    const text=canonical(record),ref={id,kind:'resource',schemaVersion:'1.0.0',revision:'1',digest:digest(text)};
    artifacts.set(id,{text,ref});return ref;
  };
  function port(ctx){
    const brokerContext=authority.bind(ctx,broker),opts={runtime,entry:broker,context:brokerContext};
    const nativeHost={context:brokerContext,tradingGrants:createTradingGrantPort(opts),state:createStatePort(opts)};
    const transport=mapTools(spot?createBinanceV2(nativeHost,()=>spot.service):execution.executionV2Capabilities(backend,nativeHost,venue.mechanics));
    const native=(id,args,signal)=>transport.get(id.split('#')[1])(args,signal);
    const host={context:ctx,resources,tradingGrants:createTradingGrantPort({runtime,entry:controller,context:ctx}),
      plugins:{read:async id=>({services:id===broker.id?[{id:'execution-v2',contract:execution.executionContract,
        operations:Object.fromEntries(execution.executionOperations.map(op=>[op,backend+'_execution_v2_'+op]))}]:[]})},
      capabilities:{
        async subscribe(id,args,{signal}={}){
          calls.push({id,args});return native(id,args,signal);
        },
        async invoke(id,args,{signal}={}){
          calls.push({id,args});
          let value;
          if(id===broker.id+'#'+backend+'_execution_v2_subscribeQuotes')throw Error('Use subscription capability transport');
          if(id.startsWith(broker.id+'#'))value=await native(id,args,signal);
          else if(id.endsWith('#memory_trading_context'))value={risk_state:'documented',complete:true,risk_rules:[{id:'ips',version:1,
            confirmed_by:{type:'user_message'},content:JSON.stringify({schema:'sesame.account-risk/1',currency:spot?'USDT':'USD',max_order_notional:'100000'})}]};
          else if(id.endsWith('#backtrader_program_runtime'))value=await programRuntime();
          else if(id.endsWith('#backtrader_program_step')){
            python??=await pythonPort(root,resources);
            value=await python.step(args,signal);
          } else throw Error('Unexpected integration call '+id);
          return {type:'result',value};
        }
      }};
    return {host,tools:mapTools(createCapabilities(host)),native};
  }
  const main=port(context('main')), task=port(context('subagent')), service=createService(main.host);
  const api=(name,args)=>main.tools.get('trade_'+name)(args);
  const controllerAbort=new AbortController(),runs=[],runErrors=[];
  t.after(async()=>{
    controllerAbort.abort();await Promise.allSettled(runs);
    try{await python?.close();}finally{closeRecords(main.host);store.close();await rm(root,{recursive:true,force:true,maxRetries:8});}
  });
  const account=spot?(await main.native('sesame/binance#binance_execution_v2_identity',{})).account:venue.mechanics.identity().account;
  const bound=await api('bind',{action:'bind',operation_id:'bind',connection_id:backend,account_id:account.accountId??account.connectionId,environment});
  const binding={binding_id:bound.binding_id,binding_revision:bound.binding_revision}, repo=service.repository;
  let next=0;
  const create=extra=>api('plan',{...binding,action:'create',operation_id:'create-'+(++next),mode:'authorized',poll_ms:250,
    timer_interval_ms:60000,expires_at:new Date(Date.now()+60000).toISOString(),...extra});
  const command=(plan,action,fields={})=>api('plan',{plan_id:plan.plan_id,expected_revision:plan.revision,action,
    ...(action==='validate'?{}:{operation_id:action+'-'+(++next)}),...fields});
  function run(plan){
    const ctl=new AbortController(),signal=AbortSignal.any([ctl.signal,controllerAbort.signal]);
    const result=task.tools.get('active_plan_run')({plan_id:plan.plan_id},signal,{provenance:{caller:{pluginId:controller.id},workflow}});
    runs.push(result);result.catch(error=>runErrors.push(error.message));
    return async()=>{ctl.abort();await result;};
  }
  const record=plan=>repo.get('plans',plan.plan_id);
  const report=plan=>JSON.stringify({runErrors,plan:record(plan),events:repo.list('plan_events').map(e=>[e.kind,e.state,e.code]),operations:repo.list('plan_operations')}).slice(-6500);
  const order=async(plan,predicate=o=>o)=>until(async()=>{
    const status=await api('status',{binding_id:binding.binding_id,plan_id:plan.plan_id});
    return status.orders.find(predicate);
  },()=>report(plan));
  return {api,task,main,service,repo,record,report,store,venue,create,command,run,order,binding,bound,calls,addArtifact,
    setPolicy:(enabled,allow_live=false)=>store.setAutoTradingPolicy(sessionId,{enabled,allow_live}),
    authorization:plan=>store.get('trading_plan_authorization',digest([sessionId,plan.plan_id]),true)};
}

test('the conversation switch gates real authorization, built-in rules and live accounts; shadow uses the same worker',async t=>{
  for(const environment of ['demo','live']){
    const f=await fixture(t,{environment}),draft=await f.create({rule});
    assert.deepEqual(f.bound.auto_trading,{enabled:false,allow_live:false,updated_at:null});
    const checked=await f.command(draft,'validate');
    assert.equal(checked.validation.valid,true);
    assert.deepEqual(checked.verification,{syntax_checked:true,scenario_verified:false,backtested:false,shadow_checked:false});
    assert.equal(checked.auto_trading.runnable_now,false);
    await assert.rejects(f.command(draft,'activate'),error=>{
      assert.equal(error.code,'AUTO_TRADING_DISABLED');assert.match(error.details.recovery,/conversation auto-trading switch/i);return true;
    });
    assert.equal(f.authorization(draft),null);
    const shade=await f.command(await f.create({rule,mode:'shadow'}),'activate');
    const endShadow=f.run(shade);
    await until(()=>f.repo.list('plan_operations').some(op=>op.plan_id===shade.plan_id&&op.receipt?.state==='checked'),()=>f.report(shade));
    await endShadow();assert.equal(f.venue.writes.length,0);
    assert.equal(f.authorization(shade),null);
    f.setPolicy(true);
    if(environment==='live'){
      await assert.rejects(f.command(draft,'activate'),error=>{
        assert.equal(error.code,'LIVE_TRADING_DISABLED');assert.match(error.details.recovery,/live trading/i);return true;
      });
      f.setPolicy(true,true);
    }
    const active=await f.command(draft,'activate'), first=f.run(active);
    const placed=await f.order(active,o=>o.state==='working');
    await first();
    const restarted=f.run(active);await delay(350);await restarted();
    assert.equal(f.venue.writes.filter(w=>w.action==='submit').length,1);
    assert.equal(f.record(active).spec.programDigest,digest(['builtin.limit_order/1',rule]));
    const auth=f.authorization(active);
    assert.equal(auth.usedEntries,1);assert.equal(auth.scope.max_entries,1);
    assert.equal(auth.scope.max_notional,'30');assert.equal(auth.usedNotional,'30');
    assert.equal(typeof placed.broker_order_version,'string');assert.equal(typeof placed.order_version,'number');
    assert.ok(!f.calls.some(c=>/backtrader|market_read|data_snapshot/.test(c.id)));
    f.setPolicy(false);
    await f.command(active,'stop');
    assert.equal(f.authorization(active).active,false);
    assert.deepEqual(f.venue.writes.map(w=>w.action),['submit','cancel']);
  }
});

test('one entry supports partial fills, native protection, a shrinking amendment, manual limit exit and final cleanup with the switch off',async t=>{
  const f=await fixture(t);f.setPolicy(true);
  const active=await f.command(await f.create({rule:{...rule,stop_loss:price('9'),take_profit:price('11')}}),'activate');
  const finish=f.run(active), original=await f.order(active,o=>o.state==='working');await finish();
  f.setPolicy(false);
  const live=f.venue.orders.get(original.broker_order_ref);f.venue.fill(live,'1');
  const entry=await f.api('status',{binding_id:f.binding.binding_id,order_ref:original.order_ref,reconcile:true});
  assert.equal(entry.filled_qty,'1');assert.equal(entry.protection.state,'confirmed');
  assert.equal(entry.broker_order_version,live.version);
  const auth=f.authorization(active);
  const ctx={plan_id:active.plan_id,plan_revision:active.revision,epoch:active.epoch,scope_digest:auth.scope.subject_digest,
    authorization_id:auth.id,assertCurrent:()=>assert.equal(f.record(active).epoch,active.epoch)};
  const update={...f.binding,action:'modify',operation_id:'shrink',order_ref:entry.order_ref,expected_version:entry.order_version,patch:{quantity:shares('2')}};
  const expected=live.version;
  await f.service.order(update,ctx);
  assert.ok(f.venue.checks.some(c=>c.action==='modify'&&c.expectedVersion===expected));
  assert.equal(f.venue.writes.find(c=>c.action==='modify').expectedVersion,expected);
  const exit={plan_id:active.plan_id,expected_revision:active.revision,kind:'manual_exit',event_id:'exit',operation_id:'manual-exit',limit_price:price('9.9')};
  await assert.rejects(f.task.tools.get('trade_event')(exit),{code:'FORBIDDEN'});
  await assert.rejects(f.api('event',{...exit,operation_id:'overclose',event_id:'too-large',quantity:shares('2')}));
  const result=await f.api('event',exit);assert.equal(result.receipt.filled_qty,'1');
  assert.deepEqual(await f.api('event',exit),result);
  const reduce=f.venue.writes.find(w=>w.action==='submit'&&w.intent.reduce_only);
  assert.equal(reduce.intent.order_type,'limit');assert.equal(reduce.intent.limit_price,'9.9');assert.equal(reduce.intent.quantity,'1');
  assert.equal(reduce.intent.position_id,'P');assert.equal(reduce.authorization_id,auth.id);
  const cancelVersion=live.version;
  await f.command(active,'stop');
  assert.equal(f.venue.writes.find(c=>c.action==='cancel').expectedVersion,cancelVersion);
  assert.equal(f.authorization(active).usedEntries,1);assert.equal(f.authorization(active).active,false);
  const review=await f.api('review',{binding_id:f.binding.binding_id,plan_id:active.plan_id});
  assert.equal(review.fills.length,2);assert.equal(review.fees_by_currency.USD,'0.02');
  for(const key of ['signal_events','model_decisions','execution_slippage','fees'])assert.ok(Object.hasOwn(review.attribution,key),key);
  assert.equal(review.verification.backtested,false);
});

async function strategy(f,body,{triggers=['timer','semantic_event'],inputs={}}={}){
  const runtime=await programRuntime();
  return f.addArtifact({version:1,runtimeVersion:runtime.runtimeVersion,adapterDigest:runtime.adapterDigest,
    manifest:{strategyId:'integration.barless',entry:'rule.py:on_event',symbol:'SIM',quantityUnit:'shares',inputs,triggers},
    files:{'rule.py':body}},'strategy-'+digest(body).slice(7,15));
}
const scope={symbols:['SIM'],sides:['buy'],actions:['submit','modify','cancel','protect'],max_entries:1,
  max_quantity:'1',max_notional:'10',currency:'USD',protection:'native'};

test('real Python timer and semantic callbacks carry priced protection and a reduce-only limit through the broker wrapper without bars',async t=>{
  const f=await fixture(t);f.setPolicy(true);f.venue.data.fillEntries=true;
  const source=await strategy(f,[
    'def on_event(ctx,event):',
    '    order={"kind":"order_intent","symbol":"SIM","quantity":"1","quantityUnit":"shares","orderType":"limit","tif":"GTC"}',
    '    if event.kind=="timer" and not ctx.state.get("sent"):',
    '        ctx.state["sent"]=True',
    '        return [dict(order,side="buy",price="10",priceLimit="10",stopLoss="9",takeProfit="11",reduceOnly=False)]',
    '    if event.kind=="semantic_event":',
    '        return [dict(order,side="sell",price="9.9",priceLimit="9.9",positionId="P",reduceOnly=True)]',
    '    return []',
  ].join('\n'));
  const plan=await f.command(await f.create({strategy_ref:source,scope}),'activate'), finish=f.run(plan);
  await f.order(plan,o=>o.state==='filled');
  const buy=f.venue.writes.find(w=>w.action==='submit');
  assert.deepEqual([buy.intent.limit_price,buy.intent.price_limit,buy.intent.stop_loss,buy.intent.take_profit,buy.intent.tif],['10','10','9','11','GTC']);
  f.setPolicy(false);
  await f.api('event',{plan_id:plan.plan_id,expected_revision:plan.revision,event_id:'signal-exit',operation_id:'signal-exit',
    source_ref:source,occurred_at:new Date().toISOString(),payload:{action:'exit'}});
  const sell=await until(()=>f.venue.writes.find(w=>w.action==='submit'&&w.intent.side==='sell'),()=>f.report(plan));
  assert.deepEqual([sell.intent.limit_price,sell.intent.order_type,sell.intent.reduce_only,sell.intent.position_id],['9.9','limit',true,'P']);
  assert.equal(f.authorization(plan).usedEntries,1);
  assert.ok(!f.calls.some(c=>c.id.endsWith('#market_read')));
  await finish();
});

test('the Python step, controller order engine and host wrapper each reject market orders before native dispatch',async t=>{
  const f=await fixture(t);
  const source=await strategy(f,'def on_event(ctx,event):\n    return [{"kind":"order_intent","symbol":"SIM","side":"buy","quantity":"1","orderType":"market"}]');
  const draft=await f.create({strategy_ref:source,mode:'shadow'}),spec=f.record(draft).spec;
  const event={kind:'timer',id:'market-attempt',asOf:new Date().toISOString(),payload:{}};
  await assert.rejects(f.main.host.capabilities.invoke('sesame/backtrader#backtrader_program_step',{program_ref:source,adapter_digest:spec.adapterDigest,
    instance_id:'market-rejection',worker_mode:'resident',event}),/MARKET_ORDER_FORBIDDEN/);
  const intent={symbol:'SIM',side:'buy',order_type:'market',quantity:shares('1'),limit_price:price('10')};
  await assert.rejects(f.service.check({...f.binding,operation_id:'controller-market',action:'submit',intent}),{code:'MARKET_ORDER_FORBIDDEN'});
  const binding=f.service.binding(f.binding.binding_id).native;
  for(const action of ['check','submit'])await assert.rejects(f.main.native('sesame/mt5#mt5_execution_v2_'+action,
    {binding,operationId:'broker-market',intent:{...intent,quantity:'1',limit_price:'10'}}),{code:'MARKET_ORDER_FORBIDDEN'});
  assert.equal(f.venue.writes.length,0);
});

test('fresh two-sided quote pushes wake a barless strategy; stale ticks are discarded and polling continues on disconnect',async t=>{
  const f=await fixture(t);
  const submitted=Promise.withResolvers(), disconnect=Promise.withResolvers();
  const quote=(bid,ask,ms)=>({instrument:{sourceId:'fixture',instrumentId:'SIM'},time:{basis:'utc',unixMs:ms},
    bid:{status:'value',value:bid},ask:{status:'value',value:ask}});
  let closed=0;
  f.venue.data.stream=()=>({id:'test-feed',async close(){closed++;disconnect.resolve();},events:(async function*(){
    await submitted.promise;
    const at=Date.now();
    yield {type:'quotes.upsert',payload:{quotes:[quote('9.2','9.3',at)]}};
    yield {type:'quotes.upsert',payload:{quotes:[quote('8','8.1',at-10000)]}};
    await disconnect.promise;
  })()});
  const source=await strategy(f,'def on_event(ctx,event):\n    ctx.state["last_ask"]=ctx.quote.ask if ctx.quote else None\n    return []',
    {triggers:['quote'],inputs:{book:{kind:'quotes'}}});
  const plan=await f.command(await f.create({strategy_ref:source,mode:'shadow',instrument:{sourceId:'fixture',instrumentId:'SIM'}}),'activate');
  const finish=f.run(plan);
  try {
    await until(()=>f.venue.data.subscriptions>0,()=>f.report(plan));
    submitted.resolve();
    const ticks=()=>f.repo.list('plan_events').filter(e=>e.kind==='quote');
    const ask=value=>ticks().find(e=>e.state==='processed'&&e.payload.observation.snapshot.quote.ask===value);
    await until(()=>ask('9.3'),()=>f.report(plan));
    assert.ok(!ask('8.1'));
    f.venue.data.stream=undefined;f.venue.data.quote={bid:'9.6',ask:'9.7'};
    disconnect.resolve();
    await until(()=>ask('9.7'),()=>f.report(plan));
    assert.ok(!ticks().some(e=>e.payload.observation.snapshot.quote.ask==='8.1'));
    assert.ok(!f.calls.some(c=>c.id.endsWith('#market_read')));
  } finally {submitted.resolve();disconnect.resolve();await finish();}
  assert.ok(closed>0);
});

test('Binance Spot balance protection closes only the filled base asset at the slippage-adjusted tick with the switch off',async t=>{
  const spot=await spotTransport(t);
  // The HTTP fixture advances its virtual clock for signed-request pacing. Stamp each
  // actual response at the plan clock so the controller observes the same account age.
  spot.clock.set(Date.now());
  spot.overrides.push({match:()=>{spot.clock.set(Date.now());return false;}});
  const trades=[];
  let bid='49999.99',ask='50000.00',free='0',locked='0';
  spot.overrides.push({match:c=>c.path==='/api/v3/account',once:false,run:()=>response({uid:12345,accountType:'SPOT',canTrade:true,
    canWithdraw:false,permissions:['SPOT'],updateTime:Date.now(),balances:[{asset:'BTC',free,locked},{asset:'USDT',free:'10000',locked:'0'}]})});
  spot.overrides.push({match:c=>c.path==='/api/v3/myTrades',once:false,run:c=>response(trades.filter(t=>!c.params.orderId||String(t.orderId)===c.params.orderId))});
  spot.overrides.push({match:c=>c.path==='/api/v3/ticker/24hr',once:false,run:()=>response({symbol:'BTCUSDT',bidPrice:bid,askPrice:ask,lastPrice:bid,
    bidQty:'2',askQty:'2',closeTime:Date.now()})});
  const f=await fixture(t,{backend:'binance',environment:'testnet',spot});f.setPolicy(true);
  const input={kind:'limit_order',symbol:'BTCUSDT',side:'buy',quantity:{value:'0.001',unit:'base_asset'},limit_price:price('50000','USDT'),stop_loss:price('49000','USDT')};
  const plan=await f.command(await f.create({rule:input,scope:{protection:'software_managed',max_slippage_bps:25}}),'activate');
  const finish=f.run(plan);const entry=await f.order(plan,o=>o.state==='working');await finish();
  const row=[...spot.orders.values()][0];
  row.status='FILLED';row.executedQty='0.001';row.updateTime=Date.now();
  free='0.00040000';locked='0.00058000';
  trades.push({id:91,orderId:row.orderId,symbol:'BTCUSDT',qty:'0.001',price:'50000.00',commission:'0.00001',commissionAsset:'BTC',isBuyer:true,time:Date.now()});
  f.setPolicy(false);spot.clock.set(Date.now());
  const status=()=>f.api('status',{binding_id:f.binding.binding_id,order_ref:entry.order_ref,reconcile:true});
  const uncovered=await status();
  assert.equal(uncovered.protection.gap,'base_balance_does_not_cover_attributed_fills');
  locked='0.00059000';
  const filled=await status();
  assert.equal(filled.protection.state,'software_armed',JSON.stringify(filled.protection));
  assert.equal(filled.protection.strategy,'asset_balance');assert.equal(filled.protection.requested_qty,'0.00099');
  assert.equal(filled.protection.position_id,null);
  free='1.00099000';locked='0.10000000';
  bid='48000.19';ask='48000.20';spot.clock.set(Date.now());
  await f.service.maintain(f.binding.binding_id,'BTCUSDT');
  const submitted=spot.calls.filter(call=>call.path==='/api/v3/order'&&call.method==='POST');
  assert.equal(submitted.length,2,JSON.stringify(f.repo.list('protection')));
  const exit=submitted[1].params;
  assert.deepEqual([exit.type,exit.side,Decimal.normalize(exit.price),Decimal.normalize(exit.quantity)],['LIMIT','SELL','47880.18','0.00099']);
  const request=f.calls.find(c=>c.id.endsWith('_v2_submit')&&c.args.intent.reduce_only);
  assert.ok(request);assert.equal(request.args.intent.position_id,undefined);
  assert.equal(f.authorization(plan).usedEntries,1);
  await f.service.maintain(f.binding.binding_id,'BTCUSDT');
  assert.equal(spot.calls.filter(c=>c.path==='/api/v3/order'&&c.method==='POST').length,2);
  const nativeExit=[...spot.orders.values()].find(o=>o.side==='SELL');
  nativeExit.status='FILLED';nativeExit.executedQty=exit.quantity;nativeExit.updateTime=Date.now();free='1.00000000';
  trades.push({id:92,orderId:nativeExit.orderId,symbol:'BTCUSDT',qty:exit.quantity,price:exit.price,
    commission:'0',commissionAsset:'USDT',isBuyer:false,time:Date.now()});
  await f.api('status',{binding_id:f.binding.binding_id,operation_id:request.args.operationId,reconcile:true});
  await f.service.maintain(f.binding.binding_id,'BTCUSDT');
  const reconciled=await f.api('status',{binding_id:f.binding.binding_id,order_ref:entry.order_ref});
  assert.equal(reconciled.protection.state,'closed');
  const audit=await f.api('review',{binding_id:f.binding.binding_id,plan_id:plan.plan_id});
  assert.deepEqual(audit.fills.map(v=>[v.side,Decimal.normalize(v.quantity),v.position_id]),[['buy','0.001',null],['sell','0.00099',null]]);
  assert.equal(audit.fees_by_currency.BTC,'0.00001');
});

test('an oversized model input reports every eligible revision it cannot fit',()=>{
  const fixed={id:'frozen',revision:'1',digest:digest('window'),kind:'resource',schemaVersion:'1.0.0'};
  const definition={at:1,node:{choices:['hold']},prompt:'Use each observed revision.',evidence:{eventId:'e',news:{windowRef:fixed}}};
  const rows=['small','x'.repeat(12000),'tiny','y'.repeat(9000)].map((content,i)=>({ref:{sourceId:'feed',eventId:String(i),revision:3},content}));
  assert.throws(()=>fitNewsRows(definition,rows,{runId:'r'},fixed,{},4096),error=>{
    assert.equal(error.code,'MODEL_INPUT_BUDGET');
    assert.equal(error.statistics.observedEligibleCount,4);assert.equal(error.statistics.materializedCount,2);
    assert.deepEqual(error.statistics.omittedRefs,[rows[1].ref,rows[3].ref]);return true;
  });
});

test('a paused plan can cancel its own recovered venue ticket after the switch is off, while another plan keeps its order',async t=>{
  const f=await fixture(t);f.setPolicy(true);
  const {mechanics}=f.venue,submit=mechanics.submit,recover=mechanics.recover;
  let missed,releaseRecovery=false;
  mechanics.submit=args=>{
    const accepted=submit(args);
    if(!missed){missed=accepted;throw Error('Connection closed after the venue accepted the order');}
    return accepted;
  };
  mechanics.recover=(row,signal)=>row.operationId===missed?.operationId && !releaseRecovery?null:recover(row,signal);
  const activate=async()=>f.command(await f.create({rule}),'activate');
  const firstPlan=await activate(),end=f.run(firstPlan);
  const unknown=await f.order(firstPlan,o=>o.state==='unknown');await end();
  assert.ok(missed.orderRef);assert.equal(f.venue.orders.get(missed.orderRef).state,'working');
  assert.equal(unknown.broker_order_ref,null);
  const query={binding_id:f.binding.binding_id,operation_id:missed.operationId,reconcile:true};
  assert.equal((await f.api('status',query)).broker_accepted,null);
  releaseRecovery=true;
  const confirmed=await f.api('status',query);
  assert.equal(confirmed.order_ref,unknown.order_ref);assert.equal(confirmed.order_state,'working');
  assert.equal(confirmed.broker_order_ref,missed.orderRef);assert.equal(confirmed.broker_order_version,missed.version);
  const first={plan:firstPlan,order:confirmed},otherPlan=await activate(),endOther=f.run(otherPlan);
  const other={plan:otherPlan,order:await f.order(otherPlan,o=>o.state==='working')};await endOther();
  const paused=await f.command(first.plan,'pause');
  assert.equal(f.authorization(paused).active,false);
  assert.equal(f.authorization(other.plan).active,true);
  f.setPolicy(false);
  const ctx={plan_id:paused.plan_id,plan_revision:paused.revision,epoch:paused.epoch,authorization_id:f.authorization(paused).id,
    scope_digest:f.authorization(paused).scope.subject_digest,assertCurrent:()=>{}};
  await assert.rejects(f.service.order({...f.binding,action:'cancel',operation_id:'another-plans-order',
    order_ref:other.order.order_ref,expected_version:other.order.order_version},ctx));
  assert.equal(f.venue.writes.filter(w=>w.action==='cancel').length,0);
  const stopped=await f.command(paused,'stop');
  assert.equal(stopped.state,'stopped');
  assert.equal(f.authorization(paused).active,false);
  assert.equal(f.authorization(paused).usedEntries,1);
  assert.equal(f.venue.orders.get(first.order.broker_order_ref).state,'cancelled');
  assert.equal(f.venue.orders.get(other.order.broker_order_ref).state,'working');
  assert.deepEqual(f.venue.writes.filter(w=>w.action==='cancel').map(w=>w.orderRef),[first.order.broker_order_ref]);
  await f.command(other.plan,'cancel',{cancel_open_orders:false});
  assert.equal(f.authorization(other.plan).active,false);
  assert.equal(f.venue.orders.get(other.order.broker_order_ref).state,'working');
});

test('updating a draft fixes a new rule digest; resume rechecks the switch and natural expiry revokes authorization',async t=>{
  const wallClock=Date.now;let offset=0;
  t.mock.method(Date,'now',()=>wallClock()+offset);
  const f=await fixture(t);f.setPolicy(true);
  const draft=await f.create({rule});
  const changedRule={...rule,quantity:shares('1')};
  const expiry=Date.now()+10000;
  const updated=await f.command(draft,'update',{rule:changedRule,mode:'authorized',expires_at:new Date(expiry).toISOString()});
  const spec=f.record(updated).spec;
  assert.equal(spec.programDigest,digest(['builtin.limit_order/1',changedRule]));
  assert.equal(spec.scope.max_quantity,'1');assert.equal(spec.scope.max_notional,'10');
  const active=await f.command(updated,'activate'),paused=await f.command(active,'pause');
  f.setPolicy(false);
  await assert.rejects(f.command(paused,'resume'),{code:'AUTO_TRADING_DISABLED'});
  assert.equal(f.authorization(active).active,false);
  f.setPolicy(true);
  const resumed=await f.command(paused,'resume');
  assert.equal(resumed.epoch,active.epoch+1);
  const finish=f.run(resumed);
  await f.order(resumed,o=>o.state==='working');
  offset=expiry+1-wallClock();
  await until(()=>f.record(resumed).state==='expired' && !f.authorization(resumed).active,()=>f.report(resumed));
  await finish();
  assert.equal(f.authorization(resumed).usedEntries,1);
});

test('an expired plan with a filled position still allows manual_exit even with auto-trading off',async t=>{
  const wallClock=Date.now;let offset=0;
  t.mock.method(Date,'now',()=>wallClock()+offset);
  const f=await fixture(t);f.setPolicy(true);f.venue.data.fillEntries=true;
  const expiry=Date.now()+10000;
  const active=await f.command(await f.create({rule:{...rule,quantity:shares('1'),stop_loss:price('9'),take_profit:price('11')},expires_at:new Date(expiry).toISOString()}),'activate');
  const finish=f.run(active);
  await f.order(active,o=>o.state==='filled');
  offset=expiry+1-wallClock();
  await until(()=>f.record(active).state==='expired' && !f.authorization(active).active,()=>f.report(active));
  await finish();
  offset=expiry+60000-wallClock();
  f.setPolicy(false);
  const exit={plan_id:active.plan_id,expected_revision:active.revision,kind:'manual_exit',event_id:'post-expiry-exit',operation_id:'post-expiry-exit',limit_price:price('9.9')};
  const result=await f.api('event',exit);
  assert.equal(result.state,'processed');
  assert.equal(result.receipt.filled_qty,'1');
  const reduce=f.venue.writes.find(w=>w.action==='submit'&&w.intent.reduce_only);
  assert.equal(reduce.intent.side,'sell');
  assert.equal(reduce.intent.quantity,'1');
  assert.equal(reduce.intent.position_id,'P');
});
