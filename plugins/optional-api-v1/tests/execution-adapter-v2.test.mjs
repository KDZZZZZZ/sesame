import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, response } from './binance-fixture.mjs';
import { createBinanceV2 } from '../packages/binance/src/execution-v2.js';
import { qmtExecutionV2 } from '../packages/qmt/execution-v2.js';
import { createV2Capabilities as createMt5V2 } from '../packages/mt5/backend/execution-v2.js';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { executionV2Surface } from '../../protocol/execution-adapter-v2.mjs';
import { normalizeIntent } from '../packages/active-trading/lib/sizing-risk.js';

function hostState() {
  const rows=new Map();
  return {read({key}){if(!rows.has(key))throw Object.assign(new Error('not found'),{code:'NOT_FOUND'});return rows.get(key);},
    commit(changes){for(const {key:{key},expectedVersion,value} of changes){assert.equal(rows.get(key)?.version??0,expectedVersion);rows.set(key,{value,version:expectedVersion+1});}}};
}
test('all three native packages negotiate execution-v2 entirely through the host service',()=>{
  for(const broker of ['mt5','qmt','binance']){
    const pkg=readPackageDirectory(new URL('../packages/'+broker+'/',import.meta.url)),declared=pkg.capabilities;
    const service=declared.services.find(s=>s.id==='execution-v2');
    assert.equal(service.contract,'sesame.execution-adapter/2');
    assert.equal(Object.keys(service.operations).length,9);
    for(const id of Object.values(service.operations))assert.deepEqual(declared.capabilities.find(c=>c.id===id).consumers,['host']);
    for (const [operation,id] of Object.entries(service.operations)) {
      const registered=declared.capabilities.find(c=>c.id===id),contract=executionV2Surface(broker,operation);
      assert.deepEqual(registered.inputSchema,contract.inputSchema);assert.deepEqual(registered.outputSchema,contract.outputSchema);
    }
  }
});
test('Binance signed testnet fixture exercises check, grant, full write-ahead replay, amend and cancel with original ticket',async t=>{
  const f=await fixture(t), host={...f.host,state:hostState()}, consumed=[];
  const tools=createBinanceV2(host,()=>f.service), invoke=(op,input)=>tools.find(c=>c.name==='binance_execution_v2_'+op).execute(input);
  const id=await invoke('identity',{}), binding={account:id.account,environment:id.environment,backend:id.backend,revision:id.revision};
  assert.equal(id.environment,'testnet');assert.equal(id.accountModel,'spot_balances');assert.equal(id.capabilities.shortSelling,false);
  const intent={order_type:'limit',side:'buy',symbol:'BTCUSDT',price_limit:'50000',limit_price:'50000',quantity:'0.001'};
  const args={binding,operationId:'native-open',intent,plan_id:'plan',authorization_id:'fixture',scope_digest:'subject'};
  const checked=await invoke('check',args);assert.equal(checked.ok,true);assert.equal(checked.notional,'50');
  assert.equal(checked.check_action,'submit');assert.equal(checked.check_basis,'venue_rules');
  const gap=await invoke('check',{...args,action:'protect'});
  assert.equal(gap.ok,null);assert.equal(gap.check_basis,'unavailable');assert.equal(gap.code,'NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE');
  assert.equal((await invoke('snapshot',{binding,symbol:'BTCUSDT'})).native,undefined);
  await assert.rejects(invoke('submit',args),{code:'TRADING_GRANT_DENIED'});
  await assert.rejects(invoke('submit',{...args,binding:{...binding,environment:'live'}}),{code:'CONNECTION_CHANGED'});
  assert.equal(f.calls.some(c=>c.method!=='GET'),false);
  host.tradingGrants={consume:async a=>{consumed.push(a);return {expires_at:Date.now()+60000};}};
  const placed=await invoke('submit',args);assert.equal(placed.state,'working');assert.deepEqual(placed.fills,[]);assert.equal(placed.submission_attempted,true);
  assert.equal(typeof placed.version,'string');assert.equal(placed.version,(await invoke('snapshot',{binding,symbol:'BTCUSDT'})).orders[0].version);
  assert.deepEqual(await invoke('submit',args),placed);
  await assert.rejects(invoke('submit',{...args,intent:{...intent,quantity:'0.002'}}),{code:'IDEMPOTENCY_CONFLICT'});
  const update={...args,operationId:'native-amend',intent:{...intent,quantity:'0.0005'},orderRef:placed.orderRef,expectedVersion:placed.expectedVersion,patch:{quantity:'0.0005'}};
  const amendedCheck=await invoke('check',{...update,action:'modify'});
  assert.equal(amendedCheck.ok,true);assert.equal(amendedCheck.check_action,'modify');assert.equal(amendedCheck.check_basis,'venue_rules');
  const cancelCheck=await invoke('check',{...args,orderRef:placed.orderRef,expectedVersion:placed.expectedVersion,action:'cancel'});
  assert.equal(cancelCheck.ok,true);assert.equal(cancelCheck.check_action,'cancel');assert.equal(cancelCheck.required_margin,'0');
  await assert.rejects(invoke('check',{...update,action:'modify',expectedVersion:'old'}),{code:'ORDER_VERSION_CHANGED'});
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,1);assert.equal(consumed.length,1);
  const modified=await invoke('modify',update);assert.equal(modified.state,'modified');assert.equal(modified.orderRef,placed.orderRef);
  await assert.rejects(invoke('modify',{...update,operationId:'stale-amend'}),{code:'ORDER_VERSION_CHANGED'});
  const cancelled=await invoke('cancel',{...args,operationId:'native-cancel',intent:update.intent,orderRef:placed.orderRef,expectedVersion:modified.expectedVersion});
  assert.equal(cancelled.state,'cancelled');assert.deepEqual(cancelled.fills,[]);
  const recovered=await invoke('recover',{binding,operationId:'native-open'});assert.equal(recovered.orderRef,placed.orderRef);assert.equal(recovered.state,'cancelled');
  assert.equal(f.calls.filter(c=>c.method==='POST').length,1);assert.ok(f.calls.every(c=>c.origin==='https://testnet.binance.vision'));
  assert.deepEqual(consumed.map(c=>c.action),['submit','modify','cancel']);
  const native=[...f.orders.values()][0];native.status='FILLED';native.executedQty=native.origQty;
  const unknown=await invoke('recover',{binding,operationId:'native-open'});assert.equal(unknown.state,'unknown');assert.deepEqual(unknown.fills,[]);
  f.overrides.push({match:c=>c.path==='/api/v3/myTrades',run:()=>response([{symbol:'BTCUSDT',orderId:native.orderId,id:23,qty:native.origQty,price:'50000',isBuyer:true,commission:'0.000001',commissionAsset:'BTC',time:f.clock.now()}])});
  const filled=await invoke('recover',{binding,operationId:'native-open'});assert.equal(filled.state,'filled');assert.equal(filled.fills[0].fee_currency,'BTC');
});
test('MiniQMT T+1 verifies exact cash-share units and only claims the native current-day history',async()=>{
  const c={account_id:'123',connection_id:'qmt-demo-fixture',version:1}, account={accountId:'123',connectionId:c.connection_id,revision:'1'};
  const service={async native(op){const connection={id:c.connection_id,revision:'1'};
    if(op==='asset')return {connection,asset:{account_id:'123',cash:'10000',total_asset:'15000'}};
    if(op==='positions')return {connection,items:[{account_id:'123',stock_code:'600000.SH',volume:'500',can_use_volume:'100'}]};
    if(op==='orders')return {connection,items:[{account_id:'123',stock_code:'600000.SH',order_id:'42',order_type:24,order_status:50,order_volume:100,traded_volume:0,price:10,order_remark:'original'}]};
    if(op==='describe')return {connection,items:[{symbol:'600000.SH',detail:{PriceTick:'0.01',MinLimitOrderVolume:'100',MaxLimitOrderVolume:'1000000'}}]};
    if(op==='quotes')return {connection,items:[{symbol:'600000.SH',tick:{time:String(Date.now()),askPrice:['10.01'],bidPrice:['10']}}]};
    return {connection,items:[]};}};
  const m=qmtExecutionV2({context:{}},service,()=>c),id=await m.identity();
  assert.equal(id.environment,'unknown');c.execution_environment='live';assert.equal((await m.identity()).environment,'live');
  const s=await m.snapshot({account},'600000.SH');assert.equal(s.positions[0].available_quantity,'100');assert.ok(s.gaps[0].includes('current_trading_day'));
  const intent={symbol:'600000.SH',side:'sell',quantity:'101',order_type:'limit',price_limit:'10',limit_price:'10'};
  assert.equal(m.check({intent},s).code,'T_PLUS_ONE_INSUFFICIENT_SELLABLE');
  assert.equal(m.check({intent:{...intent,quantity:'100.5'}},s).code,'INVALID_SHARE_QUANTITY');
  assert.equal(m.check({intent:{...intent,quantity:'100'}},s).notional,'1000');
  assert.deepEqual(id.capabilities.supportedOrderTypes,['limit']);
  const [active]=s.orders;
  const observed=await m.recover({binding:{account},operationId:'qmt-order',orderRef:'42',intent,action:'submit'});
  assert.equal(typeof active.version,'string');assert.ok(active.version.length>0);
  assert.equal(observed.version,active.version);assert.equal(observed.state,'working');
  const cancel={intent:{...intent,quantity:'100'},orderRef:'42',expectedVersion:observed.version};
  const preview=m.check(cancel,{...s,orders:[active]},undefined,'cancel');
  assert.equal(preview.ok,true);assert.equal(preview.check_basis,'venue_rules');
  assert.equal(m.check(cancel,{...s,orders:[{...active,remaining_quantity:'80'}]},undefined,'cancel').code,'ORDER_VERSION_CHANGED');
});
test('a supported stop-limit keeps distinct positive native trigger and execution prices',()=>{
  const snap={limits:{unit:'lot',currency:'USD',price_step:'0.1',quantity_step:'1',minimum_quantity:'1'}};
  const price=value=>({value,currency:'USD'}), caps={supportedOrderTypes:['stop_limit']};
  const input={symbol:'X',side:'buy',order_type:'stop_limit',quantity:{value:'1',unit:'lot'},stop_price:price('10'),limit_price:price('10.2')};
  const i=normalizeIntent(input,snap,caps);
  assert.equal(i.stop_price,'10');assert.equal(i.limit_price,'10.2');
  for (const bad of [undefined,price('0'),price('10.01')]) assert.throws(()=>normalizeIntent({...input,stop_price:bad},snap,caps),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>normalizeIntent(input,snap,{supportedOrderTypes:['limit']}),{code:'UNSUPPORTED_CAPABILITY'});
});
test('MT5 recovers only observed deal tickets and confirms SL/TP from the same position volume',async()=>{
  const sent=[], checks=[], working=[], history=[], deals=[],commands=new Map();
  let checkResult={retcode:0};
  const acct={login:'123',server:'FTMO-Demo',currency:'USD',trade_mode:0,trade_allowed:true,trade_expert:true,margin_free:5000,equity:10000};
  const pos={ticket:'9007199254740995',identifier:'9007199254740995',type:0,symbol:'EURUSD',volume:0.01,sl:0,tp:0};
  const now=Date.now(),clock={status:'verified',source:'mt5/python/symbol_info_tick',basis:'utc',accountId:acct.login,server:acct.server,
    ruleId:'fixture-utc',ruleRevision:'1',rawTimeMs:now,offsetMinutes:0,sourceTimeMs:now};
  const official={settings:()=>({version:4,account:{login:acct.login,server:acct.server},allow_trading:true}),command:id=>commands.get(id),
    async call({tool,arguments:a,command_id}){
      const table={account_info:acct,positions_get:[structuredClone(pos)],orders_get:working,terminal_info:{connected:true,trade_allowed:true,tradeapi_disabled:false},
        symbol_info:{name:'EURUSD',trade_contract_size:100000,volume_min:0.01,volume_max:50,volume_step:0.01,trade_tick_size:0.00001,currency_profit:'USD',currency_base:'EUR',filling_mode:1},
        symbol_info_tick:{time_msc:now,bid:1.08,ask:1.081},order_check:checkResult,order_calc_margin:10,history_orders_get:history,history_deals_get:deals};
      if(tool==='order_check')checks.push(structuredClone(a.request));
      if(tool==='order_send'){
        sent.push(a);
        if(a.amendment_guard){pos.sl=a.request.sl;pos.tp=a.request.tp;}
        const receipt={id:command_id,status:'returned',result:{result:{retcode:10009,order:a.amendment_guard?'0':'1001'},submission_attempted:true}};
        commands.set(command_id,receipt);return receipt;
      }
      assert.ok(Object.hasOwn(table,tool),tool);return {id:command_id,status:'returned',result:{result:table[tool],...(tool==='symbol_info_tick'?{quote_clock:clock}:{})}};
    }};
  const host={context:{kind:'main',sessionId:'fixture-main'},state:hostState(),tradingGrants:{consume:()=>({expires_at:Date.now()+10000})}};
  const capabilities=createMt5V2(host,{official},{}), invoke=(op,args)=>capabilities.find(c=>c.name==='mt5_execution_v2_'+op).execute(args);
  const id=await invoke('identity',{}),b={backend:'mt5',account:id.account,environment:id.environment,revision:id.revision};
  const common={binding:b,plan_id:'plan',authorization_id:'fixture',scope_digest:'subject'},intent={order_type:'limit',side:'buy',symbol:'EURUSD',quantity:'0.01',price_limit:'1.09',limit_price:'1.079'};
  assert.deepEqual(id.capabilities.supportedOrderTypes,['limit']);
  await assert.rejects(invoke('check',{...common,operationId:'market',intent:{...intent,order_type:'market'}}),{code:'MARKET_ORDER_FORBIDDEN'});
  const s=await invoke('snapshot',{binding:b,symbol:'EURUSD'});assert.equal(s.market,undefined);assert.equal(s.limits.contract_size,'100000');
  assert.equal((await invoke('check',{...common,operationId:'check',intent})).required_margin,'10');
  const exact={ticket:'555',symbol:'EURUSD',type:2,volume_initial:0.01,volume_current:0.01,state:1,price_open:1.079,sl:0,tp:0,comment:'fixture'};
  working.push(exact);
  const [target]=(await invoke('snapshot',{binding:b,symbol:'EURUSD'})).orders;
  const mutation={binding:b,operationId:'preview-target',intent,orderRef:'555',expectedVersion:target.version};
  const revised=await invoke('check',{...mutation,action:'modify',patch:{limit_price:'1.08'}});
  assert.equal(revised.ok,true);assert.equal(revised.check_basis,'native');assert.equal(revised.check_action,'modify');assert.equal(checks.at(-1).price,1.08);
  const cancelled=await invoke('check',{...mutation,action:'cancel'});assert.equal(cancelled.ok,true);assert.equal(cancelled.check_action,'cancel');
  const protectedPreview=await invoke('check',{binding:b,operationId:'preview-protect',action:'protect',intent:{...intent,position_id:pos.ticket,stop_loss:'1.07'}});
  assert.equal(protectedPreview.ok,true);assert.equal(protectedPreview.check_action,'protect');assert.equal(checks.at(-1).position,pos.ticket);
  assert.deepEqual(checks.slice(-3).map(c=>c.action),['TRADE_ACTION_MODIFY','TRADE_ACTION_REMOVE','TRADE_ACTION_SLTP']);
  const closing={...intent,reduce_only:true,side:'sell',position_id:pos.ticket,limit_price:'1.07',price_limit:'1.07'};
  assert.equal((await invoke('check',{...common,operationId:'exit-preview',intent:closing})).ok,true);
  assert.equal(checks.at(-1).action,'TRADE_ACTION_PENDING');assert.equal(checks.at(-1).type,'ORDER_TYPE_SELL_LIMIT');assert.equal(checks.at(-1).position,pos.ticket);
  checkResult={};
  const noNative=await invoke('check',{...mutation,action:'cancel'});
  assert.equal(noNative.ok,null);assert.equal(noNative.code,'NATIVE_AMENDMENT_PREFLIGHT_UNAVAILABLE');assert.equal(noNative.check_basis,'unavailable');
  checkResult={retcode:10016};
  const declined=await invoke('check',{...mutation,action:'cancel'});
  assert.equal(declined.ok,false);assert.equal(declined.check_basis,'native');assert.equal(declined.native_check_retcode,10016);
  checkResult={retcode:0};
  await assert.rejects(invoke('check',{...mutation,action:'cancel',expectedVersion:'superseded'}),{code:'ORDER_VERSION_CHANGED'});
  assert.equal(sent.length,0);working.pop();
  const placed=await invoke('submit',{...common,operationId:'enter',intent});assert.equal(placed.broker_accepted,true);assert.equal(placed.state,'unknown');assert.deepEqual(placed.fills,[]);
  assert.equal(sent[0].execution_guard.demo_only,true);
  history.push({ticket:'1001',symbol:'EURUSD',type:2,volume_initial:0.01,volume_current:0,state:4,price_open:1.079,sl:0,tp:0,comment:sent[0].request.comment});
  const recovery={binding:b,operationId:'enter'};
  assert.equal((await invoke('recover',recovery)).state,'unknown');
  deals.push({ticket:'5001',order:'1001',symbol:'EURUSD',type:0,volume:0.01,price:1.079,position_id:pos.identifier,time_msc:now,commission:-0.1});
  const [entryFill]=(await invoke('recover',recovery)).fills;
  assert.equal(entryFill.fill_id,'5001');assert.equal(entryFill.fee_currency,'USD');assert.equal(entryFill.fee,'-0.1');
  delete acct.currency;
  assert.equal((await invoke('recover',recovery)).fills[0].fee_currency,null);
  acct.currency='USD';
  deals.push({ticket:'5002',order:'1009',symbol:'EURUSD',type:1,entry:1,reason:4,volume:0.01,price:1.07,position_id:pos.identifier,time_msc:now+1,fee:-0.01,commission:-0.1,swap:-0.2,profit:-9});
  const exits=await invoke('snapshot',{binding:b,symbol:'EURUSD',position_id:pos.identifier});
  assert.equal(exits.fill_coverage.complete,true);assert.equal(exits.fills[1].entry,'out');assert.equal(exits.fills[1].swap,'-0.2');
  assert.equal(exits.fills[1].fee_currency,'USD');assert.equal(exits.fills[1].broker_fee,'-0.01');
  const protective={...common,operationId:'protect',intent:{...intent,position_id:pos.ticket,stop_loss:'1.07',take_profit:'1.09'}};
  const protectedReceipt=await invoke('protect',protective);assert.equal(protectedReceipt.state,'protected');assert.equal(protectedReceipt.protection.quantity,'0.01');
  pos.volume=0.02;const changed=await invoke('recover',{binding:b,operationId:'protect'});assert.equal(changed.state,'unknown');assert.equal(changed.protection.state,'unknown');
  await assert.rejects(invoke('protect',{...protective,operationId:'protect-stale'}),{code:'POSITION_CHANGED'});assert.equal(sent.length,2);
});

