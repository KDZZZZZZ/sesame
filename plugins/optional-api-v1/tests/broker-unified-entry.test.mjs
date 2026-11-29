import test from 'node:test';
import assert from 'node:assert/strict';
import {readPackageDirectory} from '../../protocol/directory.mjs';
import {MT5Official} from '../packages/mt5/backend/official.js';
import {officialTool} from '../packages/mt5/backend/plugin-tools.js';
import {createCapabilities as deployments} from '../packages/mt5/tools/deployment/index.js';

const retired={
  mt5:['mt5_trading_order','mt5_execution_submit','mt5_execution_cancel'],
  qmt:['qmt_order','qmt_cancel','qmt_trading_order','qmt_trading_cancel','qmt_execution_submit','qmt_execution_cancel'],
  binance:['binance_order','binance_amend','binance_cancel','binance_execution_submit','binance_execution_cancel'],
};
for(const [broker,old] of Object.entries(retired)) test(broker+' exposes only the grant-bound execution service and keeps native evidence reads', async()=>{
  const dir=new URL('../packages/'+broker+'/',import.meta.url);
  const {capabilities:manifest}=readPackageDirectory(dir);
  const host={context:{kind:'main',storageRoot:'unused',sessionId:'fixture'}};
  const {createCapabilities}=await import(new URL('index.js',dir));
  const implementations=new Map(createCapabilities(host).map(c=>[c.name,c]));
  assert.deepEqual(manifest.services.map(s=>s.contract),['sesame.execution-adapter/2']);
  const published=new Map(manifest.capabilities.map(c=>[c.id,c]));
  for(const name of old) {
    assert.equal(published.has(name),false,name);
    assert.equal(implementations.has(name),false,name);
  }
  for(const op of ['check','submit','cancel','modify','protect','recover']){
    const name=manifest.services[0].operations[op];
    assert.deepEqual(published.get(name).consumers,['host']);assert.ok(implementations.has(name));
  }
  for(const op of ['identity','snapshot','command','recover']) assert.ok(implementations.has(broker+'_execution_'+op));
  assert.equal(implementations.has('positions_close'),false);
  if(broker!=='binance') assert.ok(implementations.has('positions_read_receipt'));
});

test('MT5 separates native order checks, connection setup and retirement of generic order or live program dispatch', async()=>{
  const official=Object.create(MT5Official.prototype);
  official.config={startup_ini:'[StartUp]\nSymbol=fixture'};
  official.route=()=>({group:'trading'});
  let called=0;official.call=async()=>{called++;return{status:'returned'};};
  const cap=officialTool({context:{sessionId:'fixture'}},{official},'trading');
  const call=(server,tool,args={})=>cap.execute({server,tool,arguments:args,command_id:'fixture-0000000001'});
  for(const [server,method] of [['python','order_send'],['terminal','trade_send_pending_order'],['terminal','trade_modify_sl_tp'],['terminal','trade_delete_order'],['terminal','trade_close_single_position'],['terminal','chart_add_expert'],['terminal','chart_add_script'],['terminal','chart_apply_template']]) {
    await assert.rejects(call(server,method),{code:'TRADING_ENTRY_RETIRED'});
  }
  await assert.rejects(call('launcher','start_terminal',{use_startup_config:true}),{code:'TRADING_ENTRY_RETIRED'});
  assert.equal(called,0);
  await call('python','order_check');await call('python','initialize');
  official.config.startup_ini='[Common]\nProxyEnable=0';await call('launcher','start_terminal',{use_startup_config:true});
  assert.equal(called,3);
  const deployment=deployments({context:{}},{deployments:{list:()=>[],candidates:()=>[],preparations:()=>[],stop:async id=>({id})}})[0];
  await assert.rejects(deployment.execute({action:'mount'}),{code:'TRADING_ENTRY_RETIRED'});
  assert.deepEqual((await deployment.execute({action:'list'})).items,[]);
  assert.equal((await deployment.execute({action:'stop',deployment_id:'existing'})).id,'existing');
});
