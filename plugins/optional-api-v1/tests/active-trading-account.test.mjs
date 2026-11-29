import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '@sesame/plugin-sdk/protocol';
import { createService } from '../packages/active-trading/lib/service.js';
import { closeRecords } from '../packages/active-trading/lib/ledger.js';
import { createCapabilities } from '../packages/active-trading/index.js';
import { key } from '../packages/active-trading/lib/common.js';
import { planCapabilities } from '../packages/active-trading/lib/plan-runtime.js';

const actions=['identity','snapshot','check','submit','recover','modify','cancel','protect'];
async function fixture(t,initialTime=Date.now()) {
  const root=await mkdtemp(join(tmpdir(),'sesame-active-account-'));
  let at=initialTime, writes=0;
  const account={accountId:'fixture',server:'local',revision:'r1'}, identity={contract:'sesame.execution-adapter/2',backend:'mt5',account,revision:digest('fixture capabilities'),environment:'paper',accountModel:'stock',capabilities:{supportedOrderTypes:['limit','close'],supportedTif:['GTC'],attachedProtection:true,nativeOco:true,shortSelling:false,modifyFields:['quantity','limit_price']}};
  const snap={complete:true,account,balances:[{currency:'USD',available:'100'}],positions:[],orders:[],fills:[],quote:{bid:'9.9',ask:'10'},limits:{unit:'share',currency:'USD',contract_size:'1',quantity_step:'1',minimum_quantity:'1',price_step:'0.1'},gaps:[]};
  const state={identity,snap,rule:{schema:'sesame.account-risk/1',currency:'USD',max_order_notional:'100',max_open_notional:'100'},native:{},sent:[],grants:new Map()};
  const host={context:{kind:'main',sessionId:'owner',storageRoot:root},plugins:{read:async id=>({services:id==='sesame/mt5'?[{id:'execution-v2',contract:'sesame.execution-adapter/2',operations:Object.fromEntries(actions.map(n=>[n,'mt5_execution_v2_'+n]))}]:[]})},
    capabilities:{invoke:async(id,input)=>{
      let value;
      if(id.includes('memory_trading_context')) value={risk_state:'documented',complete:true,risk_rules:[{id:'r',version:1,confirmed_by:{type:'user_message'},content:JSON.stringify(state.rule)}]};
      else {
        const action=id.split('_v2_')[1];
        if(action==='identity') value=identity;
        else if(action==='snapshot') value={...snap,observed_at:at,quote:{...snap.quote,observed_at:at}};
        else if(action==='check') value=state.native.check ? await state.native.check(input) : {ok:true,check_action:input.action,check_basis:'native',notional:null,required_margin:null,currency:'USD',observation:{at}};
        else if(action==='recover') value=state.native.recover ? await state.native.recover(input) : {state:'unknown',submission_attempted:null,broker_accepted:null,fills:[]};
        else {
          state.sent.push({action,input});writes++;
          value=state.native[action]?await state.native[action](input):{state:'working',broker_accepted:true,submission_attempted:true,operationId:input.operationId,orderRef:'broker-'+input.operationId,fills:[]};
        }
      }
      return {type:'result',value};
    }},
    tradingGrants:{policy:()=>({enabled:true,allow_live:false,updated_at:initialTime}),
      revokePlan:({plan_id})=>({revoked:state.grants.delete(plan_id)}),
      verify:async input=>{
        const scope=state.grants.get(input.plan_id);
        assert.ok(scope && scope.subject_digest===input.scope_digest && input.authorization_id===input.plan_id,'Plan authorization is bound to the frozen scope');
        return {valid:true,already_consumed:false};
      }}};
  t.after(async()=>{closeRecords(host);await rm(root,{recursive:true,force:true,maxRetries:5});});
  const s=createService(host,()=>at), bind=await s.bind({action:'bind',connection_id:'mt5',account_id:'fixture',environment:'paper',operation_id:'bind'});
  const base={binding_id:bind.binding_id,binding_revision:bind.binding_revision};
  const intent=(quantity='3',extras={})=>({symbol:'S',side:'buy',order_type:'limit',quantity:{value:quantity,unit:'share'},limit_price:{value:'10',currency:'USD'},...extras});
  function submit(id,raw=intent()) {
    return s.order({...base,action:'submit',intent:raw,operation_id:id},plan('account-test'));
  }
  function plan(id) {
    const subject=digest('strategy-'+id);
    state.grants.set(id,{subject_digest:subject});
    return {plan_id:id,plan_revision:1,epoch:1,scope_digest:subject,authorization_id:id,assertCurrent:()=>{},protection:'native',strategy_ref:{id:'strategy'}};
  }
  return {s,host,state,base,intent,submit,plan,at:()=>at,move:()=>++at,advanceTo(next){assert.ok(next>at);at=next;},writes:()=>writes};
}
const fill=(id,quantity,over={})=>({fill_id:id,orderRef:'entry',symbol:'S',side:'buy',quantity,price:'9.8',fee:'0.1',fee_currency:'USD',position_id:'P',...over});
function working(ref='entry',fills=[]) {return {state:fills.length?'partially_filled':'working',submission_attempted:true,broker_accepted:true,orderRef:ref,fills};}

