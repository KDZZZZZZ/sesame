import { randomUUID } from 'node:crypto';
import { check,digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { amount,positiveAmount,nativeTicket,identityEnvelope,brokerReceipt,executionV2Capabilities } from '@sesame/plugin-sdk/execution-v2';
import { configuration } from './configuration.js';
import { readAccountRows,sameConnection,executionQuote } from './execution-evidence.js';
import { subscription } from './source-stream.js';

const capabilities={supportedOrderTypes:['limit'],supportedTif:['DAY'],modifyFields:[],attachedProtection:false,nativeOco:false,reduceOnly:false,
  shortSelling:false,quoteStream:'bounded_poll',accountStream:false,settlement:'T+1_sellable_quantity'};
const status={48:'working',49:'working',50:'working',51:'unknown',52:'unknown',53:'cancelled',54:'cancelled',55:'partially_filled',56:'filled',57:'rejected'};
const side=code=>String(code)==='23'?'buy':String(code)==='24'?'sell':null;
const mark=(binding,op)=>'SAt'+digest([binding.account,op]).slice(7,28);
function order(o){
  const quantity=amount(o.order_volume),filled=amount(o.traded_volume),orderRef=nativeTicket(o.order_id);
  check(orderRef && quantity!==null && filled!==null && Decimal.compare(filled,quantity)<=0,'Incomplete QMT native order','INVALID_PROVIDER_DATA');
  const row={orderRef,symbol:o.stock_code,side:side(o.order_type),quantity,filled_quantity:filled,remaining_quantity:Decimal.sub(quantity,filled),
    state:status[o.order_status]??'unknown',limit_price:amount(o.price),remark:o.order_remark??null};
  return {...row,version:digest(row)};
}
function fill(f){
  check(f.traded_id&&nativeTicket(f.order_id)&&positiveAmount(amount(f.traded_volume))&&positiveAmount(amount(f.traded_price)),'Incomplete QMT fill evidence','INVALID_PROVIDER_DATA');
  return {fill_id:String(f.traded_id),orderRef:nativeTicket(f.order_id),symbol:f.stock_code,side:side(f.order_type),quantity:amount(f.traded_volume),
    price:amount(f.traded_price),fee:null,time:null,native_time:f.traded_time??null};
}
export function qmtExecutionV2(host,service,config=()=>configuration(host)){
  async function identity(signal){
    const c=config(), a={accountId:c.account_id,connectionId:c.connection_id,revision:String(c.version)}, read=await service.native('asset',{},signal);
    check(sameConnection(read,a)&&read.asset?.account_id===a.accountId,'MiniQMT account identity changed','ACCOUNT_MISMATCH');
    // XtQuant exposes the STOCK account, not a portable demo attestation. An
    // explicit live-risk selection is never promoted into a simulated account.
    return identityEnvelope('qmt',a,c.execution_environment==='live'?'live':'unknown','cash_shares',capabilities,{unit:'share',currency:'CNY',environmentEvidence:'native_stock_account_explicit_live_risk_or_unknown'});
  }
  async function snapshot(binding,symbol,signal){
    const a=binding.account, [asset,pos,orders,fills,desc,tick]=await Promise.all([service.native('asset',{},signal),
      ...['positions','orders','fills'].map(op=>readAccountRows(service,op,a,signal)),
      symbol?service.native('describe',{symbols:[symbol]},signal):null,symbol?service.native('quotes',{symbols:[symbol]},signal):null]);
    for(const read of [asset,desc,tick].filter(Boolean))check(sameConnection(read,a),'QMT connection changed during observation','CONNECTION_CHANGED');
    check(asset.asset?.account_id===a.accountId,'QMT asset belongs to another account','ACCOUNT_MISMATCH');
    const instrument=desc?.items?.find(r=>r.symbol===symbol)?.detail, observed_at=Date.now();
    const q=symbol?executionQuote(tick?.items?.find(r=>r.symbol===symbol)?.tick,{receivedAt:observed_at}):null;
    if(symbol)check(instrument,'QMT instrument description unavailable','SOURCE_UNAVAILABLE');
    return {account:a,complete:true,observed_at,balances:[{currency:'CNY',available:amount(asset.asset.cash),total:amount(asset.asset.total_asset)}],
      positions:pos.map(v=>{check(/^\d+$/.test(String(v.volume))&&/^\d+$/.test(String(v.can_use_volume))&&BigInt(v.can_use_volume)<=BigInt(v.volume),'QMT sellable share quantity unavailable','INVALID_PROVIDER_DATA');
        return {position_id:v.stock_code,symbol:v.stock_code,side:'buy',quantity:String(v.volume),available_quantity:String(v.can_use_volume)};}),
      orders:orders.map(order),fills:fills.map(fill),quote:q?{bid:q.bid,ask:q.ask,observed_at:q.sourceTimeMs}:null,
      limits:{unit:'share',contract_size:'1',share_quantum:'1',quantity_step:amount(instrument?.MinLimitOrderVolume),quantity_step_policy:'conservative_multiples_of_native_minimum',
        minimum_quantity:amount(instrument?.MinLimitOrderVolume),maximum_quantity:amount(instrument?.MaxLimitOrderVolume),
        price_step:amount(instrument?.PriceTick),currency:'CNY',base_currency:null},gaps:['order_and_fill_history_current_trading_day_only']};
  }
  function cancelTarget(args,s) {
    const target=s.orders.find(o=>o.orderRef===args.orderRef),i=args.intent;
    return target?.version===args.expectedVersion && target.symbol===i.symbol && target.side===i.side && target.remaining_quantity===i.quantity &&
      ['working','partially_filled'].includes(target.state) && target.remark ? target : null;
  }
  function validate(args,s,signal,op){
    const i=args.intent,q=i.quantity,price=i.limit_price;
    const dec=positiveAmount(q)&&/^[1-9]\d*$/.test(q)&&BigInt(q)<=2147483647n&&positiveAmount(price);
    const notional=dec?Decimal.mul(q,price):null, base={check_basis:'venue_rules',notional,currency:'CNY',required_margin:op==='cancel'?'0':notional,observation:{symbol:i.symbol,observed_at:s.observed_at}};
    const fail=code=>({...base,ok:false,code});
    if(!dec||!/^\d{6}\.(SH|SZ|BJ)$/.test(i.symbol))return fail('INVALID_SHARE_QUANTITY');
    if(op==='cancel')return cancelTarget(args,s)?{...base,ok:true}:fail('ORDER_VERSION_CHANGED');
    if(!positiveAmount(s.limits.price_step)||Decimal.compare(Decimal.quantize(price,s.limits.price_step,'floor'),price)!==0)return fail('INVALID_PRICE_TICK');
    if(s.limits.minimum_quantity&&Decimal.compare(q,s.limits.minimum_quantity)<0 || s.limits.maximum_quantity&&Decimal.compare(q,s.limits.maximum_quantity)>0)return fail('INVALID_SHARE_QUANTITY');
    if(i.side==='sell' && Decimal.compare(s.positions.find(p=>p.symbol===i.symbol)?.available_quantity??'0',q)<0)return fail('T_PLUS_ONE_INSUFFICIENT_SELLABLE');
    if(!/^[1-9]\d*$/.test(s.limits.quantity_step??'')||BigInt(q)%BigInt(s.limits.quantity_step)!==0n)return fail('UNVERIFIED_SHARE_INCREMENT');
    if(i.side==='buy' && (s.balances[0].available==null || Decimal.compare(s.balances[0].available,notional)<0))return fail('INSUFFICIENT_FUNDS');
    if(i.side==='buy'?Decimal.compare(price,i.price_limit)>0:Decimal.compare(price,i.price_limit)<0)return fail('PRICE_LIMIT');
    return {...base,ok:true};
  }
  async function recover(row,signal){
    const a=row.binding.account, [orders,fills]=await Promise.all(['orders','fills'].map(op=>readAccountRows(service,op,a,signal)));
    const expected=row.orderRef??row.receipt?.orderRef, tag=mark(row.binding,row.operationId);
    const candidates=orders.map(order).filter(o=>o.symbol===row.intent.symbol&&(expected?o.orderRef===expected:o.remark===tag));
    if(candidates.length!==1)return brokerReceipt(row.operationId,'unknown',null,null,{orderRef:expected??null,evidence:{coverage:'current_trading_day_only'}});
    const current=candidates[0], matched=fills.filter(f=>String(f.order_id)===current.orderRef&&f.stock_code===row.intent.symbol).map(fill);
    const observed=matched.reduce((n,f)=>Decimal.add(n,f.quantity),'0');
    let state=current.state;
    if(['filled','partially_filled'].includes(state) && (observed==='0'||Decimal.compare(observed,current.filled_quantity)!==0))state='unknown';
    if(row.action==='cancel' && ['working','partially_filled'].includes(state))state='unknown';
    return brokerReceipt(row.operationId,state,true,state==='unknown'?null:state!=='rejected',
      {orderRef:current.orderRef,version:current.version,expectedVersion:current.version,fills:matched,evidence:{order:current,coverage:'current_trading_day_only'}});
  }
  async function dispatch(op,args,s,checked,signal,auth){
    const {binding,intent:i,operationId}=args;const a=binding.account;
    const expected={account_id:a.accountId,connection_revision:a.revision,expires_at:auth.expires_at};
    let payload;
    if(op==='cancel'){
      const target=cancelTarget(args,s);
      check(target,'QMT cancel requires an exact active native order','ORDER_VERSION_CHANGED');
      payload={...expected,order_id:target.orderRef,remark:target.remark,expected_remaining:target.remaining_quantity,
        original_intent:{symbol:i.symbol,side:i.side,shares:target.quantity}};
    }else payload={...expected,symbol:i.symbol,side:i.side,shares:i.quantity,price:i.limit_price,remark:mark(binding,operationId),execution_guard:{
      observed_at:s.quote.observed_at,expires_at:Math.min(Date.now()+5000,auth.expires_at),max_quote_age_ms:5000,max_quote_to_send_ms:1000,
      price_limit:i.price_limit,limit_order:true,minimum_share_increment:s.limits.quantity_step}};
    const response=await service.dispatchV2(a,op==='cancel'?'cancel':'order',payload,signal);
    const orderRef=nativeTicket(response.result?.order_id);check(orderRef,'Missing MiniQMT native order receipt','OUTCOME_UNKNOWN');
    const evidence=await recover({binding,intent:i,operationId,orderRef,action:op},signal);
    return {...evidence,submission_attempted:true,broker_accepted:true,evidence:{...evidence.evidence,native_request_result:response.result.status}};
  }
  return {identity,snapshot,check:validate,recover,submit:(...v)=>dispatch('submit',...v),cancel:(...v)=>dispatch('cancel',...v),
    async subscribeQuotes(args,signal){const api=service.market,ctx={bindingId:randomUUID(),signal};await api.bind({},ctx);
      try{const query={...args.query,instruments:args.query.instruments.map(i=>({sourceId:'qmt:'+args.binding.account.connectionId,...i}))};
        const stream=subscription(await api.subscribeQuotes(query,ctx),signal);const close=stream.close;return {...stream,close:async()=>{try{await close();}finally{api.unbind(ctx);}}};}catch(e){api.unbind(ctx);throw e;}}};
}
export function createQmtV2(host,getService) {
  // Factory probes must not load account configuration or start the native SDK.
  const service={native:(...args)=>getService().native(...args),dispatchV2:(...args)=>getService().dispatchV2(...args),get market(){return getService().market;}};
  return executionV2Capabilities('qmt',host,qmtExecutionV2(host,service));
}
