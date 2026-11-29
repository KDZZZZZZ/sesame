import {readPackageDirectory} from '../../protocol/directory.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Value } from '@sesame/plugin-sdk/schema/value';
import { createService, outcome } from '../packages/portfolio-execution/service.js';
import { createAdapters } from '../packages/portfolio-execution/adapters.js';
import { createCapabilities } from '../packages/portfolio-execution/index.js';
import { records, closeRecords } from '../packages/portfolio-execution/records.js';
import { nativeAdapterFixture } from './portfolio-adapter-fixture.mjs';
import { adapterResult } from '../packages/portfolio-execution/adapter-contract.js';
import { executionReceipt as mt5Receipt } from '../packages/mt5/backend/execution-evidence.js';
import { executionReceipt as qmtReceipt } from '../packages/qmt/execution-evidence.js';
import { MT5Official } from '../packages/mt5/backend/official.js';
import { PYTHON_TOOLS } from '../packages/mt5/backend/python-tools.js';

const clone=x=>x===undefined?undefined:structuredClone(x);
const fixtures=[], nativeStores=[];
after(()=>{
  for(const store of nativeStores)store.close();
  for(const host of fixtures){closeRecords(host);const root=resolve(host.context.storageRoot);assert.ok(root.startsWith(resolve(tmpdir(),'portfolio-manual-')));rmSync(root,{recursive:true,force:true});}
});
function backendHost(execute,{state='mounted'}={}){
  return nativeAdapterFixture({context:{kind:'main',sessionId:'conv_backend'},plugins:{read:async()=>({state,version:'2.2.5',runtime_status:'ready'})},
    capabilities:{invoke:async(id,input)=>({type:'result',value:await execute(id.split('#')[1],input)})}});
}
function fixture() {
  let time=1800000000000,submissions=0,refreshes=0,cancels=0;
  const account={accountId:'fixture-account',server:'Fixture-Demo',revision:'1'};
  const host={context:{kind:'main',sessionId:'conv_fixture',storageRoot:mkdtempSync(join(tmpdir(),'portfolio-manual-'))},capabilities:{},plugins:{}};
  fixtures.push(host);
  const adapter={snapshot:async(backend,symbol)=>({account:clone(account),symbol,spec:{},positions:[],quote:{sourceTimeMs:time,receivedAt:time,requestMs:1,bid:'100',ask:'101'},capturedAt:time,captureMs:5}),identity:async()=>clone(account),orderRequest:()=>({}),submit:async()=>{submissions++;return mt5Receipt({status:'returned',result:{result:{retcode:10009,order:'1001'},execution_timing:{quote_to_send_ms:1,send_to_receipt_ms:2}}});},status:async()=>{refreshes++;return {command:{status:'unknown'},orders:[],deals:[]};},cancel:async()=>{cancels++;return mt5Receipt({status:'returned',result:{result:{retcode:10009}}});}};
  adapter.command=async()=>mt5Receipt({status:'returned',result:{result:{retcode:10009}}});
  const create=()=>{closeRecords(host);return createService(host,{now:()=>time,adapters:adapter});};
  const observation=()=>service.observe({backend:'mt5',symbol:'FIXTURE'},undefined);
  const intent=id=>({operation_id:id,observation_id:null,user_authorized:true,action:'market',side:'buy',quantity:'0.1',price_limit:'102'});
  const service=create();return {host,service,adapter,account,create,observation,intent,advance:ms=>time+=ms,get records(){return records(host);},get submissions(){return submissions;},get refreshes(){return refreshes;},get cancels(){return cancels;}};
}
async function prepared(f,id='once'){const o=await f.observation();return {...f.intent(id),observation_id:o.observation_id};}

