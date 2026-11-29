import { Decimal as D, amount, audit, demand, digest, key, max, min, sum, netPosition, time } from './common.js';
import { assetBalance } from './sizing-risk.js';

const aliases = {accepted:'working',modified:'working',pending:'working',placed:'working',submitted:'working',open:'working',partially_filled:'partially_filled',partial:'partially_filled',done:'filled',filled:'filled',canceled:'cancelled',cancelled:'cancelled',expired:'cancelled',rejected:'rejected',working:'working'};
const terminal = new Set(['filled','rejected','cancelled']);
const followups = [2000,30000,300000,3600000,86400000,604800000];
export function needsOrderCheck(order, at) {
  return ['prepared','submitting','working','partially_filled','unknown'].includes(order.state) || (order.state==='cancelled' && Number.isFinite(order.next_reconcile_at) && order.next_reconcile_at <= at);
}
export function publicOrder(o) {
  const uncertain=['unknown','submitting'].includes(o.state);
  return {order_ref:o.id,order_version:o.version,broker_order_ref:o.broker_order_ref ?? null,broker_order_version:o.broker_order_version ?? null,state:o.state,filled_qty:uncertain ? null : o.filled_qty,remaining_qty:uncertain ? null : o.remaining_qty,working_qty:uncertain ? null : terminal.has(o.state) ? '0' : o.remaining_qty,known_filled_qty:o.filled_qty,evidence_at:o.updated_at,protection_mode:o.protection_mode,...(o.rejection_code?{rejection_code:o.rejection_code}:{}),...(o.rejection_message?{rejection_message:o.rejection_message}:{})};
}
export function receipt(op, order) {
  const rejectionCode=op.reason_code ?? op.evidence?.code ?? order.rejection_code ?? null;
  const rejectionMessage=op.reason_message ?? op.evidence?.message ?? order.rejection_message ?? null;
  return {...publicOrder(order),receipt_id:op.id,operation_id:op.operation_id,action:op.action,state:(op.action === 'submit' ? order.state : op.state),order_state:order.state,submission_attempted:op.submission_attempted,broker_accepted:op.broker_accepted,gaps:op.gaps ?? [],...(rejectionCode?{rejection_code:rejectionCode}:{}),...(rejectionMessage?{rejection_message:rejectionMessage}:{}),evidence_at:op.updated_at};
}
function journal(repo,binding,order,type,payload,now) {
  return audit(repo,binding,type,{order_ref:order.id,parent_order_ref:order.parent_order_ref ?? null,plan_id:order.plan_id ?? null,payload},now);
}
function fillFact(raw, order) {
  demand(raw && typeof raw.fill_id === 'string' && raw.fill_id && raw.orderRef === order.broker_order_ref && raw.symbol === order.intent.symbol && raw.side === order.intent.side,'FILL_CONFLICT','Broker fill identity or side does not match the original order');
  const fact = {fill_id:raw.fill_id,orderRef:raw.orderRef,symbol:raw.symbol,side:raw.side,quantity:amount(raw.quantity,'fill quantity',true),price:amount(raw.price,'fill price',true)};
  return {...fact,fee:raw.fee ?? raw.commission ?? null,broker_fee:raw.broker_fee ?? null,fee_currency:raw.fee_currency ?? raw.commission_currency ?? null,time:raw.time ?? null,position_id:raw.position_id ?? null,entry:raw.entry ?? null,swap:raw.swap ?? null,realized_pnl:raw.realized_pnl ?? null,reason:raw.reason ?? null};
}
function nativeFillKey(binding,fill) {return binding.backend === 'binance' ? key(binding.accountKey,fill.symbol,fill.fill_id) : key(binding.accountKey,fill.fill_id);}
function netFill(f,base) {
  const signed=f.side==='buy' ? f.quantity : D.sub('0',f.quantity);
  return base && f.fee_currency===base && f.fee!=null ? D.sub(signed,D.abs(f.fee)) : signed;
}
export function brokerNet(snap,symbol) {
  return assetBalance(snap)?.total ?? netPosition(snap.positions,symbol);
}
// Only executions attributed to this plan may back an exit. Separate tickets
// on hedging accounts are never netted against one another.
export function planPosition(repo,b,planId,symbol,snap,requestedTicket,exclude) {
  const orders=repo.list('orders').filter(o=>o.binding_id===b.id && o.plan_id===planId && o.intent.symbol===symbol);
  const byId=new Map(orders.map(o=>[o.id,o]));
  const fills=repo.list('fills').filter(f=>byId.has(f.order_ref));
  const asset=assetBalance(snap);
  let position, tagged=fills;
  if (asset) demand(!requestedTicket,'POSITION_MISMATCH','Asset balance exits have no position ticket');
  else {
    const positions=snap.positions.filter(p=>p.symbol===symbol);
    const known=new Map(orders.map(o=>[o.id,o.intent.position_id ?? repo.get('protection',o.id,true)?.position_id]));
    const tickets=new Set(fills.map(f=>f.position_id ?? known.get(f.order_ref)).filter(Boolean));
    if (b.identity.accountModel==='margin_lots' || b.identity.capabilities.shortSelling) demand(tickets.size,'POSITION_MISMATCH','The plan has no confirmed native position ticket');
    const candidates=positions.filter(p=>requestedTicket ? [p.position_id,p.identifier].includes(requestedTicket) :
      !tickets.size || tickets.has(p.position_id) || tickets.has(p.identifier));
    demand(candidates.length===1,'POSITION_MISMATCH','Select one broker-confirmed, plan-attributed position');
    position=candidates[0];
    const ids=new Set([position.position_id,position.identifier].filter(Boolean));
    tagged=fills.filter(f=>{const id=f.position_id ?? known.get(f.order_ref);
      return id ? ids.has(id) : positions.length===1 && !tickets.size;});
  }
  const net=sum(tagged.map(f=>netFill(f,asset?.base)));
  demand(D.compare(net,'0')!==0,'POSITION_MISMATCH','The plan has no confirmed open quantity');
  const side=D.compare(net,'0')>0?'sell':'buy', total=D.abs(net);
  if (asset) demand(side==='sell' && D.compare(asset.total,total)>=0,'POSITION_MISMATCH','Broker holdings no longer cover the plan-attributed base asset');
  else demand((side==='sell' ? ['buy','long'] : ['sell','short']).includes(position.side),'POSITION_MISMATCH','The plan and broker position sides differ');
  const reserves=repo.list('reservations').filter(r=>r.active && r.reduceOnly && r.id!==exclude && byId.has(r.id)
    && r.side===side && (!position?.position_id || !r.position_id || r.position_id===position.position_id));
  const unreserved=D.sub(total,sum(reserves.map(r=>r.quantity)));
  const available=min(unreserved,asset ? asset.free : min(position.quantity,position.available_quantity ?? position.quantity));
  return {side,quantity:max('0',available),position_id:position?.position_id ?? null};
}