test('shadow preserves a native rejection code and does not fabricate a submission or reserve cash',async t=>{
  const f=await fixture(t);
  f.state.native.check=()=>({ok:false,native_check_retcode:10016,code:'NATIVE_PRECHECK_REJECTED',observation:{at:f.at()},currency:'USD'});
  const args={...f.base,action:'submit',operation_id:'native-rejected',intent:f.intent()};
  const result=await f.s.check(args);
  assert.equal(result.state,'native_rejected');assert.equal(result.native_check_retcode,10016);assert.equal(result.native_ok,false);
  assert.deepEqual(result.gaps,['NATIVE_PRECHECK_REJECTED']);assert.equal(result.submission_attempted,false);
  await assert.rejects(f.s.order(args,f.plan('rejected')),{code:'NATIVE_CHECK_FAILED'});
  assert.equal((await f.s.account(f.base)).reservations.length,0);assert.equal(f.writes(),0);
});

test('shadow review retains the pinned research, request, choice and blocked native preflight on their own observation clocks after restart',async t=>{
  const f=await fixture(t),repo=f.s.repository;
  const strategy={id:'project',revision:'2'},program={id:'program',revision:'3'},backtest={id:'backtest',revision:'5'};
  const request={id:'request',revision:'1'},answer={id:'answer',revision:'1'};
  const tick=f.at(),later=tick+40;
  const plan={id:'shadow',bindingId:f.base.binding_id,revision:1,epoch:1,state:'active',createdAt:tick,
    spec:{mode:'shadow',strategyRef:strategy,programRef:program,resultRef:backtest,programDigest:'digest',observedBacktest:true,startAt:tick,expiresAt:later},
    pendingModelRequests:[{requestKey:'r',requestRef:request,node:'gate',asOf:tick,deadline:later}]};
  repo.put('plans',plan);
  const event={id:'event-r',eventId:'model:r',plan_id:plan.id,kind:'model_result',epoch:1,at:tick,
    state:'queued',payload:{requestKey:'r',status:'completed',choice:'wait',availableAt:new Date(tick).toISOString(),observation:{requestRef:request,evidenceRef:answer,node:'gate'}}};
  const review=as_of=>f.s.review({...f.base,plan_id:plan.id,as_of});
  const observed=f.move();
  repo.put('plan_events',event);
  const originalObservation=review(observed);
  assert.equal(originalObservation.model_decisions[0].choice,'wait');
  assert.equal(originalObservation.plan_events[0].state,'queued');
  assert.equal(originalObservation.plan_events[0].evidence,null);
  const prepared=f.move();
  repo.put('plan_events',{...event,state:'processed',processed_at:prepared,evidence:{programRef:program,model:{requestRef:request,evidenceRef:answer,choice:'wait',availableAt:event.payload.availableAt}}});
  const op={id:'operation',plan_id:plan.id,epoch:1,state:'prepared',event:'model:r',intent:{kind:'order_intent',symbol:'S',side:'buy',quantity:'1'}};
  repo.put('plan_operations',op);
  const completed=f.move();
  repo.put('plan_operations',{...op,state:'done',receipt:{state:'risk_blocked',native_ok:true,native_check_retcode:0,native_code:'OK',
    observation:{symbol:'S',observed_at:completed,account:{private:'must not be published'}},gaps:['RULE_MISSING'],submission_attempted:false}});
  repo.put('plans',{...plan,state:'expired',pendingModelRequests:[]});
  const final=review(completed),batch=final.preflights[0];
  assert.deepEqual(final.strategy_refs,[strategy]);assert.deepEqual(final.program_refs,[program]);assert.deepEqual(final.backtest_refs,[backtest]);
  assert.deepEqual(final.decision_refs,[request,answer]);assert.equal(final.plan_snapshot.state,'expired');
  assert.deepEqual([final.fills.length,final.orders.length,final.gaps.length],[0,0,0]);
  assert.deepEqual([batch.native_check_retcode,batch.submission_attempted,batch.risk_blocks],[0,false,['RULE_MISSING']]);
  assert.equal(batch.observation.account,undefined);
  assert.equal(review(prepared).preflights[0].submission_attempted,null);
  assert.equal(review(prepared).plan_snapshot.state,'active');
  assert.equal(review(tick).model_decisions[0].choice,undefined);assert.equal(review(tick).model_decisions[0].status,'requested');
  assert.deepEqual(review(tick-1).gaps,['plan_unobserved_by_cutoff']);
  closeRecords(f.host);
  const reopened=createService(f.host,f.at);
  assert.deepEqual(reopened.review({...f.base,plan_id:plan.id,as_of:observed}),originalObservation);
  assert.deepEqual(reopened.review({...f.base,plan_id:plan.id,as_of:completed}),final);
  assert.equal(f.writes(),0);
});

