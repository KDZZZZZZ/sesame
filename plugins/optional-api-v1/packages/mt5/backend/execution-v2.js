import { randomUUID } from 'node:crypto';
import { check,digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { amount,brokerReceipt,executionV2Capabilities,identityEnvelope,nativeTicket,positiveAmount } from '@sesame/plugin-sdk/execution-v2';
import { acceptedRetcodes,rejectedRetcodes,executionQuote,pythonEnvelope } from './execution-evidence.js';
import { createExecutionAdapter } from './execution-adapter.js';
import { providerCall } from './sources.js';

const matrix={supportedOrderTypes:['limit'],supportedTif:['GTC'],modifyFields:['limit_price','stop_loss','take_profit'],
  attachedProtection:true,nativeOco:false,reduceOnly:false,shortSelling:true,quoteStream:'bounded_poll',accountStream:'bounded_poll',settlement:'broker_margin'};
const states={0:'working',1:'working',2:'cancelled',3:'partially_filled',4:'filled',5:'rejected',6:'expired',7:'unknown',8:'unknown',9:'unknown'};
const commandId=(binding,id)=>'tradev2_'+digest([binding.account,binding.environment,id]).slice(7,47);
const remark=(binding,id)=>'SAt'+digest([binding.account,id]).slice(7,30);
const side=type=>[0,2,4,6].includes(Number(type))?'buy':[1,3,5,7].includes(Number(type))?'sell':null;
const protection=v=>amount(v)==='0'?null:amount(v);
const feeCurrency=account=>typeof account.currency==='string' && account.currency.trim() ? account.currency.trim() : null;
function order(row){
  const orderRef=nativeTicket(row.ticket),s=side(row.type),q=amount(row.volume_initial),remaining=amount(row.volume_current);
  check(orderRef && s && q && remaining,'Incomplete MT5 order evidence','INVALID_PROVIDER_DATA');
  const form={orderRef,symbol:row.symbol,side:s,quantity:q,remaining_quantity:remaining,filled_quantity:Decimal.sub(q,remaining),state:states[row.state]??'unknown',
    limit_price:amount(row.price_open),stop_loss:protection(row.sl),take_profit:protection(row.tp),position_id:nativeTicket(row.position_id),remark:row.comment??'',time_type:row.type_time??0,expiration:row.time_expiration??0};
  return {...form,version:digest(form)};
}
function position(row) {
  const id=nativeTicket(row.ticket),q=amount(row.volume);check(id && positiveAmount(q) && [0,1].includes(Number(row.type)),'Incomplete MT5 position evidence','INVALID_PROVIDER_DATA');
  return {position_id:id,symbol:row.symbol,side:side(row.type),quantity:q,available_quantity:q,stop_loss:protection(row.sl),take_profit:protection(row.tp),identifier:nativeTicket(row.identifier)};
}
function fill(row) {
  const fill_id=nativeTicket(row.ticket),orderRef=nativeTicket(row.order),s=side(row.type),quantity=amount(row.volume),price=amount(row.price);
  if(!fill_id || !orderRef || !s || !positiveAmount(quantity) || !positiveAmount(price))return null;
  return {fill_id,orderRef,symbol:row.symbol,side:s,quantity,price,position_id:nativeTicket(row.position_id),fee:row.commission==null?null:String(row.commission),
    commission:row.commission==null?null:String(row.commission),broker_fee:row.fee==null?null:String(row.fee),swap:row.swap==null?null:String(row.swap),
    realized_pnl:row.profit==null?null:String(row.profit),entry:({0:'in',1:'out',2:'inout',3:'out_by'})[row.entry]??null,reason:row.reason??null,
    time:Number.isSafeInteger(row.time_msc)?row.time_msc:null};
}
const dbTime=ms=>new Date(ms).toISOString();

export function mt5ExecutionV2(host,mt5,providers) {
  const official=mt5.official,helper=createExecutionAdapter(host,mt5);
  const owner=()=>host.context.ownerSessionId??host.context.sessionId??'sesame-active-trading';
  function call(method,args,signal,id='tradev2_read_'+randomUUID()){
    return official.call({server:'python',tool:method,arguments:args,command_id:id},owner(),signal);
  }
  async function read(method,args,signal){const response=await call(method,args,signal);return pythonEnvelope(response,method,response.id);}
  let ipcInitialized = false;
  async function account(signal) {
    const config=await official.settings(), login=config?.account?.login,server=config?.account?.server;
    check(login && server,'Configure a specific existing MT5 account','PREREQUISITE_REQUIRED');
    let result;
    try {
      ({result}=await read('account_info',{},signal));
    } catch (error) {
      if (error?.details?.nativeCode !== -10004 || ipcInitialized) throw error;
      ipcInitialized = true;
      await read('initialize',{},signal);
      ({result}=await read('account_info',{},signal));
    }
    check(String(result.login)===String(login) && result.server===server,'MT5 current account or server differs','ACCOUNT_MISMATCH');
    return {account:{accountId:String(login),server,revision:String(config.version)},summary:result,applicationTrading:config.allow_trading===true};
  }
  async function identity(signal){
    const row=await account(signal),mode=row.summary.trade_mode;
    return identityEnvelope('mt5',row.account,mode===0?'demo':mode===2?'live':'unknown','margin_lots',matrix,{unit:'lot'});
  }
  async function snapshot(binding,symbol,signal,{position_id}={}) {
    const verified=await account(signal);check(digest(verified.account)===digest(binding.account),'MT5 account changed','CONNECTION_CHANGED');
    const [pos,ord,terminal,description,tick]=await Promise.all([read('positions_get',{},signal),read('orders_get',{},signal),read('terminal_info',{},signal),
      symbol?read('symbol_info',{symbol},signal):null,symbol?read('symbol_info_tick',{symbol},signal):null]);
    check(Array.isArray(pos.result)&&Array.isArray(ord.result)&&terminal.result.connected===true,'MT5 current account snapshot unavailable','SOURCE_UNAVAILABLE');
    const observed_at=Date.now(), spec=description?.result, summary=verified.summary;
    if(symbol)check(spec?.name===symbol,'MT5 symbol selection changed','INSTRUMENT_MISMATCH');
    const clock=tick?executionQuote(tick.result,tick.quote_clock,verified.account,{receivedAt:observed_at,requestMs:null}):null;
    const limits={unit:'lot',contract_size:amount(spec?.trade_contract_size),minimum_quantity:amount(spec?.volume_min),maximum_quantity:amount(spec?.volume_max),
      quantity_step:amount(spec?.volume_step),price_step:amount(spec?.trade_tick_size||spec?.point),currency:spec?.currency_profit??null,base_currency:spec?.currency_base??null};
    const permission=verified.applicationTrading && summary.trade_allowed===true && summary.trade_expert===true && terminal.result.trade_allowed===true && terminal.result.tradeapi_disabled===false;
    let fills=[],fill_coverage;
    if(position_id!==undefined){
      check(typeof symbol==='string' && symbol && nativeTicket(position_id)===position_id,'An exact MT5 position identifier and symbol are required','INVALID_ARGUMENT');
      const history=(await read('history_deals_get',{position:position_id},signal)).result;
      check(Array.isArray(history)&&history.length<=20000,'MT5 position deal history exceeds its bound or is unavailable','SOURCE_UNAVAILABLE');
      const trades=history.filter(row=>[0,1].includes(row.type));
      fills=trades.map(fill);
      check(fills.every(f=>f&&f.position_id===position_id&&f.symbol===symbol)&&new Set(fills.map(f=>f.fill_id)).size===fills.length,
        'MT5 deal history contains unrelated, duplicate or incomplete fills','INVALID_PROVIDER_DATA');
      fills=fills.map(f=>({...f,fee_currency:feeCurrency(summary)}));
      const after=await account(signal);check(digest(after.account)===digest(binding.account),'Account changed while reading position history','CONNECTION_CHANGED');
      fill_coverage={kind:'native_position_deals',position_id,complete:fills.length>0,raw_count:history.length,trade_count:fills.length};
    }
    return {account:verified.account,complete:true,observed_at,balances:[{currency:summary.currency,available:amount(summary.margin_free),total:amount(summary.equity),margin_free:amount(summary.margin_free)}],
      positions:pos.result.map(position),orders:ord.result.map(order),fills,...(fill_coverage?{fill_coverage}:{}),quote:clock?{bid:clock.bid,ask:clock.ask,observed_at:clock.sourceTimeMs}:null,limits,
      gaps:fill_coverage?[fill_coverage.complete?'fills_only_for_selected_position':'no_position_deals_confirmed']:['fill_history_requires_order_recovery'],
      trade_allowed:permission,market:{account:verified.account,symbol,positions:pos.result,spec,quote:clock,expiresAt:observed_at+5000}};
  }
  function requestFields(args) {
    const i=args.intent;
    return {...i,action:i.order_type,remark:remark(args.binding,args.operationId),backendCommandId:commandId(args.binding,args.operationId)};
  }
  function mutation(args,snapshot,op) {
    const i=args.intent, target=snapshot.orders.find(o=>o.orderRef===args.orderRef),pos=snapshot.positions.find(p=>p.position_id===i.position_id);
    if(op==='protect'){
      check(pos?.symbol===i.symbol && pos.side===i.side && Decimal.compare(pos.quantity,i.quantity)===0,'Protection must match the exact native side, ticket and current position volume','POSITION_CHANGED');
      return {action:'TRADE_ACTION_SLTP',symbol:i.symbol,position:i.position_id,sl:Number(i.stop_loss??pos.stop_loss??0),tp:Number(i.take_profit??pos.take_profit??0)};
    }
    check(target && target.symbol===i.symbol && target.side===i.side && target.version===args.expectedVersion && target.state!=='unknown'
      && Decimal.compare(target.remaining_quantity,i.quantity)===0,'MT5 order version or remaining quantity changed','ORDER_VERSION_CHANGED');
    if(op==='cancel')return {action:'TRADE_ACTION_REMOVE',order:target.orderRef};
    const p=args.patch;
    if(p.limit_price!==undefined)check(i.side==='buy'?Decimal.compare(p.limit_price,i.price_limit)<=0:Decimal.compare(p.limit_price,i.price_limit)>=0,
      'The modified native price crosses the authorized boundary','PRICE_LIMIT');
    return {action:'TRADE_ACTION_MODIFY',order:target.orderRef,symbol:i.symbol,price:Number(p.limit_price??target.limit_price),
      sl:Number(p.stop_loss??target.stop_loss??0),tp:Number(p.take_profit??target.take_profit??0),type_time:target.time_type,expiration:target.expiration};
  }
  async function preflight(args,snap,signal,op,{readOnly=false}={}) {
    const i=args.intent,mutating=['cancel','modify','protect'].includes(op), f=requestFields(args),m=snap.market, spec=snap.limits;
    const refPrice=i.side==='buy'?m.quote.ask:m.quote.bid;
    const price=args.patch?.limit_price ?? i.limit_price ?? refPrice;
    const notional=positiveAmount(spec.contract_size)?Decimal.mul(Decimal.mul(i.quantity,spec.contract_size),price):null;
    const currency=spec.currency, base={required_margin:null,notional,currency,observation:{account:snap.account,symbol:i.symbol,observed_at:snap.observed_at}};
    if(!notional || !currency)return {...base,check_basis:'venue_rules',ok:false,code:'NOTIONAL_UNAVAILABLE'};
    const request=mutating?mutation(args,snap,op):helper.nativeRequest(m,f);
    if(!mutating){
      request.price=Number(i.order_type==='limit'?i.limit_price:refPrice);
      if(i.order_type==='close'){
        const target=snap.positions.find(p=>p.position_id===i.position_id);
        check(target && target.symbol===i.symbol && target.side!==i.side && Decimal.compare(i.quantity,target.quantity)<=0,'Close exceeds the native position','POSITION_CHANGED');
      }
    }
    let validation;
    try{validation=(await read('order_check',{request,validation_guard:{expected_account:snap.account.accountId,expected_server:snap.account.server}},signal)).result;}
    catch(error){
      if(!readOnly || !mutating || !['UNSUPPORTED_CAPABILITY','METHOD_NOT_FOUND','NOT_FOUND'].includes(error.code))throw error;
    }
    if(readOnly && mutating && !Number.isInteger(validation?.retcode))return {...base,ok:null,check_basis:'unavailable',code:'NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE'};
    if(!mutating && i.order_type!=='close'){
      const margin=await read('order_calc_margin',{action:i.side==='buy'?'ORDER_TYPE_BUY':'ORDER_TYPE_SELL',symbol:i.symbol,volume:Number(i.quantity),price:request.price},signal);
      base.required_margin=amount(margin.result);base.margin_currency=snap.balances[0].currency;
    }
    return {...base,check_basis:'native',ok:validation?.retcode===0 && (readOnly || op==='check' || snap.trade_allowed),code:validation?.retcode===0?(snap.trade_allowed?null:'TRADING_NOT_ALLOWED'):'NATIVE_PRECHECK_REJECTED',native_check_retcode:validation?.retcode??null};
  }
  async function send(op,args,snap,checked,signal,auth) {
    const i=args.intent,m=snap.market,now=Date.now(),expires=Math.min(auth.expires_at,now+5000);
    const nativeId=commandId(args.binding,args.operationId);
    let payload;
    if(op==='submit'){
      const built=helper.orderRequest(m,requestFields(args));built.arguments.execution_guard.expires_at=Math.min(built.arguments.execution_guard.expires_at,expires);
      built.arguments.execution_guard.limit_order=true;
      built.arguments.execution_guard.max_quote_age_ms=30000;
      if (built.arguments.execution_guard.expected_positions) {
        built.arguments.execution_guard.expected_orders=snap.orders.filter(o=>o.symbol===i.symbol)
          .map(o=>({ticket:o.orderRef,quantity:o.remaining_quantity,side:o.side,price:o.limit_price}));
      }
      if(args.binding.environment==='demo')built.arguments.execution_guard.demo_only=true;
      payload=built.arguments;
    }else{
      const request=mutation(args,snap,op), current=op==='protect'?snap.positions.find(p=>p.position_id===i.position_id):snap.orders.find(o=>o.orderRef===args.orderRef);
      payload={request,amendment_guard:{account:snap.account.accountId,server:snap.account.server,environment:args.binding.environment,expires_at:expires,
        kind:op,symbol:i.symbol,side:i.side,ticket:op==='protect'?i.position_id:args.orderRef,quantity:i.quantity,
        stop_loss:current.stop_loss,take_profit:current.take_profit,...(op==='protect'?{}:{limit_price:current.limit_price,remark:current.remark}),
        ...(op==='modify'?{price_boundary:i.price_limit}:{})}};
    }
    const command=await call('order_send',payload,signal,nativeId), result=command?.result, raw=result?.result,code=raw?.retcode;
    if(result?.submission_attempted===false){
      const rejectCode=result.error??'NATIVE_REJECTED', rejectMessage=result.message??null;
      const checkRetcode=result.order_check?.retcode??code??null;
      return brokerReceipt(args.operationId,'rejected',false,false,{code:rejectCode,...(rejectMessage?{message:rejectMessage}:{}),
        evidence:{commandId:nativeId,code:rejectCode,...(rejectMessage?{message:rejectMessage}:{}),retcode:checkRetcode}});
    }
    if(!acceptedRetcodes.has(code)){
      const rejected=rejectedRetcodes.has(code), rejectCode=rejected && code!=null ? 'BROKER_REJECTED_'+code : null, rejectMessage=raw?.comment??null;
      return brokerReceipt(args.operationId,rejected?'rejected':'unknown',raw?true:null,rejected?false:null,{
        ...(rejectCode?{code:rejectCode}:{}),...(rejectMessage?{message:rejectMessage}:{}),
        evidence:{commandId:nativeId,retcode:code??null,...(rejectCode?{code:rejectCode}:{}),...(rejectMessage?{message:rejectMessage}:{})}});
    }
    const ref=nativeTicket(raw.order)??args.orderRef??null;
    const rec=await recover({binding:args.binding,operationId:args.operationId,action:op,intent:i,patch:args.patch,orderRef:ref,preparedAt:now},signal);
    return {...rec,submission_attempted:true,broker_accepted:true,evidence:{...rec.evidence,commandId:nativeId,retcode:code}};
  }
  async function recover(row,signal){
    const {binding,intent,operationId}=row, id=commandId(binding,operationId), mark=remark(binding,operationId);
    let native=null;try{native=await official.command(id,owner());}catch(e){if(![404,'not_found','NOT_FOUND'].includes(e.status??e.code))throw e;}
    const raw=native?.result?.result,ret=raw?.retcode;
    if(native?.result?.submission_attempted===false || rejectedRetcodes.has(ret)){
      const preSubmit=native?.result?.submission_attempted===false;
      const rejectCode=preSubmit ? (native.result.error??'NATIVE_REJECTED') : (ret!=null ? 'BROKER_REJECTED_'+ret : null);
      const rejectMessage=preSubmit ? (native.result.message??null) : (raw?.comment??null);
      return brokerReceipt(operationId,'rejected',preSubmit?false:true,false,{
        ...(rejectCode?{code:rejectCode}:{}),...(rejectMessage?{message:rejectMessage}:{}),
        evidence:{commandId:id,retcode:ret??native?.result?.order_check?.retcode??null,...(rejectCode?{code:rejectCode}:{}),...(rejectMessage?{message:rejectMessage}:{})}});
    }
    if(row.action==='protect'){
      const current=(await read('positions_get',{ticket:intent.position_id},signal)).result;
      const item=Array.isArray(current)&&current.length===1?position(current[0]):null;
      const confirmed=item?.position_id===intent.position_id && item.symbol===intent.symbol && item.side===intent.side && Decimal.compare(item.quantity,intent.quantity)===0 &&
        (!intent.stop_loss||positiveAmount(item.stop_loss)&&Decimal.compare(intent.stop_loss,item.stop_loss)===0) &&
        (!intent.take_profit||positiveAmount(item.take_profit)&&Decimal.compare(intent.take_profit,item.take_profit)===0);
      return brokerReceipt(operationId,confirmed?'protected':'unknown',native?true:null,acceptedRetcodes.has(ret)?true:null,
        {protection:{state:confirmed?'confirmed':'unknown',position_id:intent.position_id,quantity:confirmed?item.quantity:null,stop_loss:item?.stop_loss??null,take_profit:item?.take_profit??null},evidence:{commandId:id}});
    }
    const ref=nativeTicket(raw?.order)??row.orderRef??row.receipt?.orderRef??null;
    const range={date_from:dbTime((row.preparedAt??Date.now())-60000),date_to:dbTime(Date.now()+60000),group:intent.symbol};
    const match=o=>o.symbol===intent.symbol && side(o.type)===intent.side && (ref?nativeTicket(o.ticket)===ref:o.comment===mark);
    const active=(await read('orders_get',ref?{ticket:ref}:{symbol:intent.symbol},signal)).result;
    check(Array.isArray(active),'MT5 active orders are unavailable','SOURCE_UNAVAILABLE');
    const activeMatches=active.filter(match);
    // Active-order lookup must precede history_orders_get(ticket): the native MT5 SDK
    // rejects history_orders_get(ticket=...) with (-2, Invalid params) while the order is live.
    const history=(ref && activeMatches.length>0)?[]:(await read('history_orders_get',ref?{ticket:ref}:range,signal)).result;
    check(Array.isArray(history),'MT5 order history is incomplete','SOURCE_UNAVAILABLE');
    const candidates=[...activeMatches,...history.filter(match)];
    const ids=[...new Set(candidates.map(o=>nativeTicket(o.ticket)).filter(Boolean))];
    if(ids.length!==1)return brokerReceipt(operationId,'unknown',native?true:null,acceptedRetcodes.has(ret)?true:null,{orderRef:ref,evidence:{commandId:id,coverage:'bounded_order_history'}});
    const found=order(candidates[0]);
    let deals=[];
    if(Decimal.compare(found.filled_quantity,'0')>0 || ['filled','partially_filled'].includes(found.state)){
      try{
        deals=(await read('history_deals_get',{ticket:ids[0]},signal)).result;
      }catch(error){
        if(error?.details?.nativeCode!==-2)throw error;
        deals=(await read('history_deals_get',found.position_id?{position:found.position_id}:range,signal)).result;
      }
      check(Array.isArray(deals),'MT5 fill history unavailable','SOURCE_UNAVAILABLE');
      if(deals.length===0 && found.position_id){
        const byPosition=(await read('history_deals_get',{position:found.position_id},signal)).result;
        check(Array.isArray(byPosition),'MT5 fill history unavailable','SOURCE_UNAVAILABLE');
        deals=byPosition;
      }
    }
    let fills=deals.map(fill).filter(f=>f?.orderRef===ids[0]&&f.symbol===intent.symbol&&f.side===intent.side);
    if(fills.length){
      const verified=await account(signal);
      check(digest(verified.account)===digest(binding.account),'MT5 account changed while reading deal history','CONNECTION_CHANGED');
      fills=fills.map(f=>({...f,fee_currency:feeCurrency(verified.summary)}));
    }
    const sum=fills.reduce((n,f)=>Decimal.add(n,f.quantity),'0');
    let state=found.state;
    if((state==='filled'||state==='partially_filled') && (sum==='0'||Decimal.compare(sum,found.filled_quantity)!==0))state='unknown';
    if(row.action==='cancel' && ['working','partially_filled'].includes(state))state='unknown';
    if(row.action==='modify' && ['working','partially_filled'].includes(state))state=Object.entries(row.patch??{}).length
      && Object.entries(row.patch).every(([key,p])=>found[key]!=null&&Decimal.compare(found[key],p)===0)?'modified':'unknown';
    return brokerReceipt(operationId,state,true,state==='unknown'?null:state!=='rejected',{orderRef:found.orderRef,version:found.version,expectedVersion:found.version,fills,evidence:{commandId:id,order:found,coverage:'native_order_ticket'}});
  }
  return {identity,snapshot,check:preflight,recover,async subscribeQuotes(args,signal){
    const b=await providerCall({providers},'market','bind',{binding:{}},signal);
    try {
      const query={...args.query,instruments:args.query.instruments.map(i=>({sourceId:b.sourceIds[0],...i}))};
      const stream=await providerCall({providers},'market','subscribeQuotes',{binding:b,query},signal);
      return {...stream,close:async()=>{try{await stream.close();}finally{await providerCall({providers},'market','unbind',{binding:b});}}};
    }catch(e){await providerCall({providers},'market','unbind',{binding:b});throw e;}
  },
    ...Object.fromEntries(['submit','modify','cancel','protect'].map(op=>[op,(args,snap,checked,signal,auth)=>send(op,args,snap,checked,signal,auth)]))};
}
export function createV2Capabilities(host,mt5,providers) {
  return executionV2Capabilities('mt5',host,mt5ExecutionV2(host,mt5,providers));
}
