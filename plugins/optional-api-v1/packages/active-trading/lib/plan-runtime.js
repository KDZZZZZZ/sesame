import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { amount, digest, demand, identifier, key, owner, time } from './common.js';
import { preparePlan } from './plan-inputs.js';
import { planDriver } from './plan-driver.js';
import { newsBatches } from './plan-news.js';
import { planVerification } from './plan-review.js';

const workers=new Map();
const commands=new Map();
const runner='sesame/active-trading#active_plan_run';
const terminal=new Set(['expired','stopped']);
const modelUnit={margin_lots:'lot',cash_shares:'share',equity_shares:'share',stock_shares:'share',spot_balances:'base_asset',spot_multiasset:'base_asset',spot_multi_asset:'base_asset'};
const unit=value=>({lots:'lot',lot:'lot',shares:'share',share:'share',units:'base_asset',base_asset:'base_asset'}[value]);
const needsAck=e=>(e.deliveryIds || e.deliveryId) && !e.acked && ['processed','expired'].includes(e.state);
function closeQueue(repo,plan,at) {
  for(const e of repo.list('plan_events').filter(e=>e.plan_id===plan.id && e.epoch===plan.epoch)) {
    if(['queued','failed'].includes(e.state)) {
      repo.put('plan_events',{...e,state:'expired',prior_state:e.state,updated_at:at});
      if(e.deliveryIds || e.deliveryId)plan.ackPending=true;
    }else if(needsAck(e))plan.ackPending=true;
  }
  const account=repo.get('bindings',plan.bindingId,true)?.accountKey;
  for(const op of repo.list('plan_operations').filter(o=>o.plan_id===plan.id && o.epoch===plan.epoch && o.state==='prepared')){
    const native=account && repo.get('operations',key(account,op.id),true);
    repo.put('plan_operations',{...op,state:native?'needs_reconciliation':'expired',
      code:native?'RECONCILIATION_REQUIRED':'PLAN_WINDOW_CLOSED',updated_at:at});
  }
}

const expiresAt=p=>Math.min(p.spec.expiresAt,p.spec.scope?.expires_at ?? p.spec.expiresAt);

function view(p,checked) {
  return {plan_id:p.id,binding_id:p.bindingId,revision:p.revision,epoch:p.epoch,state:p.state,mode:p.spec.mode,
    ...(p.spec.rule?{rule:p.spec.rule}:{strategy_ref:p.spec.strategyRef}),result_ref:p.spec.resultRef,expires_at:expiresAt(p),processed:p.processed,
    verification:planVerification(p),auto_trading:checked.auto_trading,
    last_event:p.lastEvent ?? null,last_error:p.lastError ?? null,coverage:p.coverage ?? null,validation:checked};
}
function grantScope(p,binding) {
  const scope=p.spec.scope;
  demand(scope && Array.isArray(scope.actions) && Array.isArray(scope.sides) && Array.isArray(scope.symbols) &&
    scope.symbols.includes(p.spec.instrument.instrumentId),'INVALID_SCOPE','Specify symbols, actions, sides, maximum quantity, notional, currency and operation count.');
  return {kind:'plan',binding:binding.native,subject_digest:digest([p.id,p.bindingRevision,p.spec]),
    symbols:scope.symbols,sides:scope.sides,actions:scope.actions,max_quantity:scope.max_quantity,max_notional:scope.max_notional,
    currency:scope.currency,max_entries:scope.max_entries,
    ...(scope.max_cumulative_notional==null?{}:{max_cumulative_notional:scope.max_cumulative_notional}),
    expires_at:expiresAt(p),protection:scope.protection ?? 'none'};
}
function validation(p,binding,policy,at) {
  const gaps=[],caps=binding.identity.capabilities,kind=unit(p.spec.quantityUnit);
  if (binding.binding_revision!==p.bindingRevision) gaps.push('BINDING_CHANGED');
  const expectedUnit=binding.identity.limits?.unit ?? binding.identity.unit ?? modelUnit[binding.identity.accountModel];
  if (!kind || expectedUnit!==kind) gaps.push('QUANTITY_UNIT');
  if (p.spec.mode==='authorized') {
    try { const scope=grantScope(p,binding);
      const positive=v=>typeof v==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v) && /[1-9]/.test(v);
      if (!positive(scope.max_quantity) || !positive(scope.max_notional) || (scope.max_cumulative_notional!==undefined && !positive(scope.max_cumulative_notional))
        || !/^[A-Z0-9]{2,12}$/.test(scope.currency ?? '') || !Number.isInteger(scope.max_entries) || scope.max_entries<1 || scope.max_entries>10000) gaps.push('AUTHORIZATION_LIMITS');
      if(scope.protection==='native' && !(caps.attachedProtection || caps.nativeOco || caps.nativeSLTP || caps.nativeProtection || caps.attached_sltp)) gaps.push('NATIVE_PROTECTION_UNAVAILABLE');
    } catch {gaps.push('AUTHORIZATION_SCOPE');}
  }
  const enabled=policy?.enabled===true,allow_live=policy?.allow_live===true;
  const runnable_now=!gaps.length && ['draft','active','paused'].includes(p.state) && at>=p.spec.startAt && at<expiresAt(p)
    && (p.spec.mode==='shadow' || enabled && (binding.native.environment!=='live' || allow_live));
  return {valid:!gaps.length,gaps,quantity_unit:kind,capabilities:caps,model_budget:p.spec.modelBudget,
    verification:planVerification(p),auto_trading:{...policy,enabled,allow_live,runnable_now}};
}