// Spot balances are fungible. Assign directed software exits to their entry
// first, then allocate other plan sells (including manual exits) FIFO.
export function spotEntryRemainder(repo,b,entry,base) {
  const orders=repo.list('orders').filter(o=>o.binding_id===b.id && o.plan_id===entry.plan_id && o.intent.symbol===entry.intent.symbol);
  const byId=new Map(orders.map(o=>[o.id,o]));
  const buys=new Map(), directed=new Map();
  let otherSells='0';
  for (const f of repo.list('fills')) {
    const o=byId.get(f.order_ref);
    if (!o) continue;
    const net=netFill(f,base);
    if (f.side==='buy') buys.set(o.id,D.add(buys.get(o.id) ?? '0',net));
    else if (o.parent_order_ref) directed.set(o.parent_order_ref,D.add(directed.get(o.parent_order_ref) ?? '0',D.abs(net)));
    else otherSells=D.add(otherSells,D.abs(net));
  }
  for (const [id,sold] of directed) otherSells=D.add(otherSells,max('0',D.sub(sold,buys.get(id) ?? '0')));
  for (const o of orders.sort((a,b)=>a.created_at-b.created_at || a.id.localeCompare(b.id))) {
    const left=max('0',D.sub(buys.get(o.id) ?? '0',directed.get(o.id) ?? '0'));
    const allocated=min(left,otherSells);
    if (o.id===entry.id) return D.sub(left,allocated);
    otherSells=D.sub(otherSells,allocated);
  }
  return '0';
}
function bookFill(repo,binding,order,raw,at) {
  const f = fillFact(raw,order), id = nativeFillKey(binding,f), previous = repo.get('fills',id,true);
  if (previous) {
    const merge = {...previous};
    for (const name of Object.keys(f)) {
      if (f[name] == null) continue;
      demand(previous[name] == null || digest(previous[name]) === digest(f[name]),'FILL_CONFLICT','Conflicting broker evidence for one fill ID');
      merge[name] = f[name];
    }
    if (digest(previous) !== digest(merge)) { repo.put('fills',merge); journal(repo,binding,order,'fill_evidence',f,at); }
    return false;
  }
  repo.put('fills',{id,...f,accountKey:binding.accountKey,order_ref:order.id,plan_id:order.plan_id,available_at:at});
  journal(repo,binding,order,'fill',f,at);
  const pool = key(binding.accountKey,f.symbol), position = repo.get('fill_positions',pool,true);
  const delta=netFill(f,order.base_currency);
  const net = D.add(position?.net_qty ?? '0',delta);
  repo.put('fill_positions',{id:pool,accountKey:binding.accountKey,symbol:f.symbol,net_qty:net});
  const previousSettlement=repo.get('settlements',pool,true);
  const base=previousSettlement?.pending ? previousSettlement.expected_net : order.broker_base_net ?? previousSettlement?.expected_net;
  const expected=base==null?null:D.add(base,delta);
  repo.put('settlements',{id:pool,accountKey:binding.accountKey,binding_id:binding.id,symbol:f.symbol,pending:true,expected_net:expected,last_fill_id:f.fill_id,recorded_at:at});
  journal(repo,binding,order,'position_update',{symbol:f.symbol,accounted_net_change:net,fill_id:f.fill_id},at);
  return true;
}
export function confirmPositions(repo,binding,snapshot,symbol,now) {
  if(snapshot.complete!==true || !Array.isArray(snapshot.positions) || !Number.isFinite(time(snapshot.observed_at)) || now-time(snapshot.observed_at)>30000 || time(snapshot.observed_at)>now+1000)return;
  for(const p of repo.list('settlements').filter(p=>p.pending && p.accountKey===binding.accountKey)) {
    if(binding.backend==='binance' && p.symbol!==symbol || time(snapshot.observed_at)<p.recorded_at)continue;
    if(p.expected_net!=null && D.compare(brokerNet(snapshot,p.symbol),p.expected_net)===0)repo.put('settlements',{...p,pending:false,confirmed_at:time(snapshot.observed_at)});
  }
}
function scaleReservation(repo,order) {
  const hold = repo.get('reservations',order.id,true);
  if (!hold) return;
  const closed = terminal.has(order.state);
  const fraction = D.div(order.remaining_qty,order.intent.quantity);
  repo.put('reservations',{...hold,active:!closed,broker_order_ref:order.broker_order_ref,quantity:closed ? '0' : order.remaining_qty,cost:closed ? '0' : D.mul(hold.full_cost,fraction),notional:closed ? '0' : D.mul(hold.full_notional,fraction)});
}
export function bookBrokerExits(repo,binding,entry,exits,at) {
  return repo.transaction(()=>{
    const refs=new Set();
    for(const raw of exits) {
      const previous=repo.get('fills',nativeFillKey(binding,raw),true);
      if(previous){const original=repo.get('orders',previous.order_ref);bookFill(repo,binding,original,raw,at);refs.add(original.id);continue;}
      const id='broker-exit-'+key(binding.accountKey,raw.orderRef);
      const child=repo.get('orders',id,true) ?? {id,accountKey:binding.accountKey,binding_id:binding.id,parent_order_ref:entry.id,plan_id:entry.plan_id,intent:{symbol:entry.intent.symbol,side:raw.side,order_type:'broker_exit'},currency:entry.currency,contract_size:entry.contract_size,broker_order_ref:raw.orderRef,protection_mode:'none',state:'observed_fill',filled_qty:'0',remaining_qty:null,version:0,created_at:at};
      demand(child.parent_order_ref===entry.id,'FILL_CONFLICT','Protective exit belongs to another entry position');
      bookFill(repo,binding,child,raw,at);
      child.filled_qty=sum(repo.list('fills').filter(f=>f.order_ref===id).map(f=>f.quantity));child.version++;child.updated_at=at;
      repo.put('orders',child);refs.add(id);
      journal(repo,binding,child,'order_update',{...publicOrder(child),intent:child.intent,benchmark:null,quote_currency:entry.currency,contract_size:entry.contract_size},at);
    }
    return [...refs];
  });
}
export function applyReceipt(repo,binding,op0,native,now) {
  return repo.transaction(()=>{
    const op = repo.get('operations',op0.id), order = repo.get('orders',op.order_ref);
    const at = now(), before = digest(publicOrder(order));
    const nativeState = aliases[String(native?.state ?? '').toLowerCase()] ?? 'unknown';
    const accepted = [false,true].includes(native?.broker_accepted) ? native.broker_accepted : null;
    const attempted = [false,true].includes(native?.submission_attempted) ? native.submission_attempted : null;
    const nativeRef = native?.orderRef;
    if (nativeRef && op.action === 'submit') {
      demand(!order.broker_order_ref || order.broker_order_ref === nativeRef, 'BROKER_REF_CONFLICT','Broker returned two references for the same submission');
      order.broker_order_ref = nativeRef;
    }
    const version=native?.version ?? native?.expectedVersion ?? native?.evidence?.order?.version;
    if (nativeRef && nativeRef===order.broker_order_ref && typeof version==='string' && version.trim()) order.broker_order_version=version;
    for (const f of native?.fills ?? []) {
      if (!order.broker_order_ref || f.orderRef !== order.broker_order_ref) continue;
      bookFill(repo,binding,order,f,at);
    }
    const filled = sum(repo.list('fills').filter(f=>f.order_ref === order.id).map(f=>f.quantity));
    let state = order.state;
    let result = nativeState;
    const gaps = [];
    const noSend = attempted === false && accepted === false;
    if (op.action === 'submit') {
      if (nativeState === 'rejected' && (noSend || accepted === false)) state = 'rejected';
      else if (nativeState === 'cancelled') state = 'cancelled';
      else if (nativeState === 'unknown') state = terminal.has(state) ? state : 'unknown';
      else if (accepted === true && order.broker_order_ref && !terminal.has(state)) state = 'working';
      else if (!terminal.has(state)) state = 'unknown';
      result = state;
    } else if (op.action === 'cancel') {
      if (nativeState === 'cancelled' && accepted === true) state = 'cancelled';
      else if (nativeState === 'unknown' && !terminal.has(state)) state = 'unknown';
      result = noSend ? 'rejected' : nativeState;
    } else if (op.action === 'modify') {
      if (accepted === true && ['working','partially_filled'].includes(nativeState)) {
        order.intent = {...op.intent}; state = terminal.has(state) ? state : 'working';
        if (op.protection_intent) order.protection_intent=op.protection_intent;
        order.full_notional=op.proposed_notional;order.full_cost=op.proposed_cost;
      } else if (!noSend && nativeState !== 'rejected' && !terminal.has(state)) state = 'unknown';
      if (accepted === true && ['working','partially_filled'].includes(nativeState) || noSend || nativeState === 'rejected') {
        const reservation=repo.get('reservations',order.id,true);
        if(reservation)repo.put('reservations',{...reservation,full_notional:order.full_notional,full_cost:order.full_cost ?? order.full_notional});
      }
      result = noSend ? 'rejected' : nativeState;
    }
    const quantity = order.intent.quantity;
    const remaining = max('0',D.sub(quantity,filled));
    if (D.compare(filled,quantity) === 0 && filled !== '0') {state = 'filled'; if (op.action === 'submit') result = 'filled';}
    else if (D.compare(filled,quantity)>0 || nativeState === 'filled' || native?.filled_quantity != null && D.compare(native.filled_quantity,filled)>0 || nativeState === 'partially_filled' && filled === '0') {
      state = 'unknown'; gaps.push('incomplete_or_conflicting_fill_evidence'); if (op.action === 'submit') result = 'unknown';
    } else if (filled !== '0' && !terminal.has(state) && state !== 'unknown') {state = 'partially_filled'; if (op.action === 'submit') result = state;}
    const reasonCode = result === 'rejected' ? (native?.code ?? native?.evidence?.code ?? op.reason_code ?? null) : null;
    const reasonMessage = result === 'rejected' ? (native?.message ?? native?.evidence?.message ?? op.reason_message ?? null) : null;
    order.state = state; order.filled_qty = filled; order.remaining_qty = remaining;
    if (state === 'rejected' && reasonCode) order.rejection_code = reasonCode;
    if (state === 'rejected' && reasonMessage) order.rejection_message = reasonMessage;
    if (state === 'cancelled') {
      order.cancelled_at ??= at;
      order.next_reconcile_at = followups.map(delay=>order.cancelled_at+delay).find(next=>next>at) ?? null;
    } else order.next_reconcile_at=null;
    const changed = digest(publicOrder(order)) !== before;
    if (changed) {order.version++; order.updated_at = at;}
    repo.put('orders',order); scaleReservation(repo,order);
    if (order.protection_mode !== 'none' && filled !== '0') {
      const old = repo.get('protection',order.id,true);
      if (!old || old.entry_filled_qty !== filled) repo.put('protection',{...old,id:order.id,accountKey:binding.accountKey,binding_id:binding.id,plan_id:order.plan_id,mode:order.protection_mode,state:'pending',requested_qty:filled,covered_qty:old?.covered_qty ?? '0',entry_filled_qty:filled});
    }
    const updated = repo.put('operations',{...op,state:result,submission_attempted:op.submission_attempted === true ? true : attempted,broker_accepted:op.broker_accepted === true ? true : accepted,updated_at:at,gaps,evidence:native?.evidence ?? op.evidence ?? null,...(reasonCode?{reason_code:reasonCode}:{}),...(reasonMessage?{reason_message:reasonMessage}:{})});
    if (changed || op.state !== result) journal(repo,binding,order,'order_update',{...receipt(updated,order),intent:order.intent,benchmark:order.benchmark,quote_currency:order.currency,contract_size:order.contract_size,strategy_ref:order.strategy_ref ?? null,decision_ref:order.decision_ref ?? null},at);
    return receipt(updated,order);
  });
}
export function unknownReceipt(repo,binding,op,error,now) {
  const result = applyReceipt(repo,binding,op,{state:'unknown',submission_attempted:null,broker_accepted:null,fills:[],evidence:{code:error?.code ?? 'BROKER_RESPONSE_LOST'}},now);
  return {...result,recovery:'Use trade_status with reconcile:true and the original operation_id.'};
}
export function ledgerEvents(repo,binding,planId,after = 0,limit = 50) {
  const list = repo.list('audit').filter(e=>e.binding_id === binding.id && e.plan_id === planId && e.seq > after && ['fill','order_update','position_update'].includes(e.type)).slice(0,Math.min(200,Math.max(1,limit)));
  return {items:list.map(e=>({seq:e.seq,event_id:'execution-' + e.id,type:e.type,available_at:e.available_at,payload:e.payload})),next_seq:list.at(-1)?.seq ?? after};
}