test('six public tools share an immutable binding, policy, cash reservation and frozen point-in-time review',async t=>{
  const f=await fixture(t);
  assert.deepEqual(createCapabilities(f.host).filter(c=>c.name.startsWith('trade_')).map(c=>c.name).sort(),
    ['trade_account','trade_bind','trade_event','trade_plan','trade_review','trade_status']);
  const policy=f.host.tradingGrants.policy();
  assert.deepEqual((await f.s.bind({action:'list'})).auto_trading,policy);
  assert.deepEqual((await f.s.account(f.base)).auto_trading,policy);
  assert.deepEqual((await f.s.status(f.base)).auto_trading,policy);
  f.state.native.submit=()=>working();
  const placed=await f.submit('buy');
  assert.equal(placed.state,'working');assert.equal(placed.filled_qty,'0');assert.equal(placed.remaining_qty,'3');
  assert.equal((await f.s.account(f.base)).reservations[0].notional,'30');
  const at=f.at(), frozen=f.s.review({...f.base,receipt_id:placed.receipt_id,as_of:at});
  f.move();f.state.native.recover=()=>({...working('entry',[fill('d1','3')]),state:'filled'});
  const updated=await f.s.status({...f.base,operation_id:'buy',reconcile:true});
  assert.equal(updated.filled_qty,'3');assert.equal(updated.remaining_qty,'0');assert.equal(updated.state,'filled');
  await f.s.status({...f.base,operation_id:'buy',reconcile:true});
  const out=f.s.review({...f.base,receipt_id:placed.receipt_id,as_of:f.at()});
  assert.equal(out.fills.length,1);assert.equal(out.fees_by_currency.USD,'0.1');assert.equal(out.slippage_cost_by_currency.USD,'-0.6');
  assert.deepEqual(f.s.review({...f.base,receipt_id:placed.receipt_id,as_of:at}),frozen);
  assert.equal((await f.s.account(f.base)).reservations.length,0);assert.equal(f.writes(),1);
  const used=await f.s.order({...f.base,action:'submit',operation_id:'buy',intent:f.intent()},f.plan('account-test'));
  assert.equal(used.state,'filled');assert.equal(f.writes(),1);
  await assert.rejects(f.s.order({...f.base,action:'submit',operation_id:'buy',intent:f.intent('4')},f.plan('account-test')),{code:'IDEMPOTENCY_CONFLICT'});
});

test('three plans share one account dispatch and funds; opaque unknown cannot resend after reopening database',async t=>{
  const f=await fixture(t);
  let started,finish;const firstSeen=new Promise(r=>started=r), release=new Promise(r=>finish=r);
  f.state.native.submit=async()=>{started();await release;throw Error('response lost');};
  const a=f.s.order({...f.base,action:'submit',operation_id:'one',intent:f.intent('8')},f.plan('A'));
  await firstSeen;
  const b=f.s.order({...f.base,action:'submit',operation_id:'two',intent:f.intent('8')},f.plan('B'));
  const m=f.s.order({...f.base,action:'submit',operation_id:'three',intent:f.intent('8')},f.plan('C'));
  for(const error of await Promise.allSettled([b,m])) assert.equal(error.reason.code,'ACCOUNT_BUSY');
  finish();const unknown=await a;assert.equal(unknown.state,'unknown');assert.equal(f.writes(),1);
  closeRecords(f.host);
  const reopened=createService(f.host,f.at);
  const result=await reopened.order({...f.base,action:'submit',operation_id:'one',intent:f.intent('8')},f.plan('A'));
  assert.equal(result.state,'unknown');assert.equal(f.writes(),1);
  await assert.rejects(reopened.order({...f.base,action:'submit',operation_id:'two',intent:f.intent('8')},f.plan('B')),{code:'ACCOUNT_FROZEN'});
  f.state.native.recover=()=>working();
  assert.equal((await reopened.status({...f.base,operation_id:'one',reconcile:true})).state,'working');
  await assert.rejects(reopened.order({...f.base,action:'submit',operation_id:'two',intent:f.intent('8')},f.plan('B')),{code:'INSUFFICIENT_FUNDS'});
  assert.equal(f.writes(),1);
});

