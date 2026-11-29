import { brokerReceipt, executionV2Capabilities, identityEnvelope } from '@sesame/plugin-sdk/execution-v2';
import { amount, check, Decimal, digest, nativeId, same } from './common.js';

// Spot's raw MARKET order has no worst-price guarantee. The /2 contract
// therefore offers exchange-enforced limit orders, including IOC and FOK.
const matrix = { supportedOrderTypes:['limit'], supportedTif:['GTC','IOC','FOK'], modifyFields:['quantity'],
  amendMode:'reduce_quantity_keep_priority_if_symbol_supports', attachedProtection:false,nativeOco:false,reduceOnly:false,
  shortSelling:false, quoteStream:'websocket',accountStream:false,settlement:'spot' };
const statuses={NEW:'working',PARTIALLY_FILLED:'partially_filled',FILLED:'filled',CANCELED:'cancelled',EXPIRED:'expired',EXPIRED_IN_MATCH:'expired',REJECTED:'rejected'};
const total=(a,b)=>Decimal.add(a,b);
const credentialPart=account=>({connectionId:account.connectionId,revision:account.revision});
const environment=b=>b.environment==='testnet'?'testnet':'production';
const marker=(b,id)=>'sat'+digest([b.account,id]).slice(7,35);
function order(row) {
  check(typeof row.symbol==='string' && ['BUY','SELL'].includes(row.side),'Invalid Binance native order','INVALID_PROVIDER_DATA');
  const orderRef=nativeId(row.orderId), quantity=amount(row.origQty), filled=amount(row.executedQty);
  check(Decimal.compare(quantity,filled)>=0,'Invalid Binance fill quantity','INVALID_PROVIDER_DATA');
  const value={orderRef,symbol:row.symbol,side:row.side.toLowerCase(),quantity:Decimal.normalize(quantity),filled_quantity:Decimal.normalize(filled),
    remaining_quantity:Decimal.sub(quantity,filled),state:statuses[row.status]??'unknown',limit_price:amount(row.price),client_id:row.clientOrderId};
  return {...value,version:digest([value,row.updateTime??row.time??null])};
}
function fill(row,symbol) {
  check((!row.symbol||row.symbol===symbol) && typeof row.isBuyer==='boolean' && Number.isSafeInteger(row.time),'Invalid Binance fill identity','INVALID_PROVIDER_DATA');
  return {fill_id:nativeId(row.id),orderRef:nativeId(row.orderId),symbol,side:row.isBuyer?'buy':'sell',
    quantity:amount(row.qty,true),price:amount(row.price,true),fee:amount(row.commission),fee_currency:row.commissionAsset,time:row.time};
}
export function binanceMechanics(getService,host) {
  const call=(binding,method,url,params,signal)=>getService().client.request(environment(binding),method,url,params,
    {signed:true,expectedIdentity:credentialPart(binding.account),signal});
  const execution=()=>getService().executionFor(host);
  async function identity(signal) {
    const native=await getService().account.read(signal);
    return identityEnvelope('binance',native.account,native.environment==='testnet'?'testnet':'live','spot_balances',matrix,{unit:'base_asset',contract_size:'1'});
  }
  async function snapshot(binding,symbol,signal) {
    const native=await execution().snapshot({symbol},signal);
    check(same(native.account,binding.account) && native.environment===environment(binding),'Binance account or environment changed','CONNECTION_CHANGED');
    const [all,trades]=symbol?await Promise.all([call(binding,'GET','/api/v3/openOrders',{},signal),call(binding,'GET','/api/v3/myTrades',{symbol,limit:1000},signal)]):[native.orders,[]];
    check(Array.isArray(all)&&Array.isArray(trades),'Invalid Binance order or fill history','INVALID_PROVIDER_DATA');
    const base=native.spec?.quantity?.unit, currency=native.spec?.currency?.value, filters=native.spec?.native?.filters??[];
    const lot=filters.find(f=>f.filterType==='LOT_SIZE'), tick=filters.find(f=>f.filterType==='PRICE_FILTER');
    const balances=native.balances.map(b=>({currency:b.asset,available:b.free,locked:b.locked,total:total(b.free,b.locked)}));
    const asset=balances.find(b=>b.currency===base),quote=native.quote;
    return {account:native.account,complete:true,observed_at:native.capturedAt,balances,
      positions:asset&&Decimal.compare(asset.total,'0')>0?[{symbol,side:'buy',quantity:asset.total,available_quantity:asset.available}]:[],
      orders:all.map(order),fills:trades.map(t=>fill(t,symbol)),quote:quote?{bid:quote.bid,ask:quote.ask,observed_at:quote.sourceTimeMs}:null,
      limits:{unit:'base_asset',contract_size:'1',minimum_quantity:lot?.minQty??null,quantity_step:lot?.stepSize??null,price_step:tick?.tickSize??null,base_currency:base??null,currency:currency??null},
      gaps:[symbol?(trades.length===1000?'fills_truncated_at_1000_per_symbol':'fills_only_for_selected_symbol'):'fill_history_requires_symbol'],native};
  }
  function preflight(args,snapshot,signal,action) {
    const {intent:i}=args,currency=snapshot.limits.currency;
    let notional;
    const result=(ok,code)=>({ok,check_basis:'venue_rules',...(code?{code}:{}),currency,notional:notional??null,required_margin:action==='cancel'?'0':i.side==='buy'?notional??null:'0',
      observation:{observed_at:snapshot.observed_at,symbol:i.symbol}});
    try {
      check(i.order_type==='limit','Spot /2 requires an exchange-enforced price','UNSUPPORTED_CAPABILITY');
      notional=Decimal.mul(i.quantity,amount(i.limit_price,true));
      const target=action==='modify'||action==='cancel'?snapshot.orders.find(x=>x.orderRef===args.orderRef):null;
      if(action==='modify'||action==='cancel'){
        check(target?.symbol===i.symbol && target.side===i.side && target.version===args.expectedVersion
          && ['working','partially_filled'].includes(target.state),'Binance working order changed','ORDER_VERSION_CHANGED');
        if(action==='modify'){
          const qty=args.patch?.quantity, step=snapshot.limits.quantity_step;
          check(target.client_id && snapshot.native.spec.native.amendAllowed && qty===i.quantity && Decimal.compare(qty,target.quantity)<0 && Decimal.compare(qty,target.filled_quantity)>0
            && Decimal.compare(i.limit_price,target.limit_price)===0 && step && Decimal.compare(Decimal.quantize(qty,step,'floor'),qty)===0,'Only a same-price reduction of unfilled quantity is supported','UNSUPPORTED_CAPABILITY');
        }else check(Decimal.compare(i.quantity,target.remaining_quantity)===0,'Binance remaining quantity changed','ORDER_VERSION_CHANGED');
      }else{
        execution().filters(snapshot.native,{...i,action:i.order_type,time_in_force:i.tif});
        const available=snapshot.balances.find(b=>b.currency===currency)?.available??'0';
        if(i.side==='buy')check(Decimal.compare(notional,available)<=0,'Insufficient quote balance','INSUFFICIENT_FUNDS');
      }
      return result(true);
    }catch(e){return result(false,e.code??'PREFLIGHT_FAILED');}
  }
  async function recover(row,signal) {
    const {binding,operationId,intent,action}=row,symbol=intent.symbol;
    const ref=row.orderRef??row.receipt?.orderRef;
    const query={symbol,...(ref?{orderId:nativeId(ref)}:{origClientOrderId:marker(binding,operationId)})};
    let native;
    try{native=await call(binding,'GET','/api/v3/order',query,signal);}catch(e){if(e.nativeCode!==-2013&&e.nativeCode!==-2011)throw e;return brokerReceipt(operationId,'unknown',null,null,{orderRef:ref??null});}
    const cur=order(native);
    check(cur.symbol===symbol&&cur.side===intent.side&&(ref?cur.orderRef===String(ref):cur.client_id===query.origClientOrderId),'Binance order identity changed','ACCOUNT_MISMATCH');
    const trades=await call(binding,'GET','/api/v3/myTrades',{symbol,orderId:cur.orderRef,limit:1000},signal);
    check(Array.isArray(trades),'Missing Binance fill history','INVALID_PROVIDER_DATA');
    const fills=trades.map(t=>fill(t,symbol));check(fills.every(f=>f.orderRef===cur.orderRef&&f.side===cur.side),'Binance trade belongs to another order','INVALID_PROVIDER_DATA');
    const sum=fills.reduce((n,f)=>total(n,f.quantity),'0');
    let state=cur.state;
    if(Decimal.compare(sum,cur.filled_quantity)!==0 || trades.length===1000)state='unknown';
    else if(action==='modify' && ['working','partially_filled'].includes(cur.state))state=Decimal.compare(cur.quantity,row.patch.quantity)===0?'modified':'unknown';
    else if(action==='cancel' && ['working','partially_filled'].includes(cur.state))state='unknown';
    return brokerReceipt(operationId,state,action==='submit'||state!=='unknown'?true:null,state==='unknown'?null:state!=='rejected',
      {orderRef:cur.orderRef,version:cur.version,expectedVersion:cur.version,fills,evidence:{order:cur,fill_coverage:trades.length<1000&&Decimal.compare(sum,cur.filled_quantity)===0}});
  }
  async function dispatch(action,args,_snapshot,_checked,signal,grant) {
    const {binding,operationId,intent:i}=args, fresh=await snapshot(binding,i.symbol,signal);
    const checked=preflight(args,fresh,signal,action);
    if(!checked.ok||Date.now()>=grant.expires_at)return brokerReceipt(operationId,'rejected',false,false,{code:checked.code??'TRADING_GRANT_DENIED'});
    let method,url='/api/v3/order',request;
    if(action==='submit'){
      method='POST';request={...execution().filters(fresh.native,{...i,action:i.order_type,time_in_force:i.tif}),newClientOrderId:marker(binding,operationId)};
    }else if(action==='modify'){
      const original=fresh.orders.find(o=>o.orderRef===args.orderRef);
      check(typeof original?.client_id==='string'&&original.client_id.length>0,'No exact original Binance client ID','ORDER_VERSION_CHANGED');
      method='PUT';url='/api/v3/order/amend/keepPriority';request={symbol:i.symbol,orderId:nativeId(args.orderRef),newClientOrderId:original.client_id,newQty:args.patch.quantity};
    }else{method='DELETE';request={symbol:i.symbol,orderId:nativeId(args.orderRef)};}
    let response;
    try{response=await call(binding,method,url,request,signal);}catch(e){
      if(e.code==='OPERATION_OUTCOME_UNKNOWN'||e.code==='INVALID_PROVIDER_DATA')return brokerReceipt(operationId,'unknown',null,null,{orderRef:args.orderRef??null});
      return brokerReceipt(operationId,'rejected',e.submissionAttempted===true,false,{code:e.code??'SOURCE_UNAVAILABLE'});
    }
    const native=response?.amendedOrder??response, orderRef=nativeId(native.orderId);
    check(native.symbol===i.symbol && (!args.orderRef||orderRef===args.orderRef) && (action!=='submit'||native.clientOrderId===request.newClientOrderId),'Binance submission response could not be attributed','OUTCOME_UNKNOWN');
    const evidence=await recover({...args,action,orderRef},signal);
    return {...evidence,submission_attempted:true,broker_accepted:true};
  }
  return {identity,snapshot,check:preflight,recover,submit:(...v)=>dispatch('submit',...v),modify:(...v)=>dispatch('modify',...v),cancel:(...v)=>dispatch('cancel',...v),
    async subscribeQuotes(args,signal){
      const {market,streams}=getService(), b=market.bind({configuration:{environment:environment(args.binding)}});
      try{const query={...args.query,instruments:args.query.instruments.map(i=>({sourceId:b.sourceId,...i}))};
        const s=await streams.quotes(b,query,signal);return {...s,close:async()=>{try{await s.close();}finally{market.unbind(b);}}};}
      catch(e){market.unbind(b);throw e;}
    }};
}
export const createBinanceV2=(host,service)=>executionV2Capabilities('binance',host,binanceMechanics(service,host));