test('MT5 recover skips history_orders_get while working and skips history_deals_get when unfilled',async()=>{
  const acct={login:'123',server:'FTMO-Demo',currency:'USD',trade_mode:0,trade_allowed:true,trade_expert:true,margin_free:5000,equity:10000};
  const now=Date.now(),clock={status:'verified',source:'mt5/python/symbol_info_tick',basis:'utc',accountId:acct.login,server:acct.server,
    ruleId:'fixture-utc',ruleRevision:'1',rawTimeMs:now,offsetMinutes:0,sourceTimeMs:now};
  let working=[], historyOrders=[];
  const commands=new Map();
  const official={settings:()=>({version:4,account:{login:acct.login,server:acct.server},allow_trading:true}),command:id=>commands.get(id),
    async call({tool,arguments:a,command_id}){
      if(tool==='account_info')return {id:command_id,status:'returned',result:{result:acct}};
      if(tool==='terminal_info')return {id:command_id,status:'returned',result:{result:{connected:true,trade_allowed:true,tradeapi_disabled:false}}};
      if(tool==='positions_get')return {id:command_id,status:'returned',result:{result:[]}};
      if(tool==='symbol_info')return {id:command_id,status:'returned',result:{result:{name:'EURUSD',trade_contract_size:100000,volume_min:0.01,volume_max:50,volume_step:0.01,trade_tick_size:0.00001,currency_profit:'USD',currency_base:'EUR',filling_mode:1}}};
      if(tool==='symbol_info_tick')return {id:command_id,status:'returned',result:{result:{time_msc:now,bid:1.09,ask:1.091},quote_clock:clock}};
      if(tool==='order_check')return {id:command_id,status:'returned',result:{result:{retcode:0}}};
      if(tool==='order_calc_margin')return {id:command_id,status:'returned',result:{result:10}};
      if(tool==='order_send'){
        if(a.amendment_guard?.kind==='cancel'){
          const removed=working.pop();
          historyOrders.push({...removed,state:2});
          const rec={id:command_id,status:'returned',result:{result:{retcode:10009,order:removed.ticket},submission_attempted:true}};
          commands.set(command_id,rec);return rec;
        }
        working.push({ticket:'7001',symbol:'EURUSD',type:2,volume_initial:0.01,volume_current:0.01,state:1,price_open:1.08,sl:1.07,tp:1.09,comment:a.request.comment});
        const rec={id:command_id,status:'returned',result:{result:{retcode:10009,order:'7001'},submission_attempted:true}};
        commands.set(command_id,rec);return rec;
      }
      if(tool==='orders_get')return {id:command_id,status:'returned',result:{result:working}};
      if(tool==='history_orders_get'){
        if(a.ticket && working.some(o=>o.ticket===a.ticket))return {id:command_id,status:'failed',result:{result:null,last_error:[-2,'Terminal: Invalid params']}};
        return {id:command_id,status:'returned',result:{result:historyOrders}};
      }
      if(tool==='history_deals_get')return {id:command_id,status:'failed',result:{result:null,last_error:[-2,'Terminal: Invalid params']}};
      throw new Error('Unexpected tool '+tool);
    }};
  const host={context:{kind:'main',sessionId:'fixture-main'},state:hostState(),tradingGrants:{consume:()=>({expires_at:Date.now()+10000})}};
  const capabilities=createMt5V2(host,{official},{}), invoke=(op,args)=>capabilities.find(c=>c.name==='mt5_execution_v2_'+op).execute(args);
  const id=await invoke('identity',{}),b={backend:'mt5',account:id.account,environment:id.environment,revision:id.revision};
  const common={binding:b,plan_id:'plan',authorization_id:'fixture',scope_digest:'subject'};
  const intent={order_type:'limit',side:'buy',symbol:'EURUSD',quantity:'0.01',price_limit:'1.08',limit_price:'1.08',stop_loss:'1.07',take_profit:'1.09'};
  const placed=await invoke('submit',{...common,operationId:'live-op',intent});
  assert.equal(placed.state,'working');assert.equal(placed.orderRef,'7001');assert.deepEqual(placed.fills,[]);
  const liveRec=await invoke('recover',{binding:b,operationId:'live-op'});
  assert.equal(liveRec.state,'working');assert.equal(liveRec.orderRef,'7001');assert.deepEqual(liveRec.fills,[]);
  const cancelled=await invoke('cancel',{...common,operationId:'cancel-op',intent,orderRef:'7001',expectedVersion:placed.version});
  assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.orderRef,'7001');assert.deepEqual(cancelled.fills,[]);
  const cancelRec=await invoke('recover',{binding:b,operationId:'live-op'});
  assert.equal(cancelRec.state,'cancelled');assert.equal(cancelRec.orderRef,'7001');assert.deepEqual(cancelRec.fills,[]);
});