test('one observed decision submits once, measures model latency, and survives duplicate calls/reload',async()=>{
  const f=fixture(),args=await prepared(f);f.advance(12000);
  const [a,b]=await Promise.all([f.service.execute(args),f.service.execute(args)]);
  assert.equal(a.status,'execution_reported');assert.deepEqual(a,b);assert.equal(f.submissions,1);assert.equal(a.timing.model_round_trip_ms,12000);assert.equal(a.timing.quote_to_send_ms,1);
  assert.equal(a.intent.priceLimit,args.price_limit);assert.equal(a.intent.positionId,null);
  assert.deepEqual(await f.create().execute(args),a);assert.equal(f.submissions,1);
  await assert.rejects(f.service.execute({...args,quantity:'0.2'}),{code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(f.service.execute({...args,operation_id:'replacement'}),{code:'OBSERVATION_CONSUMED'});
});
test('source expiry and M1 refusal happen before any order; fast API cannot relabel old decisions',async()=>{
  const f=fixture(),args=await prepared(f);
  await assert.rejects(f.service.execute({...args,timeframe:'1m'}),{code:'TIMEFRAME_UNSUPPORTED'});
  f.advance(60001);await assert.rejects(f.service.execute(args),{code:'SIGNAL_EXPIRED'});assert.equal(f.submissions,0);
});
test('a concurrent status refresh cannot overwrite a receipt that just completed',async()=>{
  const f=fixture(),args=await prepared(f),original=f.adapter.submit;
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),dispatched=new Promise(resolve=>{entered=resolve;});
  f.adapter.submit=async()=>{entered();await gate;return original();};
  const execute=f.service.execute(args);await dispatched;
  const status=f.service.status({operation_id:args.operation_id,refresh:true});
  release();assert.equal((await execute).status,'execution_reported');
  assert.equal((await status).status,'execution_reported');
  assert.equal((await f.create().execute(args)).status,'execution_reported');assert.equal(f.submissions,1);
});
test('stale/future source time and unsupported backend cannot create observations',async()=>{
  const f=fixture();const original=f.adapter.snapshot;
  f.adapter.snapshot=async(...args)=>{const value=await original(...args);value.quote.sourceTimeMs-=5001;return value;};
  await assert.rejects(f.observation(),{code:'STALE_QUOTE'});
  f.adapter.snapshot=async(...args)=>{const value=await original(...args);value.quote.sourceTimeMs++;return value;};
  await assert.rejects(f.observation(),{code:'STALE_QUOTE'});
  await assert.rejects(f.service.observe({backend:'ccxt',symbol:'BTC/USD'}),{code:'UNSUPPORTED_CAPABILITY'});
});
test('account changes, cancellation and lost permissions before dispatch cannot send',async()=>{
  const f=fixture(),args=await prepared(f);f.account.revision='2';
  const result=await f.service.execute(args);assert.equal(result.status,'rejected');assert.equal(result.error.code,'CONNECTION_CHANGED');assert.equal(f.submissions,0);
  const g=fixture(),other=await prepared(g),controller=new AbortController();controller.abort();
  assert.equal((await g.service.execute(other,controller.signal)).status,'rejected');assert.equal(g.submissions,0);
});
test('typed MT5 permission rejection before native dispatch stays rejected without locking the account',async()=>{
  const f=fixture(),args=await prepared(f),official=new MT5Official(f.host,null);nativeStores.push(official.storage);
  official.config={version:1,allow_trading:true,allow_host_operations:true,account:{login:f.account.accountId,server:f.account.server},servers:{},startup_ini:''};
  let sends=0,deny=true;
  official.tools=async()=>PYTHON_TOOLS;
  official.python={available:()=>true,call:async()=>{sends++;return {result:{retcode:10009,order:'700',deal:'701'}};}};
  f.adapter.submit=async(_observation,intent,signal)=>{
    if(deny){official.config.version=2;official.config.allow_trading=false;}
    return mt5Receipt(await official.call({command_id:intent.backendCommandId,server:'python',tool:'order_send',arguments:{request:{action:'TRADE_ACTION_DEAL',symbol:'FIXTURE',volume:0.1,type:'ORDER_TYPE_BUY'}}},f.host.context.sessionId,signal));
  };
  const rejected=await f.service.execute(args);assert.equal(rejected.status,'rejected');assert.equal(rejected.error.code,'mt5_permission_denied');
  assert.equal(sends,0);assert.equal(official.storage.list('mt5_command').length,0);
  deny=false;official.config.version=3;official.config.allow_trading=true;f.account.revision='3';
  const next=await prepared(f,'permission-restored');assert.equal((await f.service.execute(next)).status,'execution_reported');assert.equal(sends,1);
  official.python.call=async()=>{sends++;throw new DOMException('native reply interrupted','AbortError');};
  const interrupted=await prepared(f,'unknown-native');assert.equal((await f.service.execute(interrupted)).status,'outcome_unknown');assert.equal(sends,2);
  await assert.rejects(f.service.execute(await prepared(f,'cannot-replay-abort')),{code:'UNRESOLVED_ORDER'});
});
test('unknown sends persist and block new IDs on same account even after config revision change',async()=>{
  const f=fixture(),args=await prepared(f);f.adapter.submit=async()=>{throw new Error('response lost after native submission');};
  assert.equal((await f.service.execute(args)).status,'outcome_unknown');
  assert.equal((await f.create().execute(args)).status,'outcome_unknown');
  f.account.revision='2';const next=await prepared(f,'new-id');
  await assert.rejects(f.service.execute(next),{code:'UNRESOLVED_ORDER'});
  assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'outcome_unknown');assert.equal(f.refreshes,1);
  f.adapter.status=async()=>({command:{status:'unknown'},orders:[{order:'1001'}],deals:[]});
  const recovered=await f.service.status({operation_id:args.operation_id,refresh:true});assert.equal(recovered.status,'order_observed');assert.equal(recovered.account.revision,'1');assert.equal(recovered.checkedAccount.revision,'2');
});
test('native guard rejection is distinguished from timeout and return/retcode from a fill',()=>{
  assert.equal(outcome('mt5',mt5Receipt({status:'failed',result:{submission_attempted:false}})),'rejected');
  assert.equal(outcome('mt5',mt5Receipt({status:'returned',result:{result:{retcode:10012}}})),'outcome_unknown');
  assert.equal(outcome('mt5',mt5Receipt({status:'returned',result:{result:{retcode:10019}}})),'rejected');
  assert.equal(outcome('mt5',mt5Receipt({status:'returned',result:{result:{retcode:10008}}})),'submitted');
  assert.equal(outcome('mt5',mt5Receipt({status:'returned',result:{result:{retcode:10010}}})),'partially_filled');
  assert.equal(outcome('qmt',qmtReceipt({status:'submitted'})),'submitted');
});
test('zero native IDs and non-trade history cannot resolve an unknown order or unlock replacement IDs',async()=>{
  const f=fixture(),args=await prepared(f),submit=f.adapter.submit;
  f.adapter.submit=async()=>{throw new Error('native timeout');};
  const original=await f.service.execute(args);assert.equal(original.status,'outcome_unknown');
  const next=await prepared(f,'replacement');
  await assert.rejects(f.service.execute(next),{code:'UNRESOLVED_ORDER'});
  let deals=[
    {ticket:'700',order:'0',symbol:'',comment:'Balance correction',type:2},
    {ticket:'701',order:'800',symbol:'FIXTURE',comment:original.remark,type:2},
    {ticket:'702',order:'801',symbol:'OTHER',comment:original.remark,type:0},
    {ticket:'0',order:'802',symbol:'FIXTURE',comment:original.remark,type:0},
    {ticket:'703',order:'0',symbol:'FIXTURE',comment:original.remark,type:0},
  ];
  const host=backendHost(async(name,a)=>{
    if(name==='mt5_settings')return {settings:{version:f.account.revision,account:{login:f.account.accountId,server:f.account.server}}};
    if(name==='mt5_command')return {status:'returned',result:{result:{retcode:10012,order:'0',deal:'0'}}};
    const values={account_info:{login:f.account.accountId,server:f.account.server},orders_get:[],positions_get:[],history_deals_get:deals};
    return {status:'returned',result:{result:values[a.tool]}};
  });
  f.adapter.status=createAdapters(host).status;
  const unresolved=await f.service.status({operation_id:args.operation_id,refresh:true});
  assert.equal(unresolved.status,'outcome_unknown');assert.deepEqual(unresolved.evidence.deals,[]);
  await assert.rejects(f.service.execute(next),{code:'UNRESOLVED_ORDER'});assert.equal(f.submissions,0);
  deals=[{ticket:'704',order:'803',symbol:'FIXTURE',comment:original.remark,type:0}];
  assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'execution_observed');
  f.adapter.submit=submit;assert.equal((await f.service.execute(next)).status,'execution_reported');assert.equal(f.submissions,1);
});
test('cancel is separately idempotent and reading its evidence never repeats cancellation',async()=>{
  const f=fixture(),args=await prepared(f);args.action='limit';await f.service.execute(args);
  const cancel={operation_id:'cancel-once',original_operation_id:args.operation_id,user_authorized:true};
  const result=await f.service.cancel(cancel);assert.equal(result.status,'cancel_requested');
  assert.deepEqual(await f.create().cancel(cancel),result);assert.equal(f.cancels,1);
  assert.equal((await f.service.status({operation_id:'cancel-once',refresh:true})).status,'cancel_requested');assert.equal(f.cancels,1);
});