test('a T-day unknown order survives a T+1 restart, expires queued risk and reconciles the original fill and protected net position',async t=>{
  const submittedAt=Date.parse('2026-11-24T23:59:40.000Z'), expiresAt=Date.parse('2026-11-25T00:00:00.000Z');
  const dayTCutoff=expiresAt-1, tradeAt=Date.parse('2026-11-25T00:00:02.000Z'), recoveryAt=Date.parse('2026-11-25T09:30:00.000Z');
  const f=await fixture(t,submittedAt), ctx=f.plan('overnight'), repo=f.s.repository;
  const key={...f.base,operation_id:'entry-T'}, prices={stop_loss:{value:'9',currency:'USD'},take_profit:{value:'11',currency:'USD'}};
  const buy={...key,action:'submit',intent:f.intent('2',prices)};
  // These are the scheduler rows that exist at a stop between intent preparation and dispatch.
  // The order itself crosses the real order service and WAL before its transport reply is lost.
  repo.put('plans',{id:ctx.plan_id,owner:'owner',ownerSessionId:'owner',bindingId:f.base.binding_id,
    bindingRevision:f.base.binding_revision,state:'active',revision:1,epoch:1,createdAt:submittedAt,authorization_id:ctx.authorization_id,
    spec:{mode:'authorized',instrument:{instrumentId:'S'},startAt:submittedAt,expiresAt},cursor:{},processed:0,pendingModelRequests:[]});
  for(const id of [key.operation_id,'late-buy'])repo.put('plan_operations',{id,plan_id:ctx.plan_id,epoch:1,state:'prepared',intent:{symbol:'S',side:'buy'}});
  f.state.native.submit=()=>{throw Error('Transport disconnected after sending the original order');};
  const lost=await f.s.order(buy,ctx);
  assert.equal(lost.state,'unknown');assert.equal(lost.submission_attempted,null);assert.equal(lost.broker_order_ref,null);
  assert.equal(repo.get('operations',lost.receipt_id).state,'unknown');
  assert.equal((await f.s.account(f.base)).reservations[0].quantity,'2');
  f.advanceTo(dayTCutoff);
  const reviewAt=(service,cutoff)=>service.review({...f.base,receipt_id:lost.receipt_id,as_of:cutoff});
  const oldReview=reviewAt(f.s,dayTCutoff);
  assert.equal(oldReview.orders[0].state,'unknown');assert.deepEqual(oldReview.fills,[]);
  assert.deepEqual(oldReview.protections,[]);
  closeRecords(f.host);

  f.advanceTo(recoveryAt);
  assert.notEqual(new Date(submittedAt).toISOString().slice(0,10),new Date(f.at()).toISOString().slice(0,10));
  const restored=createService(f.host,f.at);
  assert.ok(f.state.grants.has(ctx.plan_id));
  const workflow={runId:'new-process-run',sessionId:'task-after-midnight',ownerSessionId:'owner'};
  const task={...f.host,context:{...f.host.context,kind:'subagent',...workflow}};
  const runner=planCapabilities(task,restored);
  const ended=await runner.active_plan_run({plan_id:ctx.plan_id},{execution:{provenance:{caller:{pluginId:'sesame/active-trading'},workflow}}});
  assert.equal(ended.state,'expired');
  assert.equal(f.state.grants.has(ctx.plan_id),false);
  assert.equal(restored.repository.get('plan_operations',key.operation_id).state,'needs_reconciliation');
  const discarded=restored.repository.get('plan_operations','late-buy');
  assert.deepEqual([discarded.state,discarded.code],['expired','PLAN_WINDOW_CLOSED']);
  assert.equal(restored.repository.list('operations').length,1);
  const replayed=await restored.order(buy,ctx);
  assert.deepEqual([replayed.receipt_id,replayed.order_ref,replayed.state,replayed.submission_attempted],[lost.receipt_id,lost.order_ref,'unknown',null]);
  assert.deepEqual(reviewAt(restored,dayTCutoff),oldReview);

  const requests=[],deal=fill('overnight-2001','2',{orderRef:'overnight-1001',time:tradeAt});
  f.state.native.recover=input=>{
    requests.push(input.operationId);
    return {state:'filled',submission_attempted:true,broker_accepted:true,orderRef:deal.orderRef,fills:[deal]};
  };
  f.state.snap.positions=[{position_id:'P',symbol:'S',side:'buy',quantity:'2',available_quantity:'2',stop_loss:'9',take_profit:'11'}];
  const reported=await restored.status({...key,reconcile:true});
  assert.equal(reported.receipt_id,lost.receipt_id);assert.equal(reported.order_ref,lost.order_ref);
  assert.equal(reported.broker_order_ref,deal.orderRef);assert.equal(reported.filled_qty,'2');
  assert.deepEqual([reported.protection.state,reported.protection.position_id,reported.protection.covered_qty],['confirmed','P','2']);
  await restored.maintain(f.base.binding_id,'S');
  const observed=await restored.account({...f.base,symbols:['S']});
  assert.deepEqual(observed.positions.map(p=>[p.position_id,p.side,p.quantity]),[['P','buy','2']]);
  assert.deepEqual(observed.unsettled_fills,[]);assert.deepEqual(observed.reservations,[]);
  assert.deepEqual(restored.repository.list('fill_positions').map(p=>[p.symbol,p.net_qty]),[['S','2']]);
  assert.equal((await restored.order(buy,ctx)).receipt_id,lost.receipt_id);
  await restored.status({...key,reconcile:true});
  const today=reviewAt(restored,recoveryAt);
  assert.deepEqual(today.fills.map(v=>[v.fill_id,v.orderRef,v.time]),[[deal.fill_id,deal.orderRef,tradeAt]]);
  assert.equal(today.fees_by_currency.USD,'0.1');
  assert.deepEqual(today.protections.map(p=>[p.state,p.covered_qty]),[['confirmed','2']]);
  assert.deepEqual(reviewAt(restored,recoveryAt-1).fills,[]);
  assert.deepEqual(reviewAt(restored,dayTCutoff),oldReview);
  assert.ok(requests.length>=2 && requests.every(id=>id===key.operation_id));
  assert.deepEqual(f.state.sent.map(({action,input})=>[action,input.operationId]),[['submit',key.operation_id]]);
});