function mergePollCursor(previous,next,lane) {
  const owns=name=>name.startsWith('model:')===(lane==='model');
  const retained=Object.entries(previous.errors??{}).filter(([name])=>!owns(name));
  const incoming=Object.entries(next.errors??{}).filter(([name])=>owns(name));
  const errors=Object.fromEntries([...retained,...incoming]);
  if(lane==='model')return {...previous,modelJobs:next.modelJobs,errors};
  const snapshot=latestQuote(previous.snapshot,next.snapshot);
  return {...next,...(snapshot?{snapshot}:{}),modelJobs:previous.modelJobs??{},errors};
}
function latestQuote(previous,next) {
  if(!previous || !next)return next ?? previous;
  return next.quote.sourceTimeMs>previous.quote.sourceTimeMs
    || next.quote.sourceTimeMs===previous.quote.sourceTimeMs && next.at>previous.at ? next : previous;
}

function start(host,services) {
  const root=host.context.storageRoot;
  if (workers.has(root)) return workers.get(root);
  const lifetime=new AbortController(), pending=new Map(),scope=new AsyncResource('sesame.active-trading.plans');
  const service={async close(){lifetime.abort();clearInterval(timer);await Promise.allSettled(pending.values());scope.emitDestroy();workers.delete(root);},lifetime};
  workers.set(root,service);
  function wake(){
    for(const p of services.repository.list('plans')) {
      if((p.state!=='active' && (!p.ackPending || p.ackRetryAt>services.now())) || pending.has(p.id) || p.spec.startAt>services.now()) continue;
      const work=scope.runInAsyncScope(async()=>{
        const admitted=await host.capabilities.invoke(runner,{plan_id:p.id},{operationId:'watch-'+randomUUID(),signal:lifetime.signal,
          task:{sessionId:p.owner,title:'策略观察 · '+p.spec.instrument.instrumentId,output:{type:'none'}}});
        demand(admitted.type==='run','WORKFLOW_UNAVAILABLE','Strategy observation needs an owning host task.');
        while(!lifetime.signal.aborted) {
          const result=await host.runs.wait(admitted.run,{until:'settled',timeoutMs:30000,signal:lifetime.signal});
          if(result.reason!=='timeout') break;
        }
      });
      pending.set(p.id,work);
      work.catch(error=>{
        if(lifetime.signal.aborted) return;
        services.repository.transaction(()=>{const row=services.repository.get('plans',p.id);if(row.epoch===p.epoch){
          row.lastError={code:error.code ?? 'WORKFLOW_INTERRUPTED',at:services.now()};services.repository.put('plans',row);}});
      }).finally(()=>pending.delete(p.id));
    }
  }
  const timer=setInterval(wake,1000);timer.unref?.();wake();
  return service;
}