test('MT5 timeout recovery can cancel one exact active pending order and rechecks it before sending',async()=>{
  const f=fixture(),args={...await prepared(f),action:'limit',limit_price:'99'};
  f.adapter.submit=async()=>{throw new Error('native timeout');};const original=await f.service.execute(args);
  const pending={ticket:'700',symbol:original.symbol,comment:original.remark,type:2,state:1,volume_current:'0.1'};
  let rows=[pending],cancels=0,revision=f.account.revision,configuredServer=f.account.server;
  const host=backendHost(async(name,a)=>{
    if(name==='mt5_settings')return {settings:{version:revision,account:{login:f.account.accountId,server:configuredServer}}};
    if(name==='mt5_command')return {status:'returned',result:{result:{retcode:10012,order:'0',deal:'0'}}};
    if(name==='mt5_trade'){cancels++;assert.equal(a.arguments.request.order,'700');assert.equal(a.arguments.request.action,'TRADE_ACTION_REMOVE');assert.deepEqual(a.arguments.cancellation_guard,{expected_account:f.account.accountId,expected_server:f.account.server,symbol:original.symbol,remark:original.remark,order:'700',side:'buy'});return {status:'returned',result:{result:{retcode:10009}}};}
    const values={account_info:{login:f.account.accountId,server:f.account.server},orders_get:rows,positions_get:[],history_deals_get:[]};
    return {status:'returned',result:{result:values[a.tool]}};
  });
  const native=createAdapters(host);f.adapter.status=native.status;f.adapter.cancel=native.cancel;
  rows=[pending,{...pending,ticket:'701'}];assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'outcome_unknown');
  rows=[pending];assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'order_observed');
  const cancel={operation_id:'recovered-cancel',original_operation_id:args.operation_id,user_authorized:true};
  for(const [i,bad] of [[{...pending,state:4}],[{...pending,type:3}],[{...pending,ticket:'0'}],[{...pending,symbol:'OTHER'}],[{...pending,comment:'foreign'}],[pending,{...pending,ticket:'701'}]].entries()){
    rows=bad;assert.equal((await f.service.cancel({...cancel,operation_id:`invalid-cancel-${i}`})).status,'rejected');assert.equal(cancels,0);
  }
  rows=[pending];configuredServer='Other-Server';assert.equal((await f.service.cancel({...cancel,operation_id:'changed-connection'})).status,'rejected');assert.equal(cancels,0);
  configuredServer=f.account.server;revision='2';assert.equal((await f.service.cancel(cancel)).status,'cancel_requested');
  assert.equal((await f.service.cancel(cancel)).status,'cancel_requested');assert.equal(cancels,1);
});
test('QMT recovery binds each read to the account and connection, then cancels only one fresh exact order',async()=>{
  const f=fixture();delete f.account.server;f.account.connectionId='fixture-route';
  const observed=await f.service.observe({backend:'qmt',symbol:'600000.SH'});
  const args={...f.intent('qmt-unknown'),observation_id:observed.observation_id,action:'limit',quantity:'100',limit_price:'99'};
  f.adapter.submit=async()=>{throw new Error('native timeout');};const original=await f.service.execute(args);
  const command={status:'outcome_unknown',remark:'SOwnQmtOrder',intent:{symbol:original.symbol,side:'buy',shares:'100',price:'99'}};
  const pending={account_id:f.account.accountId,stock_code:original.symbol,order_remark:command.remark,order_id:'700',order_type:'23',order_status:'50',order_volume:'100',traded_volume:'0'};
  let rows=[pending],connection={id:f.account.connectionId,revision:f.account.revision},cancels=0;
  const host=backendHost(async(name,a)=>{
    if(name==='qmt_environment')return {configuration:{account_id:f.account.accountId,connection_id:f.account.connectionId,version:f.account.revision}};
    if(name==='qmt_command')return command;
    if(name==='qmt_cancel'){cancels++;assert.equal(a.order_id,'700');assert.equal(a.original_operation_id,args.operation_id);assert.equal(a.connection_revision,'2');return {status:'cancel_requested'};}
    return {connection,items:a.action==='orders'?rows:[],nextCursor:null};
  });
  const native=createAdapters(host);f.adapter.status=native.status;f.adapter.cancel=native.cancel;
  connection={id:'other-route',revision:'2'};
  await assert.rejects(f.service.status({operation_id:args.operation_id,refresh:true}),{code:'CONNECTION_CHANGED'});
  assert.equal((await f.service.status({operation_id:args.operation_id})).status,'outcome_unknown');
  f.account.revision='2';connection={id:f.account.connectionId,revision:f.account.revision};rows=[{...pending,account_id:'other'},{...pending,stock_code:'000001.SZ'}];
  assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'outcome_unknown');
  rows=[pending,{...pending,order_id:'701'}];assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'outcome_unknown');
  rows=[pending];assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'order_observed');
  const cancel={operation_id:'qmt-cancel',original_operation_id:args.operation_id,user_authorized:true};
  rows=[{...pending,order_status:'56'}];assert.equal((await f.service.cancel({...cancel,operation_id:'already-filled'})).status,'rejected');assert.equal(cancels,0);
  rows=[pending];assert.equal((await f.service.cancel(cancel)).status,'cancel_requested');assert.equal((await f.service.cancel(cancel)).status,'cancel_requested');assert.equal(cancels,1);
});
test('MT5 old-revision recovery brackets native account and current configuration before unlocking new orders',async()=>{
  const f=fixture(),args=await prepared(f),submit=f.adapter.submit;
  f.adapter.submit=async()=>{throw new Error('native timeout');};const original=await f.service.execute(args);
  f.account.revision='2';let nativeAccount={login:f.account.accountId,server:f.account.server},change='terminal';
  const deal={ticket:'704',order:'803',symbol:original.symbol,comment:original.remark,type:0};
  const host=backendHost(async(name,a)=>{
    if(name==='mt5_settings')return {settings:{version:f.account.revision,account:{login:f.account.accountId,server:f.account.server}}};
    if(name==='mt5_command')return {status:'returned',result:{result:{retcode:10012,order:'0',deal:'0'}}};
    if(a.tool==='history_deals_get'){
      if(change==='terminal')nativeAccount={...nativeAccount,login:'other-account'};
      if(change==='configuration')f.account.revision=String(Number(f.account.revision)+1);
    }
    const values={account_info:{...nativeAccount},orders_get:[],positions_get:[],history_deals_get:[deal]};
    return {status:'returned',result:{result:values[a.tool]}};
  });
  f.adapter.status=createAdapters(host).status;
  await assert.rejects(f.service.status({operation_id:args.operation_id,refresh:true}),{code:'ACCOUNT_MISMATCH'});
  nativeAccount={login:f.account.accountId,server:f.account.server};change='configuration';
  await assert.rejects(f.service.status({operation_id:args.operation_id,refresh:true}),{code:'CONNECTION_CHANGED'});
  assert.equal((await f.service.status({operation_id:args.operation_id})).status,'outcome_unknown');
  await assert.rejects(f.service.execute(await prepared(f,'still-blocked')),{code:'UNRESOLVED_ORDER'});
  change=null;const recovered=await f.service.status({operation_id:args.operation_id,refresh:true});
  assert.equal(recovered.status,'execution_observed');assert.equal(recovered.account.revision,'1');assert.equal(recovered.checkedAccount.revision,'3');
  f.adapter.submit=submit;assert.equal((await f.service.execute(await prepared(f,'new-verified-intent'))).status,'execution_reported');assert.equal(f.submissions,1);
});
test('QMT recovery rejects a configuration change after individually matching reads',async()=>{
  const f=fixture();delete f.account.server;f.account.connectionId='fixture-route';
  const observed=await f.service.observe({backend:'qmt',symbol:'600000.SH'}),args={...f.intent('qmt-revision'),observation_id:observed.observation_id,action:'limit',quantity:'100',limit_price:'99'};
  f.adapter.submit=async()=>{throw new Error('native timeout');};const original=await f.service.execute(args);
  f.account.revision='2';let change=true;
  const command={status:'outcome_unknown',remark:'SOriginal'},connection={id:f.account.connectionId,revision:'2'};
  const order={account_id:f.account.accountId,stock_code:original.symbol,order_remark:command.remark,order_id:'700',order_type:'23',order_status:'50',order_volume:'100',traded_volume:'0'};
  const host=backendHost(async(name,a)=>{
    if(name==='qmt_environment')return {configuration:{account_id:f.account.accountId,connection_id:f.account.connectionId,version:f.account.revision}};
    if(name==='qmt_command')return command;
    if(a.action==='fills'&&change)f.account.revision='3';
    return {connection,items:a.action==='orders'?[order]:[],nextCursor:null};
  });
  f.adapter.status=createAdapters(host).status;
  await assert.rejects(f.service.status({operation_id:args.operation_id,refresh:true}),{code:'CONNECTION_CHANGED'});
  assert.equal((await f.service.status({operation_id:args.operation_id})).status,'outcome_unknown');
  await assert.rejects(f.service.execute({...f.intent('blocked'),observation_id:(await f.service.observe({backend:'qmt',symbol:'600000.SH'})).observation_id}),{code:'UNRESOLVED_ORDER'});
  change=false;connection.revision='3';assert.equal((await f.service.status({operation_id:args.operation_id,refresh:true})).status,'order_observed');
});
test('scope, user intent, and record ownership cannot be widened by the helper',async()=>{
  const f=fixture(),args=await prepared(f);
  await assert.rejects(f.service.execute({...args,user_authorized:false}),{code:'FORBIDDEN'});
  f.host.context.kind='subagent';await assert.rejects(f.service.execute(args),{code:'FORBIDDEN'});
  f.host.context.kind='main';f.host.context.sessionId='other';await assert.rejects(f.service.execute(args),{code:'FORBIDDEN'});
});

