import { amount, audit, demand, Decimal as D, digest, key, min, sum } from './common.js';
import { assetBalance, ensureFresh } from './sizing-risk.js';
import { bookBrokerExits, planPosition, spotEntryRemainder } from './reconcile.js';

function samePrice(observed,wanted) {
  if (!wanted) return true;
  try { return observed != null && D.compare(observed,wanted) === 0; } catch { return false; }
}
export function protectionService({repo,api,host,now,execute}) {
  function status(id) {
    const p=repo.get('protection',id,true);
    return p ? {mode:p.mode,strategy:p.strategy ?? 'position_ticket',state:p.state,requested_qty:p.requested_qty,covered_qty:p.covered_qty,position_id:p.position_id ?? null,operation_id:p.protect_operation ?? null,gap:p.gap ?? null} : null;
  }
  function record(b,o,patch) {
    return repo.transaction(()=>{
      const previous=repo.get('protection',o.id,true);
      const p={...previous,id:o.id,binding_id:b.id,accountKey:b.accountKey,plan_id:o.plan_id,mode:o.protection_mode,strategy:previous?.strategy ?? 'position_ticket',requested_qty:o.filled_qty,entry_filled_qty:o.filled_qty,covered_qty:'0',gap:null,...patch};
      if (!previous || digest(previous) !== digest(p)) {
        repo.put('protection',p);
        audit(repo,b,'protection',{order_ref:o.id,plan_id:o.plan_id,payload:status(o.id)},now());
      }
      if (['confirmed','closed'].includes(p.state) && p.protect_operation) {
        const opKey=key(b.accountKey,p.protect_operation), pending=repo.get('protect_commands',opKey,true);
        if(pending && pending.order_ref===o.id){
          if(pending.state!=='confirmed')repo.put('protect_commands',{...pending,state:'confirmed'});
          if(repo.get('dispatch',b.accountKey,true)?.receipt_id===opKey)repo.delete('dispatch',b.accountKey);
        }
      }
      return p;
    });
  }
  const flights = new Map();
  async function maintainOrder(b,o,signal) {
    if (o.protection_mode === 'none' || o.filled_qty === '0') return null;
    const existing=flights.get(o.id);
    if (existing) return existing;
    const running=inspect(b,o,signal).catch(error=>record(b,o,{state:'unknown',gap:error.code ?? 'PROTECTION_UNAVAILABLE'})).finally(()=>flights.delete(o.id));
    flights.set(o.id,running);
    return running;
  }
  async function softwareExit(b,o,snap,position_id,left,strategy,signal,available=left) {
    const requested_qty=left, prices=o.protection_intent, info={position_id,strategy,requested_qty};
    const side=o.intent.side==='buy' ? 'sell' : 'buy', selling=side==='sell';
    const quote=selling ? snap.quote.bid : snap.quote.ask;
    const stop=prices.stop_loss && (selling ? D.compare(quote,prices.stop_loss)<=0 : D.compare(quote,prices.stop_loss)>=0);
    const take=prices.take_profit && (selling ? D.compare(quote,prices.take_profit)>=0 : D.compare(quote,prices.take_profit)<=0);
    const previous=repo.get('protection',o.id,true)?.protect_operation;
    const pending=previous && repo.get('operations',key(b.accountKey,previous),true);
    if (pending) {
      const child=repo.get('orders',pending.order_ref);
      if (!['filled','cancelled','rejected'].includes(child.state))
        return record(b,o,{...info,state:'pending',protect_operation:previous,gap:'software_exit_pending'});
    }
    if (!stop && !take) return record(b,o,{...info,state:'software_armed',gap:'local_monitor_required'});
    const bps=o.max_slippage_bps ?? repo.get('plans',o.plan_id,true)?.spec.scope?.max_slippage_bps ?? 25;
    demand(Number.isInteger(bps) && bps>=0 && bps<=1000,'INVALID_ARGUMENT','Invalid protective slippage bound');
    const value=D.quantize(D.mul(quote,D.div(String(10000+(selling?-bps:bps)),'10000')),snap.limits.price_step,selling?'floor':'ceil');
    demand(D.compare(value,'0')>0,'INVALID_ARGUMENT','No positive protective limit on the tick grid');
    const lot=D.quantize(min(left,available),snap.limits.quantity_step,'floor');
    if (D.compare(lot,snap.limits.minimum_quantity)<0) return record(b,o,{...info,state:'uncovered',gap:'insufficient_unreserved_native_quantity'});
    const op='exit-'+key(o.id,position_id,o.filled_qty,left,lot,prices), price={value,currency:snap.limits.currency};
    if (op===previous && pending) return record(b,o,{...info,state:'uncovered',protect_operation:op,gap:'software_exit_no_longer_working'});
    record(b,o,{...info,state:'pending',protect_operation:op,gap:'software_exit_pending'});
    const result=await execute({action:'submit',binding_id:b.id,binding_revision:o.binding_revision,operation_id:op,protection:'none',
      intent:{symbol:o.intent.symbol,side,order_type:'limit',reduce_only:true,limit_price:price,quantity:{value:lot,unit:snap.limits.unit},...(position_id?{position_id}:{})}},
      {plan_id:o.plan_id,plan_revision:o.plan_revision,epoch:o.epoch,scope_digest:o.scope_digest,authorization_id:o.authorization_id,
        protection:'software_managed',exit_position_id:position_id,parent_order_ref:o.id,assertCurrent:()=>{
          const current=repo.get('protection',o.id);
          demand(current.protect_operation===op && current.position_id===position_id,'POSITION_MISMATCH','Protection changed before exit dispatch');
        }},signal);
    return record(b,o,{...info,state:['working','partially_filled','filled'].includes(result.order_state)?'pending':'unknown',
      protect_operation:op,gap:'confirm_software_exit_and_flat_position'});
  }
  async function inspect(b,o,signal) {
    demand(o.binding_revision === b.binding_revision,'BINDING_CHANGED','Protection belongs to the original account revision');
    await api.verifyBinding(b,signal);
    let snap=await api.snapshot(b,o.intent.symbol,signal);
    ensureFresh(snap,now(),o.protection_mode === 'software_managed');
    if (snap.limits?.unit==='base_asset') {
      const strategy='asset_balance', position_id=null, balance=assetBalance(snap);
      demand(o.protection_mode==='software_managed' && o.intent.side==='buy','UNSUPPORTED_CAPABILITY','Asset balances support software protection on plan-acquired holdings');
      const left=spotEntryRemainder(repo,b,o,balance.base);
      if (left==='0') return record(b,o,{strategy,position_id,state:'closed',requested_qty:'0'});
      if (D.compare(balance.total,left)<0) return record(b,o,{strategy,position_id,state:'unknown',requested_qty:left,gap:'base_balance_does_not_cover_attributed_fills'});
      let exposure;
      try { exposure=planPosition(repo,b,o.plan_id,o.intent.symbol,snap); }
      catch (error) {
        if (error.code!=='POSITION_MISMATCH') throw error;
        return record(b,o,{strategy,position_id,state:'unknown',requested_qty:left,gap:'base_balance_does_not_cover_attributed_fills'});
      }
      return softwareExit(b,o,snap,position_id,left,strategy,signal,exposure.quantity);
    }
    const prior=repo.get('protection',o.id,true);
    const entries=repo.list('fills').filter(f=>f.order_ref === o.id);
    const tickets=[...new Set(entries.map(f=>f.position_id).filter(Boolean))];
    const localOrders=repo.list('orders').filter(r=>r.accountKey === b.accountKey);
    const orderMap=new Map(localOrders.map(r=>[r.id,r]));
    const brokerPosition=prior?.position_id ?? (tickets.length === 1 ? tickets[0] : null);
    const lifecycleId=prior?.lifecycle_id ?? (tickets.length === 1 ? tickets[0] : brokerPosition);
    const candidate=snap.positions.filter(p=>p.symbol === o.intent.symbol && (p.side === o.intent.side || p.side === (o.intent.side === 'buy' ? 'long' : 'short')) && (!brokerPosition || p.position_id === brokerPosition || p.identifier === lifecycleId));
    let match=candidate.length === 1 ? candidate[0] : null;
    const closed=brokerPosition ? sum(repo.list('fills').filter(f=> {const exit=orderMap.get(f.order_ref); return exit?.intent.side !== o.intent.side && ((exit?.parent_order_ref===o.id && (exit.intent.order_type==='broker_exit' || exit.intent.reduce_only)) || (exit?.intent.position_id === brokerPosition && (exit.intent.reduce_only || exit.intent.order_type === 'close' || exit.exit_position_id === brokerPosition)));}).map(f=>f.quantity)) : '0';
    let left=D.sub(o.filled_qty,min(closed,o.filled_qty));
    if (left === '0' && !candidate.length) return record(b,o,{position_id:brokerPosition,state:'closed',requested_qty:'0',covered_qty:'0'});
    if (!match?.position_id || tickets.length > 1 || !brokerPosition && o.prior_positions?.length || D.compare(match.quantity,left) !== 0) {
      // A broker-confirmed flat position can close attached SL/TP independently
      // of a locally originated exit. Preserve the missing closing deal in review.
      let verified=false;
      if (lifecycleId && tickets.length<=1 && b.backend === 'mt5') {
        snap=await api.snapshot(b,o.intent.symbol,signal,lifecycleId);ensureFresh(snap,now(),false);
        const coverage=snap.fill_coverage, history=(snap.fills ?? []).filter(f=>f.position_id===lifecycleId && f.symbol===o.intent.symbol);
        const entryIds=new Set(entries.map(f=>f.fill_id)),ins=history.filter(f=>f.side===o.intent.side);
        const exits=history.filter(f=>f.side!==o.intent.side && f.fill_id && f.orderRef);
        const dedup=new Map(exits.map(f=>[f.fill_id,f]));
        const current=snap.positions.filter(p=>p.symbol===o.intent.symbol && (p.position_id===brokerPosition || p.identifier===lifecycleId));
        const remainder=D.sub(o.filled_qty,sum([...dedup.values()].map(f=>amount(f.quantity,'exit quantity',true))));
        if (coverage?.kind==='native_position_deals' && coverage.position_id===lifecycleId && coverage.complete===true && ins.length && ins.every(f=>entryIds.has(f.fill_id)) && dedup.size && ((remainder==='0' && !current.length) || (D.compare(remainder,'0')>0 && current.length===1 && current[0].side===o.intent.side && D.compare(current[0].quantity,remainder)===0))) {
          const refs=bookBrokerExits(repo,b,o,[...dedup.values()],now());
          if(remainder==='0')return record(b,o,{position_id:brokerPosition,lifecycle_id:lifecycleId,state:'closed',requested_qty:'0',covered_qty:'0',exit_order_refs:refs});
          left=remainder;match=current[0];verified=true;
        }
      }
      if(!verified)return record(b,o,{position_id:brokerPosition,state:'unknown',requested_qty:left,gap:'position_ticket_or_net_quantity_unresolved'});
    }
    const position_id=match.position_id, requested_qty=left, prices=o.protection_intent;
    const frozenLeg=match.protection_state === 'unknown' || (match.protection_legs ?? []).some(l=>['unknown','submitting'].includes(l.state));
    if (frozenLeg) return record(b,o,{position_id,state:'unknown',requested_qty,gap:'protective_leg_unresolved'});
    if (o.protection_mode === 'software_managed') return softwareExit(b,o,snap,position_id,left,'position_ticket',signal);
    if (samePrice(match.stop_loss,prices.stop_loss) && samePrice(match.take_profit,prices.take_profit))
      return record(b,o,{position_id,state:'confirmed',requested_qty,covered_qty:left});
    if (!o.plan_id) return record(b,o,{position_id,state:'uncovered',requested_qty,gap:'attached_prices_not_confirmed_by_broker'});
    const op='protect-' + key(o.id,position_id,left,prices), rowId=key(b.accountKey,op);
    const old=repo.get('protect_commands',rowId,true);
    if (old) {
      if (old.state === 'submitting' || old.state === 'unknown') {
        const recovered=await api.call(b.backend,'recover',{binding:b.native,operationId:op,symbol:o.intent.symbol},signal);
        if (recovered?.protection?.state === 'confirmed') repo.put('protect_commands',{...old,state:'acknowledged'});
      }
      return record(b,o,{position_id,state:'unknown',requested_qty,protect_operation:op,gap:'verify_both_prices_and_true_position_before_any_new_protection'});
    }
    const intent={...o.intent,quantity:left,position_id, ...(prices.stop_loss ? {stop_loss:prices.stop_loss} : {}),...(prices.take_profit ? {take_profit:prices.take_profit} : {})};
    const input={binding:b.native,operationId:op,plan_id:o.plan_id,authorization_id:o.authorization_id,reduce_only:true,scope_digest:o.scope_digest,intent};
    const granted=await host.tradingGrants.verify({...input,action:'protect'});
    demand(granted?.valid && !granted.already_consumed,'AUTHORIZATION_REQUIRED','Plan protection authorization is absent or has already been consumed');
    const claim=repo.transaction(()=>{
      if (repo.get('protect_commands',rowId,true) || repo.get('dispatch',b.accountKey,true)) return false;
      repo.put('protect_commands',{id:rowId,state:'submitting',operation_id:op,order_ref:o.id});
      repo.put('dispatch',{id:b.accountKey,operation_id:op,receipt_id:rowId});
      record(b,o,{position_id,state:'pending',requested_qty,protect_operation:op}); return true;
    });
    if (!claim) return status(o.id);
    try {
      const native=await api.call(b.backend,'protect',input,signal);
      const verified=native?.protection;
      if (verified?.state !== 'confirmed' || verified.position_id !== position_id || D.compare(verified.quantity,left) !== 0 || !samePrice(verified.stop_loss,prices.stop_loss) || !samePrice(verified.take_profit,prices.take_profit)) {
        repo.put('protect_commands',{id:rowId,state:'unknown',operation_id:op,order_ref:o.id});
        return record(b,o,{position_id,state:'unknown',requested_qty,protect_operation:op,gap:'broker_has_not_confirmed_all_protective_legs'});
      }
      repo.put('protect_commands',{id:rowId,state:'confirmed',operation_id:op,order_ref:o.id});
      return record(b,o,{position_id,state:'confirmed',requested_qty,covered_qty:left,protect_operation:op});
    } finally {
      repo.transaction(()=>{if (repo.get('dispatch',b.accountKey,true)?.receipt_id === rowId) repo.delete('dispatch',b.accountKey);});
    }
  }
  return {status,maintainOrder};
}

