import { amount, audit, demand, Decimal as D, digest, identifier, key, max } from './common.js';
import { ensureFresh, hardRules, normalizeIntent, observationRisk, reserveRisk } from './sizing-risk.js';
import { applyReceipt, brokerNet, confirmPositions, needsOrderCheck, planPosition, receipt, unknownReceipt } from './reconcile.js';
import { protectionService } from './protection.js';

function shadowReceipt(check,state,code,risk) {
  const observation=check?.observation ? Object.fromEntries(['at','observed_at','symbol'].filter(k=>check.observation[k]!=null).map(k=>[k,check.observation[k]])) : null;
  return {state,preflight_ok:check?.ok ?? null,check_action:check?.check_action ?? null,check_basis:check?.check_basis ?? null,
    native_ok:check?.check_basis==='venue_rules' ? null : check?.ok ?? null,native_check_retcode:check?.native_check_retcode ?? null,
    native_code:check?.code ?? null,observation,notional:risk?.notional ?? check?.notional ?? null,
    currency:risk?.currency ?? check?.currency ?? null,required_margin:check?.required_margin ?? null,
    submission_attempted:false,gaps:code?[code]:[]};
}
function canonicalPatch(source, target, snap, caps) {
  demand(source && typeof source === 'object' && Object.keys(source).length && Object.keys(source).every(k=>caps.modifyFields?.includes(k) && ['quantity','limit_price','stop_price','stop_loss','take_profit','price_limit'].includes(k)), 'UNSUPPORTED_CAPABILITY','Unsupported or empty broker modification');
  const wrapped = {symbol:target.intent.symbol,side:target.intent.side,order_type:target.intent.order_type,quantity:{value:target.intent.quantity,unit:snap.limits.unit}};
  for (const field of ['limit_price','stop_price','stop_loss','take_profit','price_limit']) if (target.intent[field]) wrapped[field] = {value:target.intent[field],currency:snap.limits.currency};
  if (typeof target.intent.reduce_only==='boolean') wrapped.reduce_only=target.intent.reduce_only;
  if (target.intent.position_id) wrapped.position_id = target.intent.position_id;
  if (target.intent.tif) wrapped.tif = target.intent.tif;
  Object.assign(wrapped,source);
  const intent = normalizeIntent(wrapped,snap,caps);
  demand(D.compare(intent.quantity,target.filled_qty)>=0,'INVALID_ARGUMENT','New quantity is below already filled quantity');
  return {intent,patch:Object.fromEntries(Object.keys(source).map(k=>[k,intent[k]]))};
}
export function orderService(host, api, repo, now) {
  function resolveOp(binding,id) { return repo.get('operations',key(binding.accountKey,id),true); }
  function targetOrder(binding,id) {
    const o = repo.get('orders',identifier(id,'order_ref'));
    demand(o.binding_id === binding.id,'FORBIDDEN','Order belongs to another binding');
    return o;
  }
  function prior(binding,id,fingerprint) {
    const old = resolveOp(binding,id);
    if (!old) return null;
    demand(old.binding_id === binding.id && old.fingerprint === fingerprint,'IDEMPOTENCY_CONFLICT','Operation ID already has a different instruction or owner');
    return receipt(old,repo.get('orders',old.order_ref));
  }
  async function bookReceipt(b,op,native,signal) {
    const observed=native?.version ?? native?.expectedVersion ?? native?.evidence?.order?.version;
    if (native?.orderRef && ['working','partially_filled','modified'].includes(native.state) && !(typeof observed==='string' && observed.trim())) {
      // The broker may acknowledge before its native version appears. Retain
      // the receipt even when the follow-up read is unavailable.
      try {
        const snap=await api.snapshot(b,op.intent.symbol,signal);
        ensureFresh(snap,now(),false);
        const rows=snap.orders.filter(o=>o.orderRef===native.orderRef && o.symbol===op.intent.symbol && o.side===op.intent.side);
        if (rows.length===1 && typeof rows[0].version==='string' && rows[0].version.trim()) native={...native,version:rows[0].version};
      } catch {}
    }
    return applyReceipt(repo,b,op,native,now);
  }
  async function order(args, ctx, signal, shadow = false, manual = false) {
    const b = api.binding(args.binding_id), id = identifier(args.operation_id,'operation_id');
    demand(id.length<=128,'INVALID_ARGUMENT','Broker operation IDs are limited to 128 characters');
    demand(args.binding_revision === b.binding_revision,'BINDING_CHANGED','Current binding revision is required');
    demand(shadow || ctx?.plan_id && ctx.authorization_id && ctx.scope_digest,'AUTHORIZATION_REQUIRED','A plan-authorized execution context is required');
    const action=args.action;
    demand(['submit','modify','cancel'].includes(action),'INVALID_ARGUMENT','Use submit, modify or cancel');
    demand(args.intent?.order_type !== 'market','MARKET_ORDER_FORBIDDEN','Supply an explicit limit price for this order');
    const fingerprint = digest({binding_id:b.id,binding_revision:b.binding_revision,action,...(manual?{manual:true}:{}),intent:args.intent ?? null,order_ref:args.order_ref ?? null,expected_version:args.expected_version ?? null,patch:args.patch ?? null,protection:args.protection ?? null,plan_id:ctx?.plan_id ?? null,epoch:ctx?.epoch ?? null});
    if (!shadow) { const result = prior(b,id,fingerprint); if (result) return result; }
    const target = action === 'submit' ? null : targetOrder(b,args.order_ref);
    if (target) {
      demand(target.version === args.expected_version && ['working','partially_filled'].includes(target.state) && target.broker_order_ref,'REVISION_CONFLICT','Read the current working order and its version');
      demand(!ctx?.plan_id || target.plan_id === ctx.plan_id,'FORBIDDEN','Strategy may mutate only its own orders');
    }
    await api.verifyBinding(b,signal);
    const accountVersion=repo.get('account_versions',b.accountKey,true)?.seq ?? 0;
    const snap = await api.snapshot(b,target?.intent.symbol ?? args.intent?.symbol,signal);
    ensureFresh(snap,now(),action !== 'cancel');
    const tickets=target ? snap.orders?.filter(o=>o.orderRef===target.broker_order_ref) : [];
    const ticket=tickets?.[0];
    if (target) demand(tickets?.length===1 && typeof ticket.version==='string' && ticket.version.trim(),'REVISION_CONFLICT','Reconcile the original broker ticket and its native version');
    const nativeVersion=ticket?.version;
    let source=args.intent, intent, patch;
    if (!target && (manual || source?.reduce_only || source?.order_type==='close') && ctx?.plan_id) {
      const exposure=planPosition(repo,b,ctx.plan_id,source.symbol,snap,source.position_id);
      demand(D.compare(exposure.quantity,'0')>0,'POSITION_MISMATCH','No unreserved plan position is available for an exit');
      const quantity=source.quantity ?? {value:D.quantize(exposure.quantity,snap.limits.quantity_step,'floor'),unit:snap.limits.unit};
      demand((!source.side || source.side===exposure.side) && quantity?.unit===snap.limits.unit && D.compare(amount(quantity.value,'exit quantity',true),exposure.quantity)<=0,
        'POSITION_MISMATCH','Exit exceeds the available position attributed to this plan');
      source={...source,side:exposure.side,quantity,order_type:manual || source.order_type==='close' ? 'limit' : source.order_type,reduce_only:true,...(exposure.position_id?{position_id:exposure.position_id}:{})};
    }
    if (action === 'modify') ({intent,patch} = canonicalPatch(args.patch,target,snap,b.identity.capabilities));
    else intent = target?.intent ?? normalizeIntent(source,snap,b.identity.capabilities);
    const isClose=intent.reduce_only===true || intent.order_type==='close';
    const shrink=action==='modify' && Object.keys(patch).length===1 && patch.quantity!=null && ticket.quantity!=null &&
      D.compare(patch.quantity,ticket.quantity)<0 && D.compare(patch.quantity,ticket.filled_quantity ?? target.filled_qty)>0;
    const reducing=action==='cancel' || isClose || shrink;
    const mode = target?.protection_mode ?? (reducing && !intent.stop_loss && !intent.take_profit ? 'none' : args.protection ?? ((intent.stop_loss || intent.take_profit) ? 'native' : 'none'));
    demand(['none','native','software_managed'].includes(mode),'INVALID_ARGUMENT','Unknown protection mode');
    const desired = {stop_loss:intent.stop_loss ?? target?.protection_intent?.stop_loss ?? null,take_profit:intent.take_profit ?? target?.protection_intent?.take_profit ?? null};
    if (mode === 'native') demand(b.identity.capabilities.attachedProtection === true && (desired.stop_loss || desired.take_profit),'UNSUPPORTED_CAPABILITY','Broker native attached protection is required');
    if (mode === 'software_managed') {
      demand((shadow || target || ctx?.plan_id && ctx.protection === 'software_managed') && (desired.stop_loss || desired.take_profit),'AUTHORIZATION_REQUIRED','Software protection requires an authorized plan with explicit exit prices');
      const {stop_loss,take_profit,...nativeIntent} = intent;
      intent = nativeIntent;
    }
    if (mode === 'none') demand(!intent.stop_loss && !intent.take_profit,'INVALID_ARGUMENT','Protective prices require an explicit protection mode');
    if (mode !== 'none' && action !== 'cancel') {
      const p = intent.price_limit;
      if (desired.stop_loss) demand(D.compare(desired.stop_loss,p) === (intent.side === 'buy' ? -1 : 1),'INVALID_ARGUMENT','Stop loss is on the wrong side of entry');
      if (desired.take_profit) demand(D.compare(desired.take_profit,p) === (intent.side === 'buy' ? 1 : -1),'INVALID_ARGUMENT','Take profit is on the wrong side of entry');
    }

    const subject=ctx?.scope_digest;
    const brokerIntent=target && !patch?.quantity ? {...intent,quantity:ticket.remaining_quantity ?? target.remaining_qty} : intent;
    const request={binding:b.native,operationId:id,intent:brokerIntent,reduce_only:reducing,
      ...(ctx?.plan_id ? {plan_id:ctx.plan_id} : {}),...(ctx?.authorization_id ? {authorization_id:ctx.authorization_id} : {}),...(subject ? {scope_digest:subject} : {}),
      ...(target ? {orderRef:target.broker_order_ref,originalOperationId:target.submitted_id,expectedVersion:nativeVersion} : {}),...(patch ? {patch} : {})};
    const check = await api.call(b.backend,'check',{...request,action},signal);
    if (action!=='submit' && (check?.check_action!==action || !['native','venue_rules'].includes(check?.check_basis))) {
      const unavailable='NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE';
      if (shadow) return shadowReceipt({ok:null,check_action:action,check_basis:'unavailable',code:unavailable},'unavailable',unavailable);
      demand(false,unavailable,'The broker has no verified preflight for this order amendment');
    }
    if (shadow && check?.ok!==true) return shadowReceipt(check,check?.ok===false?(check.check_basis==='venue_rules'?'venue_rules_rejected':'native_rejected'):'native_unknown',check?.code ?? 'NATIVE_CHECK_FAILED');
    let risk;
    try {
      demand(check?.ok===true && check.observation,'NATIVE_CHECK_FAILED','Broker did not confirm native preflight');
      risk=action==='cancel' && !snap.quote?.ask ? {notional:target.full_notional,cost:'0',currency:target.currency,contract_size:target.contract_size,mark:target.benchmark} : observationRisk(check,intent,snap);
    } catch (error) {
      if (!shadow) throw error;
      return shadowReceipt(check,'risk_blocked',error.code ?? 'RISK_DATA_MISSING');
    }
    const needsRisk = !reducing;
    let rules = [], riskError;
    if (needsRisk) try { rules = await hardRules(host,b,signal); } catch (e) { if (!shadow) throw e; riskError=e; }
    const riskArgs = {repo,binding:b,intent:isClose ? brokerIntent : intent,snap,risk,rules,exclude:target?.id,reduceOnly:isClose};
    const checkPolicy = () => {
      demand((repo.get('account_versions',b.accountKey,true)?.seq ?? 0)===accountVersion,'SNAPSHOT_SUPERSEDED','The account changed while the broker snapshot or authorization was pending');
      confirmPositions(repo,b,snap,intent.symbol,now());
      if (isClose && action!=='cancel' && ctx?.plan_id && !shrink) {
        const available=planPosition(repo,b,ctx.plan_id,intent.symbol,snap,intent.position_id,target?.id);
        demand(available.side===intent.side && D.compare(brokerIntent.quantity,available.quantity)<=0,'POSITION_MISMATCH','The plan no longer covers this exit');
      }
      if (action !== 'cancel' && !shrink) reserveRisk(riskArgs);
    };
    if (shadow) {
      if (!riskError) try { repo.transaction(checkPolicy); } catch (e) { riskError=e; }
      return shadowReceipt(check,riskError?'risk_blocked':'checked',riskError && (riskError.code ?? 'RISK_UNAVAILABLE'),risk);
    }
    demand(host.tradingGrants?.verify,'AUTHORIZATION_REQUIRED','The host must verify the plan authorization');
    const authorization = await host.tradingGrants.verify({...request,action,risk:{quantity:brokerIntent.quantity,notional:check.notional,currency:check.currency}});
    demand(authorization?.valid === true && !authorization.already_consumed,'AUTHORIZATION_REQUIRED','Plan authorization is invalid or the broker already consumed this operation ID');
    const opKey = key(b.accountKey,id);
    const ready = repo.transaction(()=>{
      const duplicate = prior(b,id,fingerprint); if (duplicate) return {duplicate};
      const current = api.binding(b.id);
      demand(current.binding_revision === b.binding_revision,'BINDING_CHANGED','Binding changed before dispatch');
      if (ctx) { demand(typeof ctx.assertCurrent === 'function','FORBIDDEN','Plan epoch proof is required'); ctx.assertCurrent(); }
      if (target) { const actual=targetOrder(b,target.id); demand(actual.version === args.expected_version && actual.state === target.state,'REVISION_CONFLICT','Order changed before dispatch'); }
      demand(!repo.get('dispatch',b.accountKey,true),'ACCOUNT_BUSY','Another account command is being dispatched. Reconcile its original operation before retrying.');
      ensureFresh(snap,now(),action !== 'cancel'); checkPolicy();
      const at = now(), orderId = target?.id ?? 'order-' + opKey;
      if (!target) {
        repo.put('orders',{id:orderId,accountKey:b.accountKey,binding_id:b.id,binding_revision:b.binding_revision,submitted_id:id,plan_id:ctx?.plan_id ?? null,plan_revision:ctx?.plan_revision ?? null,epoch:ctx?.epoch ?? null,strategy_ref:ctx?.strategy_ref ?? null,decision_ref:ctx?.decision_ref ?? null,intent,protection_intent:desired,protection_mode:mode,authorization_id:ctx.authorization_id,scope_digest:subject,version:1,state:'prepared',filled_qty:'0',remaining_qty:intent.quantity,broker_order_ref:null,broker_order_version:null,max_slippage_bps:ctx.max_slippage_bps ?? null,currency:risk.currency,contract_size:risk.contract_size,full_notional:risk.notional,benchmark:intent.side === 'buy' ? snap.quote.ask : snap.quote.bid,created_at:at,updated_at:at});
      }
      if (!target) {
        const row = repo.get('orders',orderId);
        repo.put('orders',{...row,exit_position_id:ctx?.exit_position_id ?? null,parent_order_ref:ctx?.parent_order_ref ?? null,broker_base_net:brokerNet(snap,intent.symbol),base_currency:snap.limits?.unit==='base_asset' ? snap.limits.base_currency : null,full_cost:risk.cost,prior_positions:snap.positions.filter(p=>p.symbol === intent.symbol && p.quantity !== '0').map(p=>p.position_id)});
      }
      if (target) repo.put('orders',{...repo.get('orders',target.id),broker_order_version:nativeVersion});
      if (action !== 'cancel') {
        const original=repo.get('reservations',orderId,true);
        repo.put('reservations',{id:orderId,accountKey:b.accountKey,active:true,reduceOnly:isClose,position_id:intent.position_id ?? null,symbol:intent.symbol,side:intent.side,broker_order_ref:target?.broker_order_ref ?? null,quantity:original ? max(original.quantity,intent.quantity) : intent.quantity,cost:original ? max(original.cost,risk.cost) : risk.cost,notional:original ? max(original.notional,risk.notional) : risk.notional,full_cost:original ? max(original.full_cost,risk.cost) : risk.cost,full_notional:original ? max(original.full_notional,risk.notional) : risk.notional,currency:risk.currency});
      }
      const op=repo.put('operations',{id:opKey,operation_id:id,shared_binding:b.native,binding_id:b.id,accountKey:b.accountKey,order_ref:orderId,action,intent,protection_intent:desired,fingerprint,scope_digest:subject,proposed_cost:risk.cost,proposed_notional:risk.notional,state:'prepared',submission_attempted:false,broker_accepted:null,created_at:at,updated_at:at});
      repo.put('dispatch',{id:b.accountKey,operation_id:id,receipt_id:opKey});
      audit(repo,b,'order_update',{order_ref:orderId,plan_id:ctx?.plan_id ?? null,payload:{...receipt(op,repo.get('orders',orderId)),intent,benchmark:repo.get('orders',orderId).benchmark,quote_currency:risk.currency,contract_size:risk.contract_size,strategy_ref:ctx?.strategy_ref ?? null,decision_ref:ctx?.decision_ref ?? null}},at);
      return {op};
    });
    if (ready.duplicate) return ready.duplicate;
    const op = ready.op;
    repo.transaction(()=>{
      demand(repo.get('operations',op.id).state === 'prepared' && repo.get('dispatch',b.accountKey,true)?.receipt_id === op.id,'REVISION_CONFLICT','Command was reconciled before native dispatch');
      if (ctx) ctx.assertCurrent();
      const order=repo.get('orders',op.order_ref);
      repo.put('operations',{...op,state:'submitting',submission_attempted:null,updated_at:now()});
      if (action === 'submit') repo.put('orders',{...order,state:'submitting',updated_at:now()});
    });
    let result;
    try {
      const native = await api.call(b.backend,action,{...request,observation:check.observation},signal);
      result = await bookReceipt(b,op,native,signal);
    } catch (error) { result = error?.details?.submission_attempted === false ? applyReceipt(repo,b,op,{state:'rejected',submission_attempted:false,broker_accepted:false,fills:[],code:error.code ?? null,message:error.message ?? null,evidence:{code:error.code ?? null,message:error.message ?? null}},now) : unknownReceipt(repo,b,op,error,now); }
    finally { releaseDispatch(b,op); }
    await protect.maintainOrder(b,repo.get('orders',op.order_ref),signal);
    return {...result,protection:protect.status(op.order_ref)};
  }
  function releaseDispatch(b,op) {
    repo.transaction(()=>{if (repo.get('dispatch',b.accountKey,true)?.receipt_id === op.id) repo.delete('dispatch',b.accountKey);});
  }
  async function reconcile(b,op,signal) {
    demand(digest(op.shared_binding)===digest(b.native),'BINDING_CHANGED','Recover the original order only on its exact account and adapter revision');
    await api.verifyBinding(b,signal);
    const o=repo.get('orders',op.order_ref);
    if (op.state === 'prepared') {
      // A separate transaction marks submitting before the broker call. A durable
      // prepared row is positive evidence that this process never crossed it.
      const result = repo.transaction(()=>{
        const live=repo.get('operations',op.id);
        if (live.state !== 'prepared') return null;
        const value=applyReceipt(repo,b,live,{state:'rejected',submission_attempted:false,broker_accepted:false,fills:[],evidence:{reason:'prepared_without_dispatch'}},now);
        releaseDispatch(b,op); return value;
      });
      if (result) return result;
    }
    const native = await api.call(b.backend,'recover',{binding:b.native,operationId:op.operation_id,symbol:o.intent.symbol},signal);
    const result = await bookReceipt(b,op,native,signal);
    if (!['unknown','submitting'].includes(result.state)) releaseDispatch(b,op);
    await protect.maintainOrder(b,repo.get('orders',op.order_ref),signal);
    return {...result,protection:protect.status(op.order_ref)};
  }
  const protect = protectionService({repo,api,host,now,releaseDispatch,execute:order});
  async function maintain(bindingId,symbol,signal) {
    const b=api.binding(bindingId), orders=repo.list('orders').filter(o=>o.binding_id === b.id && (!symbol || o.intent.symbol === symbol));
    const results=[],gaps=[];
    for(const pending of repo.list('settlements').filter(p=>p.pending && p.accountKey===b.accountKey && (!symbol||p.symbol===symbol))) {
      try {const observed=repo.get('account_versions',b.accountKey,true)?.seq ?? 0,snap=await api.snapshot(b,pending.symbol,signal);repo.transaction(()=>{if((repo.get('account_versions',b.accountKey,true)?.seq ?? 0)===observed)confirmPositions(repo,b,snap,pending.symbol,now());});}catch(e){gaps.push({symbol:pending.symbol,code:e.code??'SETTLEMENT_UNCONFIRMED'});}
    }
    for (const op of repo.list('operations').filter(op=>op.binding_id === b.id && op.action !== 'submit' && ['prepared','submitting','unknown','working'].includes(op.state) && (!symbol || op.intent.symbol === symbol))) {
      try {results.push(await reconcile(b,op,signal));} catch(e){gaps.push({operation_id:op.operation_id,code:e.code ?? 'UNAVAILABLE'});}
    }
    const candidates=orders.filter(o=>needsOrderCheck(o,now()) || o.protection_mode !== 'none' && o.filled_qty!=='0' && svcProtectionOpen(o.id));
    const cursorId=key(b.id,symbol ?? '*'), previous=repo.get('sweep_cursor',cursorId,true)?.last;
    const rotate=previous ? [...candidates.filter(o=>o.id>previous),...candidates.filter(o=>o.id<=previous)] : candidates;
    for (const o of rotate.slice(0,150)) {
      try {
        const op = resolveOp(b,o.submitted_id);
        if (op && needsOrderCheck(o,now())) results.push(await reconcile(b,op,signal));
        else await protect.maintainOrder(b,o,signal);
      } catch (e) { gaps.push({order_ref:o.id,code:e.code ?? 'UNAVAILABLE'}); }
    }
    if(rotate.length>150)repo.put('sweep_cursor',{id:cursorId,last:rotate[149].id});
    return {results,gaps};
  }
  function svcProtectionOpen(orderId) {return repo.get('protection',orderId,true)?.state!=='closed';}
  const manualExit=(args,ctx,signal)=>order({...args,action:'submit',protection:'none'},ctx,signal,false,true);
  return {order,manualExit,check:(args,signal,ctx)=>order({...args,action:args.action ?? 'submit'},ctx,signal,true),resolveOp,targetOrder,reconcile,maintain,protection:protect};
}