export function planCapabilities(host,services) {
  const repo=services.repository,now=services.now;
  const get=id=>{const p=repo.get('plans',id);demand(p.owner===owner(host),'FORBIDDEN','The strategy belongs to another conversation.');return p;};
  const save=p=>repo.put('plans',p);
  const assertRevision=(p,v)=>demand(p.revision===v,'VERSION_CONFLICT','The plan revision has changed.');
  const policy=()=>host.tradingGrants?.policy?.();
  const describe=(p,switchState)=>view(p,validation(p,services.binding(p.bindingId),switchState,now()));
  function serialized(input,work) {
    const id=key(host.context.storageRoot,owner(host),input.plan_id ?? input.operation_id ?? input.binding_id ?? input.action);
    const next=(commands.get(id) ?? Promise.resolve()).catch(()=>{}).then(work);
    commands.set(id,next);
    return next.finally(()=>{if(commands.get(id)===next)commands.delete(id);});
  }
  async function revoke(p) {
    if(!p.authorization_id)return;
    try { await host.tradingGrants.revokePlan({plan_id:p.id}); }
    catch(error) {
      repo.transaction(()=>{const row=get(p.id);row.lastError={lane:'revocation',code:error.code ?? 'REVOKE_FAILED',at:now()};save(row);});
    }
  }
  const executionContext=(p,assertCurrent)=>({plan_id:p.id,plan_revision:p.revision,epoch:p.epoch,
    authorization_id:p.authorization_id,scope_digest:p.scopeDigest,strategy_ref:p.spec.strategyRef,
    max_slippage_bps:p.spec.scope?.max_slippage_bps,assertCurrent});
  async function cancelOrders(p,commandId,signal) {
    const receipts=[];
    const ours=o=>o.binding_id===p.bindingId && o.plan_id===p.id;
    const unfinished=o=>!['filled','cancelled','rejected','expired'].includes(o.state);
    if(repo.list('orders').some(o=>ours(o) && ['prepared','submitting','unknown'].includes(o.state)))
      await services.maintain(p.bindingId,p.spec.instrument.instrumentId,signal);
    for(const order of repo.list('orders').filter(o=>ours(o) && unfinished(o))) {
      const id='cancel-'+key(p.id,commandId,order.id);
      const args={binding_id:p.bindingId,binding_revision:p.bindingRevision,operation_id:id,action:'cancel',
        order_ref:order.id,expected_version:order.version};
      const assertCurrent=()=>demand(get(p.id).state==='stopping','FENCE_LOST','The stop command changed.');
      const old=repo.get('operations',key(services.binding(p.bindingId).accountKey,id),true);
      if(old) receipts.push(await services.status({binding_id:p.bindingId,operation_id:id,reconcile:true},signal));
      else if(['working','partially_filled'].includes(order.state)) {
        try { receipts.push(await services.order(args,executionContext(p,assertCurrent),signal)); }
        catch(error) {
          if(!['REVISION_CONFLICT','ORDER_VERSION_CHANGED','SNAPSHOT_SUPERSEDED'].includes(error.code))throw error;
          await services.status({binding_id:p.bindingId,order_ref:order.id,reconcile:true},signal);
          const fresh=repo.get('orders',order.id);
          if(['working','partially_filled'].includes(fresh.state))
            receipts.push(await services.order({...args,expected_version:fresh.version},executionContext(p,assertCurrent),signal));
        }
      }
    }
    demand(!repo.list('orders').some(o=>ours(o) && unfinished(o)),'RECONCILIATION_REQUIRED',
      'Cancellation is unconfirmed. Reconcile the original order with trade_status and retry the stop command.');
    return receipts;
  }
  function event(p,id,kind,at,payload,source,extra={}) {
    const recordId=key(p.id,p.epoch,id),fingerprint=digest(source),previous=repo.get('plan_events',recordId,true);
    if(previous) {demand(previous.fingerprint===fingerprint,'IDEMPOTENCY_CONFLICT','Different observations share an event id.');return previous;}
    return repo.put('plan_events',{id:recordId,plan_id:p.id,binding_id:p.bindingId,epoch:p.epoch,eventId:id,kind,at,payload,
      fingerprint,state:'queued',attempts:0,...extra});
  }
  function priorCommand(input) {
    const id=key(owner(host),input.operation_id),prior=repo.get('plan_commands',id,true);
    if(prior) demand(prior.digest===digest(input),'IDEMPOTENCY_CONFLICT','The operation id identifies another command.');
    return prior?.result;
  }
  function finishCommand(input,fn) {
    return repo.transaction(()=>{
      const prior=priorCommand(input);if(prior) return prior;
      const result=fn();
      repo.put('plan_commands',{id:key(owner(host),input.operation_id),digest:digest(input),result});return result;
    });
  }
  async function command(input,{signal}={}) {
    demand(host.context.kind==='main','FORBIDDEN','Plan commands require their owning main conversation.');
    const switchState=await policy();
    if(input.action==='list'){services.binding(input.binding_id);return {items:repo.list('plans').filter(p=>p.owner===owner(host) && p.bindingId===input.binding_id).map(p=>describe(p,switchState))};}
    if(input.action==='get')return describe(get(input.plan_id),switchState);
    if(input.operation_id){
      const prev=priorCommand(input);
      if(prev) {
        const {auto_trading}=describe(get(prev.plan_id),switchState);
        return {...prev,auto_trading,validation:{...prev.validation,auto_trading}};
      }
    }
    if(input.action==='create') {
      const b=services.binding(input.binding_id);demand(b.binding_revision===input.binding_revision,'BINDING_CHANGED','Rebind to the current account revision.');
      const spec=await preparePlan(host,input,b,signal,services);
      return finishCommand(input,()=>describe(save({id:'plan-'+key(owner(host),input.operation_id),owner:owner(host),ownerSessionId:owner(host),
        bindingId:b.id,bindingRevision:b.binding_revision,revision:1,epoch:0,state:'draft',spec,createdAt:now(),processed:0}),switchState));
    }
    const p=get(input.plan_id),b=services.binding(p.bindingId);assertRevision(p,input.expected_revision);
    const checked=validation(p,b,switchState,now());
    if(input.action==='validate') return view(p,checked);
    let spec,scope,authorization,cancellations;
    if(['activate','resume'].includes(input.action)){
      demand(checked.valid && (input.action==='activate'?p.state==='draft':p.state==='paused'),'PLAN_INVALID','Validate and activate a draft or resume a paused plan.');
      demand(now()<expiresAt(p),'EXPIRED','This plan has expired.');
      if (p.spec.mode==='authorized'){
        scope=grantScope(p,b);
        demand(host.tradingGrants?.authorizePlan,'TRADING_GRANT_DENIED','This host must support plan authorization.');
        try {authorization=await host.tradingGrants.authorizePlan({plan_id:p.id,scope});}
        catch(error) {
          if(['AUTO_TRADING_DISABLED','LIVE_TRADING_DISABLED'].includes(error.code)){
            const recovery=error.code==='LIVE_TRADING_DISABLED'?'Enable live trading in the conversation auto-trading switch, or use shadow mode.':
              'Turn on the conversation auto-trading switch, or use shadow mode.';
            error.message+=' '+recovery;error.details={...error.details,recovery};
          }
          throw error;
        }
        demand(authorization?.authorized===true && authorization.authorization_id,'TRADING_GRANT_DENIED','The host did not authorize this plan.');
      }
    } else if(input.action==='update'){
      demand(['draft','paused'].includes(p.state),'INVALID_STATE','Pause the strategy before replacing its build.');
      const outstanding=repo.list('plan_operations').some(row=>row.plan_id===p.id && ['prepared','needs_reconciliation'].includes(row.state));
      const owned=repo.list('orders').some(row=>(row.plan_id ?? row.planId)===p.id && !['filled','cancelled','rejected'].includes(row.state));
      demand(!outstanding && !owned,'RECONCILIATION_REQUIRED','Reconcile outstanding operations before changing builds.');
      spec=await preparePlan(host,input,b,signal,services);
    } else if(['stop','cancel'].includes(input.action)) {
      const ours=o=>o.binding_id===p.bindingId && o.plan_id===p.id;
      const hasOpenOrders=input.cancel_open_orders!==false && p.spec.mode==='authorized'
        && repo.list('orders').some(o=>ours(o) && !['filled','cancelled','rejected','expired'].includes(o.state));
      demand(!terminal.has(p.state) || hasOpenOrders,'INVALID_STATE','This plan has ended.');
      const prevTerminal=terminal.has(p.state)?p.state:null;
      const stopId=repo.transaction(()=>{
        const row=get(p.id);assertRevision(row,p.revision);closeQueue(repo,row,now());row.state='stopping';
        row.stopOperation??=input.operation_id;save(row);return row.stopOperation;
      });
      try {
        if(input.cancel_open_orders!==false && p.spec.mode==='authorized')cancellations=await cancelOrders(p,stopId,signal);
      } catch(error) {
        if(prevTerminal) repo.transaction(()=>{const row=get(p.id);if(row.revision===p.revision && row.state==='stopping'){row.state=prevTerminal;save(row);}});
        throw error;
      } finally { await revoke(p); }
    }
    const response=finishCommand(input,()=>{
      const current=get(p.id);assertRevision(current,p.revision);
      if(input.action==='retry_event'){
        const row=repo.get('plan_events',key(p.id,p.epoch,input.event_id));
        demand(row.state==='failed' && current.state==='active','INVALID_STATE','Only a failed event of the active epoch can be retried.');
        repo.put('plan_events',{...row,state:'queued',attempts:0,retry_at:now()});return describe(current,switchState);
      }
      if(['pause','stop','cancel'].includes(input.action)){
        demand(!terminal.has(current.state),'INVALID_STATE','This plan has ended.');
        if(input.action==='pause') demand(['active','draft'].includes(current.state),'INVALID_STATE','Pause an active or draft plan.');
        closeQueue(repo,current,now());current.state=input.action==='pause'?'paused':'stopped';
      } else if(scope || ['activate','resume'].includes(input.action)){
        current.state='active';current.authorization_id=authorization?.authorization_id ?? null;current.scopeDigest=scope?.subject_digest ?? null;
        current.validation=checked;
        current.epoch++;current.epochStartAt=now();current.cursor={};current.pendingModelRequests=[];
        delete current.nextTimer;delete current.nextMaintain;
        if(input.action==='activate')current.checkpoint=null;
        else if(current.checkpoint){
          // A pending model decision expires with its original evaluation epoch.
          const c=current.checkpoint;
          c.modelGates=Object.fromEntries(Object.entries(c.modelGates ?? {}).map(([node,gate])=>[node,{...gate,status:'expired'}]));
          if(c.engine)c.engine={...c.engine,pending:{},resolved:{}};
        }
      } else if(spec){current.shadowChecked=current.shadowChecked && digest([current.spec.programDigest,current.spec.parameters])===digest([spec.programDigest,spec.parameters]);
        current.spec=spec;current.state='draft';current.authorization_id=null;current.scopeDigest=null;}
      else demand(false,'INVALID_ARGUMENT','Unknown plan command.');
      current.revision++;return {...describe(save(current),switchState),...(cancellations?{cancellations}:{})};
    });
    if(input.action==='pause')await revoke(p);
    return response;
  }

  async function external(input,{signal}={}) {
    if(input.kind==='manual_exit')demand(host.context.kind==='main','FORBIDDEN','Manual limit exits require the owning main conversation.');
    const p=get(input.plan_id), prior=priorCommand(input);
    if(prior)return prior;
    assertRevision(p,input.expected_revision);
    if(input.kind==='manual_exit') {
      // Risk-reducing manual limit exits MUST remain available even after the entry window expires or the plan is paused/stopped.
      demand(['active','paused','stopped','expired'].includes(p.state),'INVALID_STATE','Manual exit requires a previously activated plan.');
      demand(p.spec.mode==='authorized' && p.authorization_id,'INVALID_STATE','Manual exit requires an authorized plan with an open position.');
      amount(input.limit_price?.value,'exit limit price',true);
      if(input.quantity)amount(input.quantity.value,'exit quantity',true);
      const payload={limit_price:input.limit_price,...(input.quantity?{quantity:input.quantity}:{}),
        ...(input.position_id?{position_id:input.position_id}:{})};
      const e=repo.transaction(()=>event(p,input.event_id,'manual_exit',now(),payload,payload,
        {state:'dispatching',operation_id:identifier(input.operation_id,'operation_id')}));
      if(e.receipt)return finishCommand(input,()=>({plan_id:p.id,event_id:input.event_id,state:e.state,receipt:e.receipt}));
      const assertCurrent=()=>{const row=get(p.id);assertRevision(row,p.revision);
        demand(['active','paused','stopped','expired'].includes(row.state) && row.epoch===p.epoch,'FENCE_LOST','The plan changed before the exit.');};
      let receipt;
      try {
        await services.maintain?.(p.bindingId,p.spec.instrument.instrumentId,signal);
        receipt=await services.manualExit({binding_id:p.bindingId,binding_revision:p.bindingRevision,operation_id:e.operation_id,
          intent:{symbol:p.spec.instrument.instrumentId,...payload}},executionContext(p,assertCurrent),signal);
      } catch(error) {
        repo.put('plan_events',{...e,state:'blocked',code:error.code ?? 'EXIT_FAILED'});throw error;
      }
      return finishCommand(input,()=>{
        const state=receipt.state==='unknown' || receipt.state==='submitting'?'needs_reconciliation':receipt.state==='rejected'?'rejected':'processed';
        repo.put('plan_events',{...e,state,code:null,processed_at:now(),receipt});
        repo.put('plan_operations',{id:'manual-'+key(p.id,p.epoch,e.eventId),plan_id:p.id,epoch:p.epoch,event:e.eventId,state:state==='processed'?'done':state,
          receipt,intent:{kind:'manual_exit',orderType:'limit',price:payload.limit_price.value,reduceOnly:true}});
        return {plan_id:p.id,event_id:input.event_id,state,available_at:e.at,cursor:e.id,receipt};
      });
    }
    demand(p.state==='active','INVALID_STATE','An external event requires an active plan.');
    demand(!input.kind || input.kind==='semantic_event','INVALID_EVENT','Unknown event kind.');
    const occurred=time(input.occurred_at),accepted=now();
    demand(Number.isFinite(occurred) && occurred<=accepted,'INVALID_EVENT','Event time must be in the past.');
    signal?.throwIfAborted();
    const meta=await host.resources.read(input.source_ref,{part:'metadata'});
    demand(digest(meta.ref)===digest(input.source_ref),'INVALID_EVENT','The frozen source ref is unavailable.');
    const payload={sourceRef:input.source_ref,occurredAt:occurred,externalObservation:input.payload};
    return finishCommand(input,()=>{
      const current=get(p.id);assertRevision(current,p.revision);
      const old=repo.get('plan_events',key(p.id,p.epoch,input.event_id),true),stale=accepted>=p.spec.expiresAt || occurred<Math.max(p.spec.startAt,p.epochStartAt??0);
      const emitted=event(p,input.event_id,'semantic_event',accepted,payload,payload,stale?{state:'expired'}:{});
      return {plan_id:p.id,event_id:input.event_id,state:old?'duplicate':stale?'stale':'accepted',available_at:emitted.at,cursor:emitted.id,reevaluate:!stale&&!old};
    });
  }
  async function run({plan_id},{signal,execution}={}) {
    const p=get(plan_id),ctx=host.context,prov=execution?.provenance;
    demand(ctx.kind==='subagent' && !prov?.agent && prov?.caller?.pluginId==='sesame/active-trading' &&
      prov.workflow?.runId===ctx.runId && prov.workflow?.sessionId===ctx.sessionId && prov.workflow?.ownerSessionId===p.owner,
      'FORBIDDEN','Only the owning host workflow can run a strategy.');
    const stop=workers.get(ctx.storageRoot)?.lifetime.signal;
    const lifetime=new AbortController(),aborted=AbortSignal.any([signal,stop,lifetime.signal].filter(Boolean));
    async function acknowledge() {
      const pending=repo.list('plan_events').filter(e=>e.plan_id===p.id && needsAck(e));
      for(const rec of pending.slice(0,100)){
        const response=await invokeValue(host,'sesame/news-stream#news_inbox',{consumer_id:p.id+'-'+rec.epoch,
          action:'ack',delivery_ids:rec.deliveryIds ?? [rec.deliveryId],result_id:rec.id},{signal:aborted});
        demand(response.status==='ok',response.errors?.[0]?.code ?? 'INBOX_UNAVAILABLE','The durable news receipt was not acknowledged.');
        repo.transaction(()=>repo.put('plan_events',{...repo.get('plan_events',rec.id),acked:true}));
      }
      return pending.length>100;
    }
    if(p.state!=='active' && p.ackPending){
      let remaining=true;
      try{remaining=await acknowledge();}finally{repo.transaction(()=>{const row=get(p.id);row.ackPending=remaining;row.ackRetryAt=now()+5000;save(row);});}
      return {plan_id:p.id,state:get(p.id).state};
    }
    const driver=planDriver(host,services),token=randomUUID();
    function owned(){
      const row=get(p.id);
      demand(row.epoch===p.epoch && row.revision===p.revision && row.state==='active' && row.lease===token && row.leaseUntil>now(),
        'FENCE_LOST','The strategy observation lease changed.');return row;
    }
    const acquired=repo.transaction(()=>{
      const current=get(p.id);
      if(current.state!=='active'||current.leaseUntil>now())return false;
      current.lease=token;current.leaseUntil=now()+30000;save(current);return true;
    });
    if(!acquired){await driver.close();return {plan_id,state:p.state};}
    const errors=(lane,error)=>repo.transaction(()=>{const current=owned();current.lastError={lane,code:error.code ?? 'SOURCE_UNAVAILABLE',
      message:String(error.message ?? error.code ?? 'Source unavailable').slice(0,240),at:now()};save(current);});
    const refresh=setInterval(()=>{try{repo.transaction(()=>{const current=owned();current.leaseUntil=now()+30000;save(current);});}catch{}},8000);
    refresh.unref?.();
    let maintenance,observing,observingModels;
    const inbox=(args,signal)=>invokeValue(host,'sesame/news-stream#news_inbox',{consumer_id:p.id+'-'+p.epoch,...args},{signal}).then(result=>{
      demand(result.status==='ok',result.errors?.[0]?.code ?? 'INBOX_UNAVAILABLE','The strategy news inbox is unavailable.');return result.data;});
    function observeQuote(row,e) {
      if(e.kind==='quote'){
        const before=row.cursor?.snapshot?.quote, q=e.payload?.observation?.snapshot?.quote;
        if(!q || before && (q.sourceTimeMs<before.sourceTimeMs || q.sourceTimeMs===before.sourceTimeMs && q.bid===before.bid && q.ask===before.ask))return;
        return event(row,e.id,e.kind,e.at,e.payload,{symbol:q.symbol,bid:q.bid,ask:q.ask,at:q.sourceTimeMs});
      }
      return event(row,e.id,e.kind,e.at,e.payload,{kind:e.kind,payload:e.payload});
    }
    async function poll(lane){
      const current=owned();
      await driver.poll(current,now(),aborted,batch=>repo.transaction(()=>{
        const row=owned();
        for(const e of batch.events) observeQuote(row,e);
        // Each lane completes independently, so it may have started with an
        // earlier cursor than the other. Merge only the fields it owns.
        row.cursor=mergePollCursor(row.cursor??{},batch.cursor,lane);
        row.pendingModelRequests=row.pendingModelRequests.filter(item=>!batch.resolvedRequests.includes(item.requestKey));save(row);
      }),lane);
    }
    async function maintain(){
      await services.maintain(p.bindingId,p.spec.instrument.instrumentId,aborted);
      const current=owned(),raw=await services.events(p.bindingId,p.id,current.brokerSeq ?? 0,100);
      repo.transaction(()=>{const row=owned();for(const e of raw.items)event(row,e.event_id,e.type,now(),{broker:e.payload,brokerAt:e.available_at},e);
        row.brokerSeq=raw.next_seq;save(row);});
    }
    async function receiveNews(){
      const entries=Object.entries(p.spec.newsInputs ?? {}).filter(([,cfg])=>cfg.trigger);
      if(!entries.length)return;
      for(const [node,{trigger}] of entries) await inbox({action:'subscribe',subscription_id:node,channel_refs:trigger.source.binding.channelRefs,
        start:'retained',filter:{...trigger.filter,ingestModes:['live'],...(trigger.classificationLabels?.length?{classificationLabels:trigger.classificationLabels}:{})},
        coalesce_ms:trigger.coalesceMs ?? 0},aborted);
      const result=await inbox({action:'read',limit:32},aborted);
      repo.transaction(()=>{const row=owned();row.coverage={coverage:result.coverage,gaps:result.gaps,catchingUp:result.catchingUp};
        const claimed=item=>repo.get('news_receipts',key(p.id,p.epoch,item.deliveryId),true) ||
          repo.get('plan_events',key(p.id,p.epoch,'news:'+item.deliveryId),true);
        const fresh=result.items.filter(item=>!claimed(item));
        for(const group of newsBatches(fresh,p.spec.newsInputs,Math.max(row.spec.startAt,row.epochStartAt ?? 0))) {
          const ids=group.items.map(i=>i.deliveryId).sort(),refs=group.items.map(i=>({sourceId:i.sourceId,eventId:i.eventId,revision:i.revision}));
          const rec=event(row,'news:'+(ids.length===1?ids[0]:key(...ids)),'semantic_event',now(),{source:'news-stream',newsNodes:group.nodes,
            triggerRefs:refs,triggerCount:refs.length,triggerThrough:Math.max(...group.items.map(i=>i.availableAt))},ids,
            {deliveryIds:ids,...(group.expired?{state:'expired'}:{})});
          for(const id of ids)repo.put('news_receipts',{id:key(p.id,p.epoch,id),event:rec.id});
        }
        save(row);
      });
      await acknowledge();
    }
    let readingNews, nextPoll=0;
    try{
      driver.startQuotes(p,aborted,batch=>repo.transaction(()=>{
        const row=owned();for(const e of batch.events)observeQuote(row,e);
        row.cursor={...row.cursor,snapshot:latestQuote(row.cursor?.snapshot,batch.quoteSnapshot)};save(row);
      }));
      for(;;){
        aborted.throwIfAborted();
        const current=owned(),at=now();
        if(at>=expiresAt(current)){
          const expireId=repo.transaction(()=>{
            const row=owned();closeQueue(repo,row,at);row.state='stopping';
            row.stopOperation??='expire:'+row.id+':'+row.epoch;save(row);return row.stopOperation;
          });
          try {
            if(current.spec.mode==='authorized') await cancelOrders(current,expireId,aborted);
          } catch(error) {
            repo.transaction(()=>{const row=get(p.id);if(row.epoch===p.epoch){row.lastError={lane:'expiry_cancel',code:error.code??'CANCEL_FAILED',message:String(error.message??error.code??'Cancel failed').slice(0,240),at:now()};save(row);}});
          } finally {
            repo.transaction(()=>{const row=get(p.id);if(row.epoch===p.epoch && row.state==='stopping'){row.state='expired';save(row);}});
            await revoke(current);
          }
          break;
        }
        if(!maintenance && at>=(current.nextMaintain ?? 0)) {
          repo.transaction(()=>{const row=owned();row.nextMaintain=at+2000;save(row);});
          maintenance=maintain().catch(e=>errors('broker',e)).finally(()=>maintenance=null);maintenance.catch(()=>{});
        }
        if(at>=nextPoll){
          nextPoll=at+Math.min(current.spec.pollMs,5000);
          if(!observing){observing=poll('sources').catch(e=>errors('sources',e)).finally(()=>observing=null);observing.catch(()=>{});}
          if(!observingModels&&current.pendingModelRequests.length){observingModels=poll('model').catch(e=>errors('model',e)).finally(()=>observingModels=null);observingModels.catch(()=>{});}
          if(!readingNews){readingNews=receiveNews().catch(e=>errors('news',e)).finally(()=>readingNews=null);readingNews.catch(()=>{});}
        }
        if(at>=(current.spec.startAt ?? 0) && at>=(current.nextTimer ?? 0))repo.transaction(()=>{
          const row=owned(),scheduled=Math.max(row.spec.startAt,row.nextTimer ?? row.spec.startAt);
          event(row,'timer:'+scheduled,'timer',at,{scheduledAt:scheduled},scheduled);
          row.nextTimer=at+row.spec.timerIntervalMs;save(row);});
        const next=repo.list('plan_events').filter(e=>e.plan_id===p.id && e.epoch===p.epoch && e.state==='queued' && (e.retry_at ?? 0)<=at)
          .sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id))[0];
        if(next) await advance(next,driver,owned);
        const op=repo.list('plan_operations').find(o=>o.plan_id===p.id && o.epoch===p.epoch && o.state==='prepared' && (o.retry_at ?? 0)<=at);
        if(op) await dispatch(op,owned,aborted);
        await delay(next||op?10:150,undefined,{signal:aborted});
      }
    }catch(error){if(error.code!=='FENCE_LOST' && !aborted.aborted)throw error;}
    finally{lifetime.abort();clearInterval(refresh);await driver.close();repo.transaction(()=>{const row=get(p.id);if(row.lease===token){delete row.lease;delete row.leaseUntil;save(row);}});}
    return {plan_id:p.id,state:get(p.id).state};

    async function advance(e,driver,owned){
      const current=owned(),at=Math.max(e.at,current.checkpoint?.engine?.asOf?Date.parse(current.checkpoint.engine.asOf):0);
      try{
        const out=await driver.step(current,{id:e.eventId,kind:e.kind,at,payload:e.payload},aborted);
        repo.transaction(()=>{
          const row=owned();demand(now()<expiresAt(row),'EXPIRED','The strategy expired during evaluation.');
          row.checkpoint=out.checkpoint;row.pendingModelRequests=[...new Map([...row.pendingModelRequests,...out.requests].map(item=>[item.requestKey,item])).values()];
          for(const fresh of out.events)event(row,fresh.id,fresh.kind,fresh.at,fresh.payload,fresh);
          for(const [index,intent] of out.intents.entries()){
            const id='strategy-'+(row.spec.rule?key(row.id,row.epoch,'limit_order'):key(row.id,row.epoch,e.id,index,intent));
            repo.put('plan_operations',{id,plan_id:row.id,epoch:row.epoch,state:'prepared',intent,event:e.eventId,
              expiresAt:Math.min(out.expiresAt ?? row.spec.expiresAt,e.at+60000),evidence:out.evidence});
          }
          row.processed++;row.lastEvent=e.eventId;save(row);
          repo.put('plan_events',{...e,state:'processed',processed_at:now(),evidence:out.evidence});
        });
      }catch(error){
        if(aborted.aborted || error.code==='FENCE_LOST')throw error;
        repo.transaction(()=>{const row=owned(),attempts=e.attempts+1,code=error.code ?? 'STEP_FAILED';
          repo.put('plan_events',{...e,attempts,updated_at:now(),state:attempts>=3?'failed':'queued',retry_at:now()+1000*attempts,code});
          row.lastError={lane:'event',event_id:e.eventId,code,message:String(error.message ?? code).slice(0,240),at:now()};save(row);});
      }
    }
  }

  async function dispatch(op,owned,signal){
    const p=owned(),spec=p.spec,i=op.intent,scope=spec.scope ?? {};
    const parent=repo.list('plan_operations').find(v=>v.plan_id===p.id && v.epoch===p.epoch && v.intent?.intentId===i.intentId && v.id!==op.id && v.receipt?.order_ref);
    try{
      demand(now()<op.expiresAt,'EXPIRED','The originating event is stale.');
      const reduction=i.kind==='order_intent' && (i.orderType==='close'||i.reduceOnly===true);
      demand(i.orderType!=='market','MARKET_ORDER_FORBIDDEN','Supply a limit or stop_limit order with an explicit price.');
      if(i.kind==='order_intent' && !reduction){
        demand(!repo.list('plan_events').some(e=>e.plan_id===p.id && e.epoch===p.epoch && e.state==='failed'),
          'EVENT_FAILED','Resolve failed strategy events before adding risk.');
      }
      const cur=unit(i.quantityUnit ?? spec.quantityUnit);
      const args={binding_id:p.bindingId,binding_revision:p.bindingRevision,operation_id:op.id,
        protection:reduction||i.kind==='cancel_intent'?'none':scope.protection??'none'};
      if(i.kind==='cancel_intent'){
        demand(parent,'ORDER_NOT_FOUND','The original strategy order has no verified reference.');
        const target=repo.get('orders',parent.receipt.order_ref,true);
        Object.assign(args,{action:'cancel',order_ref:parent.receipt.order_ref,expected_version:target?.version ?? parent.receipt.order_version});
      } else {
        demand(i.kind==='order_intent' && cur && i.symbol===spec.instrument.instrumentId && i.programDigest===spec.programDigest,
          'INVALID_INTENT','The decision must identify the pinned program, native unit and instrument.');
        let currency=scope.currency??spec.accountCurrency??op.evidence?.quote?.currency;
        if(!currency){
          const snapshot=await services.account({binding_id:p.bindingId,symbols:[i.symbol],max_age_ms:5000},signal);
          currency=snapshot.quotes.find(q=>q.symbol===i.symbol)?.limits?.currency;
          demand(typeof currency==='string'&&currency,'QUOTE_CURRENCY_UNAVAILABLE','The instrument quote currency is unavailable.');
        }
        demand(['limit','stop_limit','close'].includes(i.orderType),'INVALID_INTENT','The strategy must specify a priced order type.');
        const price=value=>({value:amount(value,'order price',true),currency});
        const limit=price(i.orderType==='stop_limit'?i.priceLimit ?? i.price:i.price ?? i.priceLimit);
        Object.assign(args,{action:'submit',intent:{symbol:i.symbol,side:i.side,order_type:i.orderType==='close'?'limit':i.orderType,
          quantity:{value:i.quantity,unit:cur},limit_price:limit,price_limit:i.priceLimit!=null?price(i.priceLimit):limit,
          ...(i.orderType==='stop_limit'?{stop_price:price(i.price)}:{}),...(i.stopLoss!=null?{stop_loss:price(i.stopLoss)}:{}),
          ...(i.takeProfit!=null?{take_profit:price(i.takeProfit)}:{}),...(i.positionId?{position_id:i.positionId}:{}),
          ...(i.tif?{tif:i.tif}:{}),...(reduction || typeof i.reduceOnly==='boolean'?{reduce_only:reduction}:{})}});
      }
      const context={...executionContext(p,()=>{
          owned();demand(now()<Math.min(op.expiresAt,expiresAt(p)),'EXPIRED','The originating event has expired.');}),
        decision_ref:op.evidence,protection:args.protection};
      const receipt=spec.mode==='shadow'?await services.check(args,signal,context):await services.order(args,context,signal);
      repo.transaction(()=>{
        if(spec.mode==='shadow' && ['native','venue_rules'].includes(receipt.check_basis)) {
          const row=get(p.id);if(row.epoch===p.epoch && row.revision===p.revision && !row.shadowChecked){row.shadowChecked=true;save(row);}
        }
        repo.put('plan_operations',{...op,state:['unknown','submitting'].includes(receipt.state)?'needs_reconciliation':'done',receipt});
      });
    }catch(error){
      if(signal?.aborted || error.code==='FENCE_LOST')throw error;
      const b=services.binding(p.bindingId);
      const observed=repo.get('operations',key(b.accountKey,op.id),true);
      const code=error.code ?? 'ORDER_FAILED';
      const retry=!observed && ['SNAPSHOT_SUPERSEDED','ACCOUNT_BUSY'].includes(code) && now()+250<op.expiresAt;
      const msg=String(error.message ?? code).slice(0,240);
      repo.put('plan_operations',{...op,state:observed?'needs_reconciliation':retry?'prepared':'blocked',code,message:msg,
        ...(retry?{retry_at:now()+250}:{})});
      if(!retry){const row=get(p.id);if(row.epoch===p.epoch){row.lastError={lane:'order',operation_id:op.id,code,message:msg,at:now()};save(row);}}
    }
  }
  return {trade_plan:(input,opts)=>serialized(input,()=>command(input,opts)),
    trade_event:(input,opts)=>serialized(input,()=>external(input,opts)),active_plan_activate:async()=>{start(host,services);return {ready:true};},
    active_plan_dispose:async()=>{await workers.get(host.context.storageRoot)?.close();return {closed:true};},active_plan_run:run};
}
