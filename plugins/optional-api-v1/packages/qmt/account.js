import { check, digest } from '@sesame/plugin-sdk/protocol';
import { accountRef, accountSummary, accountSnapshot, position, order, fill, metadata } from './mapping.js';

const warning = (code, message) => ({ code, message });
export const accountDescriptor = { id: 'account', contract: 'sesame.account', versions: ['1.0.0'], capabilities: ['accounts.list','account.snapshot','positions.query','orders.query','fills.query'], limits: { maxPageSize: 200, accountTypes: ['STOCK'], currencies: ['CNY'], accountScope: 'one explicitly configured account', eventHistory: 'current_trading_day_only' } };

export function createAccount(transport, state) {
  const { fixed, account, instrumentSymbol, read, paged, common } = transport;
  const { revised } = state;
  const seenOrders=new Map();
  const accounts = { ...common,
    listAccounts: async (input, context) => {
      const c = fixed(context); account(c, accountRef(c));
      return paged(c, 'accounts', {...input,bindingId:context.bindingId}, async () => { const r = await read(c, 'asset', {}, context.signal); return { rows: [accountSummary(c)], meta: metadata(r, [warning('CONFIGURED_ACCOUNT_ONLY', 'Only the explicitly configured account was queried; other logged-in accounts were not enumerated.')]) }; });
    },
    snapshot: async (input, context) => { const c = fixed(context); account(c, input.account); const r = await read(c, 'asset', {}, context.signal); return { data: accountSnapshot(c, r.result.asset, r.sample), meta: metadata(r, [warning('OBSERVATION_TIME', 'Asset asOf is the actual read time; the SDK does not provide a broker snapshot timestamp.')]) }; },
    queryPositions: async (input, context) => {
      const c = fixed(context); account(c, input.account); const symbols = input.instruments?.map(ref => instrumentSymbol(c, ref));
      return paged(c, 'positions', {...input,bindingId:context.bindingId}, async () => { const r = await read(c, 'positions', {}, context.signal); return { rows: r.result.items.filter(row => !symbols || symbols.includes(row.stock_code)).map(row => revised(position(c, row))).sort((a,b) => a.id.localeCompare(b.id)), meta: metadata(r) }; });
    },
  };
  function sessionRows(kind,map){return async(input,context)=>{
    check(context?.bindingId,'A bound standard QMT account is required','UNSUPPORTED_CAPABILITY');
    const c=fixed(context);account(c,input.account);
    const symbols=input.instruments?.map(ref=>instrumentSymbol(c,ref));
    const r=input.range;
    if(r)check(r.from?.basis==='utc'&&r.to?.basis==='utc'&&Number.isSafeInteger(r.from.unixMs)&&Number.isSafeInteger(r.to.unixMs)&&r.from.unixMs<r.to.unixMs,'Current-day account filtering requires UTC bounds','INVALID_ARGUMENT');
    return paged(c,kind,{...input,bindingId:context.bindingId},async()=>{
      const response=await read(c,kind,{},context.signal), sample=response.sample.to;
      check(Array.isArray(response.result.items),'Native trading-day list unavailable','SOURCE_DATA_INVALID');
      const rows=[];let skipped=0;
      for(const item of response.result.items){
        check(item.account_id===c.account_id,'QMT returned a different account','ACCOUNT_MISMATCH');
        if(symbols&&!symbols.includes(item.stock_code))continue;
        const row=map(c,item,sample);if(!row){skipped++;continue;}
        if(row.native?.updatedAtBasis==='observation_of_this_order_snapshot'){
          const {updatedAt,...facts}=row, hash=digest(facts), last=seenOrders.get(row.id);
          if(last?.hash===hash)row.updatedAt=last.updatedAt;
          else{if(seenOrders.size>=20000&&!last)seenOrders.delete(seenOrders.keys().next().value);seenOrders.set(row.id,{hash,updatedAt});}
        }
        const instant=(row.time??row.createdAt).unixMs;
        if(r&&(instant<r.from.unixMs||instant>=r.to.unixMs))continue;
        if(input.orderIds&&!input.orderIds.includes(row.nativeOrderId?.value)&&!input.orderIds.includes(row.orderId?.value))continue;
        if(kind==='orders'){
          const working=['pending','working','partially_filled','cancel_pending','unknown'].includes(row.status);
          if(input.scope==='working'&&!working||input.scope==='history'&&working)continue;
        }
        rows.push(revised(row));
      }
      rows.sort((a,b)=>(a.time??a.createdAt).unixMs-(b.time??b.createdAt).unixMs||a.id.localeCompare(b.id));
      const warnings=[warning('CURRENT_TRADING_DAY_ONLY','XtQuant exposes current-trading-day orders and trades. Earlier historical coverage is unavailable.')];
      if(skipped)warnings.push(warning('UNVERIFIED_NATIVE_ROWS',skipped+' native records had ambiguous identity or event time and remain available through qmt_read.'));
      const nativeCoverage={scope:'current_trading_day',complete_history:false,omitted_rows:skipped};
      const extra={nativeCoverage,...(r?{coverage:{requested:r,observedRange:rows.length?{from:rows[0].time??rows[0].createdAt,to:rows.at(-1).time??rows.at(-1).createdAt}:null,complete:false,gaps:[{range:r,reason:'not_loaded'}]}}:{})};
      return {rows,meta:metadata(response,warnings),extra};
    });
  };}
  accounts.queryOrders=sessionRows('orders',order);accounts.queryFills=sessionRows('fills',fill);
  return accounts;
}