test('partial fills, cancellation and a racing late fill resize real position protection and freeze ambiguous OCO',async t=>{
  const f=await fixture(t),ctx=f.plan('P1'),native=f.state.native,positions=f.state.snap.positions;
  const protection={stop_loss:{value:'9',currency:'USD'},take_profit:{value:'11',currency:'USD'}};
  const protectQty=[];
  function position(qty){positions.splice(0,positions.length,{position_id:'P',symbol:'S',side:'buy',quantity:qty,available_quantity:qty,stop_loss:null,take_profit:null});}
  native.submit=()=>{position('4');return working('entry',[fill('f1','4')]);};
  native.protect=({intent})=>{protectQty.push(intent.quantity);Object.assign(positions[0],{stop_loss:'9',take_profit:'11'});return {state:'working',protection:{state:'confirmed',position_id:'P',quantity:intent.quantity,stop_loss:'9',take_profit:'11'}};};
  const first=await f.s.order({...f.base,action:'submit',operation_id:'entry',intent:f.intent('10',protection)},ctx);
  assert.equal(first.order_state,'partially_filled');assert.equal(first.protection.covered_qty,'4');assert.deepEqual(protectQty,['4']);
  assert.equal((await f.s.account(f.base)).reservations[0].quantity,'6');
  f.state.snap.orders.push({orderRef:'entry',symbol:'S',side:'buy',quantity:'10',remaining_quantity:'6',state:'partially_filled',version:'broker-v1'});
  native.cancel=()=>{position('6');return {state:'cancelled',orderRef:'entry',broker_accepted:true,submission_attempted:true,fills:[fill('f1','4'),fill('f2','2')]};};
  f.move();
  const cancel=await f.s.order({...f.base,action:'cancel',operation_id:'cancel',order_ref:first.order_ref,expected_version:first.order_version},ctx);
  assert.equal(cancel.order_state,'cancelled');assert.equal(cancel.filled_qty,'6');assert.equal(cancel.protection.covered_qty,'6');assert.deepEqual(protectQty,['4','6']);
  assert.equal((await f.s.account(f.base)).reservations.length,0);
  positions[0].protection_state='unknown';
  native.recover=()=>({state:'cancelled',orderRef:'entry',broker_accepted:true,submission_attempted:true,fills:[fill('f1','4'),fill('f2','2')]});
  await f.s.status({...f.base,operation_id:'entry',reconcile:true});
  const mystery=await f.s.status({...f.base,operation_id:'entry'});assert.equal(mystery.protection.state,'unknown');
  await assert.rejects(f.s.order({...f.base,action:'submit',operation_id:'unsafe',intent:f.intent('1')},f.plan('P2')),{code:'ACCOUNT_FROZEN'});
  positions[0].protection_state='confirmed';
  const recovered=await f.s.status({...f.base,operation_id:'entry',reconcile:true});assert.equal(recovered.protection.covered_qty,'6');
  const events=f.s.events(f.base.binding_id,'P1',0,100).items.filter(e=>e.type==='fill');
  assert.deepEqual(events.map(e=>e.payload.fill_id),['f1','f2']);assert.deepEqual(protectQty,['4','6']);
});

