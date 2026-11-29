import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { demand, Decimal as D, amount, sum, time, max, min } from './common.js';

const fields = ['schema','currency','max_order_notional','max_open_notional','max_symbol_quantity','allowed_symbols','allow_short','account_id','environment'];
export async function hardRules(host, binding, signal) {
  const ctx = await invokeValue(host,'sesame/memory#memory_trading_context',{},{signal});
  demand(ctx?.risk_state === 'documented' && ctx.complete === true && !ctx.pending_risk_candidates && !ctx.unread_risk_rule_ids?.length && Array.isArray(ctx.risk_rules) && ctx.risk_rules.length, 'RISK_POLICY_UNAVAILABLE', 'Complete, confirmed hard limits in memory are required');
  const rules = [];
  for (const rule of ctx.risk_rules) {
    demand(rule.confirmed_by?.type === 'user_message', 'RISK_POLICY_UNAVAILABLE', 'A hard rule has no confirmed user provenance');
    let limits = rule.risk_limits;
    if (!limits) try { limits = JSON.parse(rule.content); } catch {}
    demand(limits?.schema === 'sesame.account-risk/1' && Object.keys(limits).every(k => fields.includes(k)), 'RISK_POLICY_UNRESOLVED', 'A confirmed risk rule requires an executable definition: ' + rule.id);
    if (limits.account_id && limits.account_id !== (binding.native.account.accountId ?? binding.native.account.connectionId) || limits.environment && limits.environment !== binding.native.environment) continue;
    demand(typeof limits.currency === 'string' && /^[A-Z0-9]{2,16}$/.test(limits.currency), 'RISK_POLICY_UNRESOLVED', 'Hard limits require a currency');
    for (const field of ['max_order_notional','max_open_notional']) if (limits[field] !== undefined) amount(limits[field],field);
    if (limits.max_symbol_quantity !== undefined) {
      if (typeof limits.max_symbol_quantity === 'string') amount(limits.max_symbol_quantity, 'max_symbol_quantity');
      else {
        demand(limits.max_symbol_quantity && typeof limits.max_symbol_quantity === 'object' && !Array.isArray(limits.max_symbol_quantity)
          && Object.keys(limits.max_symbol_quantity).length > 0, 'RISK_POLICY_UNRESOLVED', 'Invalid max_symbol_quantity map');
        for (const [sym, val] of Object.entries(limits.max_symbol_quantity)) {
          demand(typeof sym === 'string' && sym.trim().length > 0, 'RISK_POLICY_UNRESOLVED', 'Invalid symbol in max_symbol_quantity');
          amount(val, 'max_symbol_quantity.' + sym);
        }
      }
    }
    if (limits.allowed_symbols !== undefined) demand(Array.isArray(limits.allowed_symbols) && limits.allowed_symbols.every(s=>typeof s === 'string'), 'RISK_POLICY_UNRESOLVED', 'Invalid allowed symbol list');
    if (limits.allow_short !== undefined) demand(typeof limits.allow_short === 'boolean', 'RISK_POLICY_UNRESOLVED', 'Invalid short-sale limit');
    demand(['max_order_notional','max_open_notional','max_symbol_quantity','allowed_symbols','allow_short'].some(k => limits[k] !== undefined), 'RISK_POLICY_UNRESOLVED','Hard rule contains no executable constraints');
    rules.push({...limits,rule_id:rule.id,version:rule.version});
  }
  demand(rules.length,'RISK_POLICY_UNAVAILABLE','No confirmed hard rule applies to this account');
  return rules;
}
function priceField(value, limits, field) {
  demand(value && typeof value === 'object' && value.currency === limits.currency && limits.currency, 'INVALID_ARGUMENT', 'Specify the quote currency for ' + field);
  const n = amount(value.value,field,true), step = amount(limits.price_step,'price_step',true);
  demand(D.quantize(n,step,'floor') === n, 'INVALID_ARGUMENT', field + ' is outside the native tick grid');
  return n;
}
export function normalizeIntent(input, snap, caps) {
  demand(input?.order_type !== 'market','MARKET_ORDER_FORBIDDEN','Supply an explicit limit price for this order');
  const orderType=input?.order_type === 'close' ? 'limit' : input?.order_type;
  demand(input && typeof input.symbol === 'string' && input.symbol.length > 0 && input.symbol.length <= 100 && ['buy','sell'].includes(input.side) && ['limit','stop_limit'].includes(orderType) && caps.supportedOrderTypes?.includes(orderType), 'UNSUPPORTED_CAPABILITY', 'Symbol, side or order type is unsupported');
  const limits = snap.limits;
  demand(limits && input.quantity?.unit === limits.unit && limits.currency, 'UNIT_MISMATCH', 'Use the broker-native unit and currency from trade_account');
  const quantity = amount(input.quantity.value,'quantity',true), step = amount(limits.quantity_step,'quantity_step',true);
  demand(D.quantize(quantity,step,'floor') === quantity && D.compare(quantity,amount(limits.minimum_quantity,'minimum_quantity',true)) >= 0, 'INVALID_ARGUMENT', 'Quantity is outside native minimum or step');
  const intent = {symbol:input.symbol,side:input.side,order_type:orderType,quantity};
  for (const field of ['price_limit','limit_price','stop_price','stop_loss','take_profit']) if (input[field] !== undefined) intent[field] = priceField(input[field],limits,field);
  demand(intent.limit_price, 'INVALID_ARGUMENT', 'An explicit positive limit price is required');
  if (orderType==='stop_limit') demand(intent.stop_price,'INVALID_ARGUMENT','A stop-limit order requires an explicit trigger price');
  else demand(!intent.stop_price,'INVALID_ARGUMENT','A stop trigger belongs to a stop-limit order');
  intent.price_limit ??= intent.limit_price;
  demand(input.reduce_only === undefined || typeof input.reduce_only === 'boolean','INVALID_ARGUMENT','reduce_only must be boolean');
  if (input.reduce_only!==undefined || input.order_type==='close') intent.reduce_only=input.order_type==='close' || input.reduce_only;
  if (input.position_id !== undefined) { demand(typeof input.position_id === 'string' && input.position_id,'INVALID_ARGUMENT','Invalid position ticket'); intent.position_id = input.position_id; }
  if (input.tif !== undefined) { demand(caps.supportedTif?.includes(input.tif),'UNSUPPORTED_CAPABILITY','Unsupported time in force'); intent.tif = input.tif; }
  return intent;
}
export function ensureFresh(snap, now, needsQuote = true) {
  const age = now - time(snap.observed_at);
  demand(snap.complete === true && Number.isFinite(age) && age >= -1000 && age <= 30000, 'SNAPSHOT_INCOMPLETE', 'Complete current broker account coverage is required');
  if (needsQuote) {
    const age = now - time(snap.quote?.observed_at);
    demand(Number.isFinite(age) && age >= -1000 && age <= 30000 && snap.quote?.bid && snap.quote?.ask && D.compare(snap.quote.bid,'0')>0 && D.compare(snap.quote.ask,snap.quote.bid)>=0, 'QUOTE_STALE','Fresh two-sided executable broker quote required');
  }
}
export function observationRisk(check, intent, snap) {
  demand(check?.ok === true && check.observation, 'NATIVE_CHECK_FAILED', 'Broker did not confirm native preflight');
  const currency = check.currency ?? snap.limits?.currency;
  demand(currency && currency === snap.limits?.currency, 'RISK_DATA_MISSING', 'Missing verified notional currency');
  const contract = amount(snap.limits.contract_size,'contract_size',true);
  const mark = max(intent.price_limit,snap.quote.ask);
  const estimated = D.mul(D.mul(mark,intent.quantity),contract);
  const notional = check.notional == null ? estimated : max(amount(check.notional,'notional',true),estimated);
  const cost = check.required_margin == null ? notional : amount(check.required_margin,'required_margin');
  return {notional,cost,currency,contract_size:contract,mark};
}
function openExposure(snap, intent, risk, locals) {
  let gross = '0';
  if (snap.limits?.unit === 'base_asset') for (const balance of snap.balances) {
    if (balance.currency === risk.currency || balance.currency === snap.limits.base_currency || balance.total === '0') continue;
    demand(balance.market_value != null && balance.valuation_currency === risk.currency,'RISK_DATA_MISSING','Whole-account spot exposure needs a verified valuation for each other held asset');
    gross=D.add(gross,amount(balance.market_value,'asset valuation'));
  }
  for (const row of [...snap.positions,...snap.orders]) {
    const qty = row.remaining_quantity ?? row.quantity;
    if (qty === '0') continue;
    const marked = row.market_value ?? row.notional;
    if (marked != null && (row.currency ?? row.quote_currency ?? (row.symbol === intent.symbol ? risk.currency : null)) === risk.currency) gross = D.add(gross,D.abs(marked));
    else {
      demand(row.symbol === intent.symbol && qty != null,'RISK_DATA_MISSING','Unable to value an existing position or pending order in the risk currency');
      gross = D.add(gross,D.mul(D.mul(D.abs(qty),risk.contract_size),risk.mark));
    }
  }
  const brokerRefs = new Set(snap.orders.map(r=>r.orderRef).filter(Boolean));
  return D.add(gross,sum(locals.filter(r=>!brokerRefs.has(r.broker_order_ref)).map(r=>r.notional)));
}
export function reserveRisk({repo,binding,intent,snap,risk,rules,exclude,reduceOnly}) {
  const replaced = exclude ? repo.get('reservations',exclude,true) : null;
  const replacing = replaced?.broker_order_ref && snap.orders.some(o=>o.orderRef === replaced.broker_order_ref);
  if (replacing) snap={...snap,orders:snap.orders.filter(o=>o.orderRef !== replaced.broker_order_ref)};
  const locals = repo.list('reservations').filter(row=>row.accountKey === binding.accountKey && row.active && row.id !== exclude);
  const localSell = sum(locals.filter(r=>r.symbol === intent.symbol && r.side === 'sell').map(r=>r.quantity));
  const matching = snap.positions.filter(p=>p.symbol === intent.symbol && (!intent.position_id || p.position_id === intent.position_id));
  const signed = sum(matching.map(p=>p.side === 'sell' || p.side === 'short' ? D.sub('0',p.quantity) : p.quantity));
  if (reduceOnly) {
    let qty = intent.side === 'sell' ? signed : D.sub('0',signed);
    const spot=assetBalance(snap);
    if (spot) qty=intent.side==='sell' ? spot.free : '0';
    else if (binding.backend !== 'mt5' && intent.side === 'sell') {
      const settled=sum(matching.map(p=>{ demand(p.available_quantity!=null,'RISK_DATA_MISSING','Sellable settled quantity is required to reduce this position');return p.available_quantity;}));
      qty=min(qty,settled);
    }
    const reserved=locals.filter(r=>r.symbol===intent.symbol && r.side===intent.side && r.reduceOnly && (!intent.position_id || !r.position_id || r.position_id===intent.position_id));
    const nativeRefs=new Set(snap.orders.map(r=>r.orderRef));
    const exits=sum(reserved.filter(r=>!spot || !nativeRefs.has(r.broker_order_ref)).map(r=>r.quantity));
    demand(D.compare(intent.quantity,D.sub(qty,exits)) <= 0,'POSITION_MISMATCH','Close exceeds broker-confirmed, unreserved position');
    return;
  }
  const frozen = repo.list('orders').some(o=>o.accountKey === binding.accountKey && ['unknown','submitting'].includes(o.state)) ||
    repo.list('operations').some(o=>o.accountKey === binding.accountKey && ['unknown','submitting'].includes(o.state)) ||
    repo.list('protection').some(p=>p.accountKey === binding.accountKey && ['unknown','pending','uncovered','conflict'].includes(p.state));
  demand(!frozen,'ACCOUNT_FROZEN','Reconcile unresolved account writes or protection before adding risk');
  demand(!repo.list('settlements').some(p=>p.pending && p.accountKey===binding.accountKey),'POSITION_NOT_RECONCILED','Broker positions have not yet incorporated the locally booked fills');
  demand(Array.isArray(snap.positions) && Array.isArray(snap.orders) && Array.isArray(snap.balances),'RISK_DATA_MISSING','Broker account coverage is incomplete');
  const cash = snap.balances.find(b=>b.currency === risk.currency);
  const available = cash?.margin_free ?? cash?.available;
  if (intent.side === 'buy' || binding.backend === 'mt5') {
    demand(available != null,'RISK_DATA_MISSING','Available funds in the risk currency are unknown');
    const committed = sum(locals.filter(r=>r.currency === risk.currency).map(r=>r.cost));
    const shrinks=replacing && replaced.currency===risk.currency && D.compare(risk.cost,replaced.cost)<=0 && D.compare(intent.quantity,replaced.quantity)<=0 && D.compare(risk.notional,replaced.notional)<=0;
    demand(shrinks || D.compare(risk.cost,D.sub(available,committed)) <= 0,'INSUFFICIENT_FUNDS','Insufficient unreserved account funds');
  }
  if (intent.side === 'sell' && (binding.identity.capabilities.shortSelling !== true || rules.some(r=>r.allow_short === false))) {
    const sellable = matching.filter(p=>p.side !== 'sell' && p.side !== 'short');
    const quantity = sum(sellable.map(p=>{
      demand(p.available_quantity != null || binding.backend === 'mt5','RISK_DATA_MISSING','Broker-confirmed sellable quantity is required');
      return p.available_quantity ?? p.quantity;
    }));
    demand(D.compare(intent.quantity,D.sub(quantity,localSell)) <= 0,'INSUFFICIENT_POSITION','Sell exceeds settled, unreserved position');
  }
  for (const rule of rules) {
    demand(rule.currency === risk.currency,'RISK_DATA_MISSING','Hard-rule currency differs from verified valuation');
    demand(!rule.allowed_symbols || rule.allowed_symbols.includes('*') || rule.allowed_symbols.includes(intent.symbol), 'RISK_LIMIT','Symbol is outside confirmed policy');
    if (rule.max_order_notional !== undefined) demand(D.compare(risk.notional,rule.max_order_notional) <= 0,'RISK_LIMIT','Per-order amount exceeds confirmed policy');
    if (rule.max_open_notional !== undefined) demand(D.compare(D.add(openExposure(snap,intent,risk,locals),risk.notional),rule.max_open_notional) <= 0,'RISK_LIMIT','Aggregate account exposure exceeds confirmed policy');
    const symCap = typeof rule.max_symbol_quantity === 'string'
      ? rule.max_symbol_quantity
      : rule.max_symbol_quantity?.[intent.symbol];
    if (symCap !== undefined) {
      const gross = sum(matching.map(p=>D.abs(p.quantity)));
      const nativeOrders = snap.orders.filter(o=>o.symbol === intent.symbol);
      const nativeRefs = new Set(nativeOrders.map(o=>o.orderRef));
      const other = sum([...nativeOrders.map(o=>o.remaining_quantity ?? o.quantity), ...locals.filter(r=>r.symbol === intent.symbol && !nativeRefs.has(r.broker_order_ref)).map(r=>r.quantity)]);
      demand(D.compare(D.add(D.add(gross,other),intent.quantity),symCap) <= 0,'RISK_LIMIT','Symbol exposure exceeds confirmed quantity limit');
    }
  }
}

export function assetBalance(snap) {
  if (snap.limits?.unit !== 'base_asset') return null;
  const base=snap.limits.base_currency;
  demand(typeof base==='string' && base.length && Array.isArray(snap.balances),'RISK_DATA_MISSING','An exact base asset and broker balance are required');
  const rows=snap.balances.filter(b=>(b.currency ?? b.asset)===base);
  demand(rows.length<=1,'RISK_DATA_MISSING','The base asset balance is ambiguous');
  if (!rows.length) return {base,free:'0',total:'0'};
  const row=rows[0], free=amount(row.available ?? row.free,'free base balance');
  const total=row.total == null ? D.add(free,amount(row.locked,'locked base balance')) : amount(row.total,'base balance');
  demand(D.compare(free,total)<=0 && (row.locked==null || D.compare(D.add(free,amount(row.locked,'locked base balance')),total)===0),'RISK_DATA_MISSING','Broker base balances disagree');
  return {base,free,total};
}