test('migrated foreign unknown blocks new account orders until its owner obtains positive broker evidence',async()=>{
  const f=fixture(), original=await prepared(f,'old-owner-order');
  f.adapter.submit=async()=>({status:'unknown'});
  const unknown=await f.service.execute(original);
  f.records.put('legacy_blocks',{id:'legacy-block',originalOperationId:unknown.id,conversationId:unknown.conversationId,backend:unknown.backend,account:unknown.account,kind:'order',status:'outcome_unknown'});
  const replacement=await prepared(f,'new-after-migration');
  await assert.rejects(f.service.execute(replacement),{code:'UNRESOLVED_ORDER'});
  f.adapter.status=async()=>({command:{status:'unknown'},orders:[],deals:[]});
  assert.equal((await f.service.status({operation_id:unknown.id,refresh:true})).status,'outcome_unknown');
  assert.equal(f.records.list('legacy_blocks').length,1);
  f.adapter.status=async()=>({command:{status:'unknown'},orders:[],deals:[{ticket:'123'}]});
  assert.equal((await f.service.status({operation_id:unknown.id,refresh:true})).status,'execution_observed');
  assert.equal(f.records.list('legacy_blocks').length,0);
});
test('adapter uses standard public ToolResult and refuses errors, truncation or implicit plugin activation',async()=>{
  assert.equal(adapterResult(mt5Receipt({ status: 'unknown' }), 'mt5').status, 'outcome_unknown');
  assert.throws(() => adapterResult({ details: { ok: true }, content: [] }, 'mt5'), { code: 'SOURCE_DATA_INVALID' });
  assert.throws(() => adapterResult(qmtReceipt({ status: 'submitted' }), 'mt5'), { code: 'SOURCE_DATA_INVALID' });
  const host=backendHost(()=>assert.fail('must not call inactive plugin'),{state:'disabled'});
  await assert.rejects(createAdapters(host).identity('mt5'),{code:'PREREQUISITE_REQUIRED'});
});
test('native intent construction rejects unsupported features and passes final-mile guard to correct trading route',async()=>{
  const calls = [], host = backendHost(async (name, args) => {
    if (name === 'mt5_settings') return { settings: { version: 1, account: { login: '42', server: 'Fixture' } } };
    if (name === 'qmt_environment') return { configuration: { version: 1, account_id: '42', connection_id: 'fixture' } };
    calls.push({ name, arguments: args }); return { status: 'returned' };
  });
  const adapter=createAdapters(host),observation={backend:'mt5',symbol:'FIXTURE',account:{accountId:'42',server:'Fixture',revision:'1'},quote:{sourceTimeMs:1800000000000,clock:{status:'verified',ruleRevision:'fixture-clock-v1'}},expiresAt:1800000060000,spec:{volume_min:0.01,volume_max:10,volume_step:0.01,filling_mode:2,trade_exemode:2}};
  const args={operation_id:'fixture',backendCommandId:'manual-fixture-command',action:'market',side:'buy',quantity:'0.1',price_limit:'100',remark:'fixture',user_authorized:true};
  await adapter.submit(observation,args);
  assert.equal(calls[0].name,'mt5_trade');assert.equal(calls[0].arguments.tool,'order_send');assert.equal(calls[0].arguments.arguments.execution_guard.expires_at,observation.expiresAt);assert.equal(calls[0].arguments.arguments.request.type_filling,'ORDER_FILLING_IOC');
  await assert.rejects(adapter.submit(observation,{...args,quantity:'0.015'}),{code:'INVALID_ARGUMENT'});
  const qmt={...observation,backend:'qmt',account:{accountId:'42',revision:'1',connectionId:'fixture'}};
  await assert.rejects(adapter.submit(qmt,args),{code:'UNSUPPORTED_CAPABILITY'});
  await assert.rejects(adapter.submit(qmt,{...args,action:'limit',limit_price:'99',quantity:'100',stop_loss:'80'}),{code:'UNSUPPORTED_CAPABILITY'});
  assert.equal(calls.length,1);

});
test('manifest, executable schemas and documented scope agree',async()=>{
  const tools=createCapabilities({}),root=new URL('../packages/portfolio-execution/',import.meta.url),manifest=readPackageDirectory(new URL('.', root)).manifest;
  const declared=readPackageDirectory(root).capabilities;
  assert.equal(manifest.apiVersion,'2');assert.equal(manifest.capability_manifest,'capabilities.json');
  assert.deepEqual(tools.map(x=>x.name).sort(),declared.capabilities.map(cap=>cap.binding.name).sort());assert.ok(manifest.main_tool_names.includes('manual_trade_execute'));assert.ok(manifest.main_tool_names.includes('portfolio_execution_configure'));assert.ok(!manifest.main_tool_names.includes('portfolio_execution_apply'));assert.equal(manifest.engines.sesame,'>=0.3.0-dev.1 <0.4.0');
  assert.deepEqual(declared.capabilities.find(cap=>cap.id==='dispose').consumers,['host']);
  const shape=declared.capabilities.find(cap=>cap.id==='manual_trade_execute').inputSchema;
  assert.equal(Value.Check(shape,{operation_id:'one',observation_id:'fixture',user_authorized:true,action:'market',side:'buy',quantity:'0.1',price_limit:'100'}),true);
  assert.equal(Value.Check(shape,{operation_id:'one',observation_id:'fixture',user_authorized:true,action:'market',side:'buy',quantity:'0.1',price_limit:'100',timeframe:'1m'}),false);
  for (const backend of ['mt5', 'qmt']) {
    const directory = new URL(`../packages/${backend}/`, import.meta.url);
    assert.ok(readPackageDirectory(directory).manifest.resources.includes('TRADING.md'));
    const guide = await readFile(new URL('TRADING.md', directory), 'utf8');
    for (const route of ['sesame/active-trading', 'sesame.execution-adapter/2', 'trade_plan', 'trade_event', 'trade_status']) {
      assert.ok(guide.includes(route), `${backend} guide must identify ${route}`);
    }
    assert.match(guide, /reconcile.*uncertain|uncertain.*reconcile/i);
  }
});