test('pre-dispatch WAL recovery proves no native submission; unresolved narrative policy, wrong currency and binding drift reject',async t=>{
  const f=await fixture(t);
  f.state.rule={text:'avoid excessive risk'};
  await assert.rejects(f.submit('a'),{code:'RISK_POLICY_UNRESOLVED'});assert.equal(f.writes(),0);
  const shadow=await f.s.check({...f.base,operation_id:'shadow',intent:f.intent()});
  assert.equal(shadow.state,'risk_blocked');assert.equal(shadow.submission_attempted,false);
  f.state.rule={schema:'sesame.account-risk/1',currency:'USD',max_order_notional:'100'};
  await assert.rejects(f.submit('bad',f.intent('2',{limit_price:{value:'10',currency:'EUR'}})),{code:'INVALID_ARGUMENT'});
  f.state.native.submit=()=>working();
  const o=await f.submit('prepared');
  const repo=f.s.repository,op=repo.get('operations',o.receipt_id);
  repo.transaction(()=>{repo.put('operations',{...op,state:'prepared',submission_attempted:false,broker_accepted:null});repo.put('orders',{...repo.get('orders',op.order_ref),state:'prepared',broker_order_ref:null});});
  const before=f.writes(), restored=await f.s.status({...f.base,operation_id:'prepared',reconcile:true});
  assert.equal(restored.state,'rejected');assert.equal(restored.submission_attempted,false);assert.equal(f.writes(),before);
  f.state.identity.revision=digest('upgraded');
  await assert.rejects(f.submit('drift'),{code:'BINDING_CHANGED'});
});


