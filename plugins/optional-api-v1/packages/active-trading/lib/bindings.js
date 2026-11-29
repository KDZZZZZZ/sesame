import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { demand, digest, identifier, key, owner, time } from './common.js';
import { confirmPositions } from './reconcile.js';

export const backends = ['mt5', 'qmt', 'binance'];
const contract = 'sesame.execution-adapter/2';
export function bindings(host, repo, now) {
  async function operationId(backend, operation) {
    demand(backends.includes(backend), 'UNSUPPORTED_CAPABILITY', 'Unknown broker connection');
    const pluginId = 'sesame/' + backend;
    const manifest = await host.plugins.read(pluginId, {part:'manifest'});
    const service = manifest.services?.find(s => s.id === 'execution-v2' && s.contract === contract);
    const id = service?.operations?.[operation];
    demand(typeof id === 'string', 'UNSUPPORTED_CAPABILITY', 'Broker does not declare ' + contract + '/' + operation);
    return pluginId + '#' + id;
  }
  async function call(backend, operation, input, signal) {
    return invokeValue(host, await operationId(backend,operation), input, {signal});
  }
  async function subscribeQuotes(bindingId, query, signal) {
    const row = binding(bindingId);
    demand(host.capabilities.subscribe, 'UNSUPPORTED_CAPABILITY', 'Broker quote subscriptions are unavailable');
    const target = await operationId(row.backend, 'subscribeQuotes');
    return host.capabilities.subscribe(target, {binding:row.native,query}, {signal});
  }
  async function identity(backend, signal) {
    const native = await call(backend, 'identity', {}, signal);
    demand(native?.contract === contract && native.backend === backend && (native.account?.accountId || native.account?.connectionId) && native.account?.revision && native.revision && ['live','demo','testnet','paper'].includes(native.environment) && native.accountModel && native.capabilities, 'SOURCE_DATA_INVALID', 'Broker did not identify its exact account, environment and capabilities');
    return native;
  }
  function publicBinding(row) {
    return {binding_id:row.id,binding_revision:row.binding_revision,connection_id:row.backend,account_id:row.native.account.accountId ?? row.native.account.connectionId,environment:row.native.environment,account_model:row.identity.accountModel,capabilities:row.identity.capabilities,gaps:row.identity.gaps ?? []};
  }
  function binding(id) {
    const row = repo.get('bindings', identifier(id, 'binding_id'));
    demand(row.owner === owner(host), 'FORBIDDEN', 'Binding belongs to another conversation');
    return row;
  }
  async function bind(args, signal) {
    const auto_trading = await host.tradingGrants?.policy?.();
    if (args.action === 'list') {
      const choices = [], gaps = [];
      for (const backend of backends) {
        try { const row = await identity(backend,signal); choices.push({connection_id:backend,account_id:row.account.accountId ?? row.account.connectionId,environment:row.environment,account_model:row.accountModel,capabilities:row.capabilities}); }
        catch (error) { gaps.push({connection_id:backend,code:error.code || 'UNAVAILABLE'}); }
      }
      return {connections:choices,gaps,auto_trading};
    }
    demand(args.action === 'bind' && host.context.kind === 'main', 'FORBIDDEN', 'Bind from the owning main conversation');
    const op = identifier(args.operation_id,'operation_id'), backend = args.connection_id;
    const selected = await identity(backend,signal);
    const nativeId=selected.account.accountId ?? selected.account.connectionId;
    demand(nativeId === args.account_id && selected.environment === args.environment, 'BINDING_CHANGED', 'Selected broker account or environment does not match');
    const native = {backend,account:selected.account,environment:selected.environment,revision:selected.revision};
    const accountKey = key(backend, selected.environment, selected.account.server ?? selected.account.venue ?? '', nativeId);
    const id = 'binding-' + key(owner(host),accountKey);
    const fingerprint = digest({backend,account_id:args.account_id,environment:args.environment});
    const result = repo.transaction(() => {
      const commandKey = key(owner(host),op), previous = repo.get('bind_commands', commandKey, true);
      if (previous) { demand(previous.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Binding operation ID already has a different intent'); return previous.result; }
      const old = repo.get('bindings',id,true);
      const revision = old && digest(old.native) === digest(native) ? old.binding_revision : (old?.binding_revision ?? 0) + 1;
      const row = repo.put('bindings',{id,owner:owner(host),backend,accountKey,binding_revision:revision,native,identity:selected});
      const result = publicBinding(row);
      repo.put('bind_commands',{id:commandKey,fingerprint,result});
      return result;
    });
    return {...result,auto_trading};
  }
  async function verifyBinding(row, signal) {
    const live = await identity(row.backend,signal);
    demand(row.native.revision === live.revision && row.native.environment === live.environment && digest(row.native.account) === digest(live.account), 'BINDING_CHANGED', 'Account, environment or execution capabilities changed. Rebind and authorize again.');
  }
  async function snapshot(row, symbol, signal, position_id) {
    const input = {binding:row.native,...(symbol ? {symbol} : {}),...(position_id ? {position_id} : {})};
    const value = await call(row.backend,'snapshot',input,signal);
    demand(value?.account && digest(value.account) === digest(row.native.account), 'BINDING_CHANGED', 'Snapshot identity differs from the bound account');
    return value;
  }
  async function account(args, signal) {
    const row = binding(args.binding_id);
    await verifyBinding(row,signal);
    const symbols = [...new Set(args.symbols ?? [])];
    demand(symbols.length <= 20, 'INVALID_ARGUMENT', 'Read up to 20 symbols in one snapshot');
    const result = [],accountVersion=repo.get('account_versions',row.accountKey,true)?.seq ?? 0;
    for (const symbol of symbols.length ? symbols : [undefined]) result.push(await snapshot(row,symbol,signal));
    const first = result[0], gaps = [...new Set(result.flatMap(s => s.gaps ?? []))];
    repo.transaction(()=>{if((repo.get('account_versions',row.accountKey,true)?.seq ?? 0)===accountVersion)result.forEach((s,i)=>confirmPositions(repo,row,s,symbols[i],now()));});
    const settlement=repo.list('settlements').filter(s=>s.accountKey===row.accountKey && s.pending).map(({symbol,expected_net,last_fill_id})=>({symbol,expected_net,last_fill_id}));
    if(settlement.length)gaps.push('pending_position_confirmation');
    const maxAge = args.max_age_ms ?? 30000;
    if (result.some(s => !Number.isFinite(time(s.observed_at)) || now() - time(s.observed_at) > maxAge || time(s.observed_at) > now() + 1000)) gaps.push('snapshot_stale');
    const reservations = repo.list('reservations').filter(r => r.accountKey === row.accountKey && r.active);
    const protections = repo.list('protection').filter(r => r.accountKey === row.accountKey);
    const localOrders = repo.list('orders').filter(r => r.accountKey === row.accountKey && !['cancelled','rejected','filled'].includes(r.state)).map(r => ({order_ref:r.id,state:r.state,symbol:r.intent.symbol,remaining_qty:r.remaining_qty}));
    const quotes = result.map((s,i) => ({symbol:symbols[i] ?? null,quote:s.quote,limits:s.limits}));
    return {binding_id:row.id,auto_trading:await host.tradingGrants?.policy?.(),snapshot_ref:'snapshot-' + key(row.id,result),observed_at:first.observed_at,complete:result.every(s=>s.complete === true) && !gaps.length,gaps,balances:first.balances,positions:first.positions,orders:first.orders,fills:first.fills,quotes,unsettled_fills:settlement,reservations:reservations.map(({id,quantity,notional,currency})=>({id,quantity,notional,currency})),local_orders:localOrders,protection:protections.map(({id,mode,state,requested_qty,covered_qty})=>({id,mode,state,requested_qty,covered_qty}))};
  }
  return {bind,binding,call,verifyBinding,snapshot,account,subscribeQuotes};
}