test('confirmed modify uses the native ticket revision and releases only the amount freed by a confirmed reduction',async t=>{
  const f=await fixture(t),ctx=f.plan('edit');
  f.state.native.submit=()=>working();
  const result=await f.s.order({...f.base,action:'submit',operation_id:'buy',intent:f.intent('8')},ctx);
  f.state.snap.orders=[{orderRef:'entry',symbol:'S',side:'buy',quantity:'8',remaining_quantity:'8',state:'working',version:'native-version'}];
  const actions=[], edited={...f.base,order_ref:result.order_ref,expected_version:result.order_version,patch:{quantity:{value:'3',unit:'share'}}};
  f.state.native.check=input=>{actions.push(input.action);assert.equal(input.orderRef,'entry');assert.equal(input.expectedVersion,'native-version');
    return {ok:true,check_action:input.action,check_basis:'venue_rules',currency:'USD',observation:{at:f.at()},notional:'30'};};
  const preview=await f.s.check({...edited,action:'modify',operation_id:'check-amendment'});
  assert.deepEqual([preview.check_action,preview.check_basis,preview.native_ok,preview.preflight_ok],['modify','venue_rules',null,true]);
  const shadow=await f.s.check({...f.base,action:'cancel',order_ref:result.order_ref,expected_version:result.order_version,operation_id:'shadow-cancel'});
  assert.deepEqual([shadow.check_action,shadow.state,shadow.submission_attempted],['cancel','checked',false]);
  f.state.native.check=()=>({ok:true,check_action:'submit',check_basis:'native',currency:'USD',observation:{at:f.at()}});
  const absent=await f.s.check({...edited,action:'modify',operation_id:'no-target-preflight'});
  assert.deepEqual([absent.native_ok,absent.check_basis,absent.gaps],[null,'unavailable',['NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE']]);
  await assert.rejects(f.s.order({...edited,action:'modify',operation_id:'no-target-send'},ctx),{code:'NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE'});
  f.state.native.check=input=>{actions.push(input.action);assert.equal(input.expectedVersion,'native-version');return {ok:true,check_action:input.action,check_basis:'native',currency:'USD',observation:{at:f.at()},notional:'30',native_check_retcode:0};};
  f.state.native.modify=input=>{assert.equal(input.expectedVersion,'native-version');return {state:'modified',broker_accepted:true,submission_attempted:true,orderRef:'entry',fills:[]};};
  const changed=await f.s.order({...f.base,action:'modify',operation_id:'smaller',order_ref:result.order_ref,expected_version:result.order_version,patch:{quantity:{value:'3',unit:'share'}}},ctx);
  assert.deepEqual(actions,['modify','cancel','modify']);assert.equal(f.writes(),2);
  assert.equal(changed.remaining_qty,'3');assert.equal((await f.s.account(f.base)).reservations[0].notional,'30');
  await assert.rejects(f.s.order({...f.base,action:'modify',operation_id:'stale',order_ref:result.order_ref,expected_version:result.order_version,patch:{quantity:{value:'2',unit:'share'}}},ctx),{code:'REVISION_CONFLICT'});
});

test('explicit local protection closes the actually filled position through the same account writer and never calls native protect',async t=>{
  const f=await fixture(t),ctx={...f.plan('soft'),protection:'software_managed'};
  f.state.identity.capabilities.attachedProtection=false;
  const fills=[fill('in','2')];let closing=0;
  f.state.native.submit=args=>{
    if(args.intent.side==='buy'){
      assert.equal(args.intent.stop_loss,undefined);
      f.state.snap.positions=[{position_id:'P',symbol:'S',side:'buy',quantity:'2',available_quantity:'2'}];
      return {...working('entry',fills),state:'filled'};
    }
    closing++;assert.equal(args.intent.quantity,'2');assert.equal(args.intent.position_id,'P');
    f.state.snap.positions=[];
    return {state:'filled',orderRef:'exit',submission_attempted:true,broker_accepted:true,fills:[fill('out','2',{orderRef:'exit',side:'sell',price:'8.9'})]};
  };
  const entry=await f.s.order({...f.base,action:'submit',operation_id:'protected',intent:f.intent('2',{stop_loss:{value:'9',currency:'USD'}}),protection:'software_managed'},ctx);
  assert.equal(entry.protection.state,'software_armed');assert.equal(entry.protection.covered_qty,'0');
  f.state.snap.quote={bid:'8.9',ask:'9'};
  await f.s.maintain(f.base.binding_id,'S');await f.s.maintain(f.base.binding_id,'S');
  assert.equal(closing,1);assert.equal((await f.s.status({...f.base,operation_id:'protected'})).protection.state,'closed');
  assert.equal(f.state.sent.filter(c=>c.action==='protect').length,0);
});


test('broker-originated partial and final SL/TP exit deals join the position ledger and frozen review by actual native fill ID',async t=>{
  const f=await fixture(t),ctx=f.plan('broker-exit');
  const prices={stop_loss:{value:'9',currency:'USD'},take_profit:{value:'11',currency:'USD'}};
  const entry=fill('entry-deal','4'), p={position_id:'P',symbol:'S',side:'buy',quantity:'4',available_quantity:'4',stop_loss:'9',take_profit:'11'};
  f.state.native.submit=()=>{f.state.snap.positions=[p];return {...working('entry',[entry]),state:'filled'};};
  const placed=await f.s.order({...f.base,action:'submit',operation_id:'buy',intent:f.intent('4',prices)},ctx);
  assert.equal(placed.protection.covered_qty,'4');
  f.state.snap.fill_coverage={kind:'native_position_deals',position_id:'P',complete:true};
  const a=fill('stop-fill-1','1',{orderRef:'sl-order',side:'sell',price:'9'}),z=fill('stop-fill-2','3',{orderRef:'sl-order',side:'sell',price:'8.8'});
  f.state.snap.fills=[entry,a];p.quantity='3';f.move();
  await f.s.maintain(f.base.binding_id,'S');assert.equal((await f.s.status({...f.base,operation_id:'buy'})).protection.covered_qty,'3');
  f.state.snap.fills=[entry,a,z];f.state.snap.positions=[]; f.move();
  await f.s.maintain(f.base.binding_id,'S');
  assert.equal((await f.s.status({...f.base,operation_id:'buy'})).protection.state,'closed');
  const review=f.s.review({...f.base,receipt_id:placed.receipt_id,as_of:f.at()});
  assert.deepEqual(review.fills.map(f=>f.fill_id),['entry-deal','stop-fill-1','stop-fill-2']);
  assert.equal(review.closed_position_gross_pnl_by_currency.USD,'-3.8');assert.equal(review.fees_by_currency.USD,'0.3');
  assert.equal(f.writes(),1);
});


test('a snapshot taken before a competing immediate fill cannot reuse the released funds, including while the broker position lags',async t=>{
  const f=await fixture(t), slow=f.plan('later'), fast=f.plan('first');
  const verify=f.host.tradingGrants.verify;let mark,release;
  const waiting=new Promise(r=>mark=r),go=new Promise(r=>release=r);
  f.host.tradingGrants.verify=async req=>{if(req.operationId==='slow'){mark();await go;}return verify(req);};
  f.state.native.submit=()=>({...working('entry',[fill('immediate','8')]),state:'filled'});
  const stale=f.s.order({...f.base,action:'submit',operation_id:'slow',intent:f.intent('8')},slow);
  await waiting;
  await f.s.order({...f.base,action:'submit',operation_id:'fast',intent:f.intent('8')},fast);
  release();await assert.rejects(stale,{code:'SNAPSHOT_SUPERSEDED'});
  await assert.rejects(f.s.order({...f.base,action:'submit',operation_id:'another',intent:f.intent('3')},slow),{code:'POSITION_NOT_RECONCILED'});
  assert.equal(f.writes(),1);assert.equal((await f.s.account(f.base)).unsettled_fills[0].expected_net,'8');
  f.state.snap.positions=[{symbol:'S',position_id:'P',side:'buy',quantity:'8',available_quantity:'8'}];
  f.move();await f.s.maintain(f.base.binding_id,'S');
  assert.equal((await f.s.account(f.base)).unsettled_fills.length,0);
  await assert.rejects(f.s.order({...f.base,action:'submit',operation_id:'another',intent:f.intent('3')},slow),{code:'RISK_LIMIT'});
  assert.equal(f.writes(),1);
});

test('pre-submit broker rejection codes and messages project through order receipt, status, reconcile and review',async t=>{
  const f=await fixture(t), ctx=f.plan('stale-reject');
  f.s.repository.put('plans',{id:ctx.plan_id,binding_id:f.base.binding_id,state:'active',revision:1,epoch:1});
  const nativeReject={state:'rejected',submission_attempted:false,broker_accepted:false,code:'STALE_QUOTE',
    message:'Latest native quote is stale (age_ms=31000)',fills:[],evidence:{commandId:'cmd-1',code:'STALE_QUOTE',message:'Latest native quote is stale (age_ms=31000)',retcode:null}};
  f.state.native.submit=()=>nativeReject;
  f.state.native.recover=()=>nativeReject;
  const res=await f.s.order({...f.base,action:'submit',operation_id:'stale-op',intent:f.intent('1')},ctx);
  assert.equal(res.state,'rejected');
  assert.equal(res.submission_attempted,false);
  assert.equal(res.rejection_code,'STALE_QUOTE');
  assert.match(res.rejection_message,/age_ms=31000/);
  const byPlan=await f.s.status({...f.base,plan_id:ctx.plan_id});
  assert.equal(byPlan.orders[0].rejection_code,'STALE_QUOTE');
  assert.match(byPlan.orders[0].rejection_message,/age_ms=31000/);
  const byOp=await f.s.status({...f.base,operation_id:'stale-op',reconcile:true});
  assert.equal(byOp.rejection_code,'STALE_QUOTE');
  const review=f.s.review({...f.base,plan_id:ctx.plan_id,as_of:f.at()});
  assert.equal(review.orders[0].rejection_code,'STALE_QUOTE');
  assert.match(review.orders[0].rejection_message,/age_ms=31000/);
});

