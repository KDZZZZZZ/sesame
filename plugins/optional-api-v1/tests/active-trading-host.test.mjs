import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { cp,mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { buildSurfaceLock,readSurfaceFiles } from '@sesame/plugin-sdk/surface';

const hostRoot=process.env.SESAME_HOST_ROOT;
const any={type:'object',additionalProperties:true},empty={type:'object',properties:{},additionalProperties:false};
const usage={purpose:'Isolated account fixture.',inputs:'Local test request.',outputs:'Local test evidence.',prerequisites:[],limitations:['Paper fixture only.']};
const ops=['identity','snapshot','check','submit','modify','cancel','recover','protect','subscribeQuotes'];
const descriptor=id=>({id,kind:'function',description:'Isolated paper fixture '+id,consumers:['host'],execution:'immediate',inputSchema:any,outputSchema:any,effects:['backend.read','plugin.state.write',...(id.endsWith('_submit')?['external-trading']:[])],binding:{type:'native',name:id},usage});
async function fixturePlugin(dir,name) {
  await mkdir(dir,{recursive:true});
  const broker=name==='mt5', list=broker?ops.map(op=>'mt5_execution_v2_'+op):['memory_trading_context'];
  const services=broker?[{id:'execution-v2',contract:'sesame.execution-adapter/2',consumer:'host',configSchema:empty,operations:Object.fromEntries(ops.map((op,i)=>[op,list[i]]))}]:[];
  const manifest={formatVersion:1,protocolVersion:'2026-07-28',id:'sesame/'+name,title:name,description:'Isolated in-memory paper fixture.',version:'1.0.0',license:'MIT',engines:{sesame:'>=0.3.0-dev.2 <0.4.0'},entry:'index.js','x-sesame':{default_state:'discoverable',main_tool_names:[],permissions:{scopes:[],calls:[]},contributions:{configSchema:empty,capabilities:list.map(descriptor),services,knowledge:[],stateCollections:[],artifactSchemas:[]}}};
  await writeFile(join(dir,'plugin.yaml'),JSON.stringify(manifest));
  await writeFile(join(dir,'package.json'),JSON.stringify({name:'active-trading-test-'+name,version:'1.0.0',type:'module',license:'MIT'}));
  await writeFile(join(dir,'LICENSE'),'MIT\n');
  await writeFile(join(dir,'requirements.yaml'),JSON.stringify({goal:'Exercise a local paper account.',acceptance:{discovery:{case:'local-paper',tools:[],resource:'README.md'}}}));
  await writeFile(join(dir,'README.md'),'# Local paper fixture\n');
  await writeFile(join(dir,'surface.lock.json'),JSON.stringify(buildSurfaceLock(readSurfaceFiles(dir))));
  const source=broker? 
    "import {digest} from '@sesame/plugin-sdk/protocol';\n"+
    "const account={accountId:'local',server:'PAPER',revision:'one'};const identity={contract:'sesame.execution-adapter/2',backend:'mt5',account,revision:digest('paper-matrix'),environment:'paper',accountModel:'stock_shares',limits:{unit:'share'},capabilities:{supportedOrderTypes:['limit'],supportedTif:[],attachedProtection:false,shortSelling:false,modifyFields:[]}};\n"+
    "const fill={fill_id:'local-fill',orderRef:'local-order',symbol:'DEMO',side:'buy',quantity:'2',price:'10',fee:'0.03',fee_currency:'USD'};\n"+
    "export function createCapabilities(host){let sent=0;return "+JSON.stringify(ops)+".map(op=>({name:'mt5_execution_v2_'+op,execute:async args=>{if(op==='identity')return identity;if(op==='snapshot')return {account,complete:true,observed_at:Date.now(),balances:[{currency:'USD',available:'100'}],positions:[],orders:[],fills:[],quote:{bid:'10',ask:'10',observed_at:Date.now()},limits:{unit:'share',currency:'USD',contract_size:'1',quantity_step:'1',price_step:'1',minimum_quantity:'1'},gaps:[]};if(op==='check')return {ok:true,notional:'20',currency:'USD',required_margin:null,observation:{price:'10'}};if(op==='submit'){const r=await host.tradingGrants.consume({...args,action:'submit',risk:{quantity:args.intent.quantity,notional:'20',currency:'USD'}});if(!r.valid||r.already_consumed||sent++)throw Error('duplicate');return {state:'filled',submission_attempted:true,broker_accepted:true,operationId:args.operationId,orderRef:'local-order',fills:[fill]};}if(op==='recover')return {state:'filled',submission_attempted:true,broker_accepted:true,orderRef:'local-order',operationId:args.operationId,fills:[fill]};throw Error('Not part of paper fixture');}}));}":
    "export function createCapabilities(){return [{name:'memory_trading_context',execute:()=>({risk_state:'documented',complete:true,risk_rules:[{id:'policy',version:1,confirmed_by:{type:'user_message'},content:JSON.stringify({schema:'sesame.account-risk/1',currency:'USD',max_order_notional:'25'})}]})}];}";
  await writeFile(join(dir,'index.js'),source);
}
test('installed trading tools authorize a plan from the conversation switch and reconcile its paper fill', {skip:!hostRoot,timeout:60000},async t=>{
  const imp=file=>import(pathToFileURL(join(hostRoot,file)));
  const {Runtime}=await imp('modules/agent/runtime.js'), {Store}=await imp('modules/agent/store.js'),{createHostContextV2}=await imp('modules/plugins/host-v2/context.js');
  const root=await mkdtemp(join(tmpdir(),'sesame-trade-host-')),state=new Store(join(root,'state'));
  const runtime=await new Runtime(state,{officialPluginsDirectory:join(root,'empty'),piDir:join(root,'pi')}).init();
  t.after(async()=>{try{await runtime.close();}finally{state.close();await rm(root,{recursive:true,force:true,maxRetries:8});}});
  const session='conv_main',main=runtime.workspaces.root(session);
  for(const name of ['mt5','memory','active-trading']){
    const draft=join(main,'draft-'+name);
    if(name==='active-trading')await cp(new URL('../packages/active-trading/',import.meta.url),draft,{recursive:true});
    else await fixturePlugin(draft,name);
    const verdict=await runtime.plugins.manager.test(session,{path:draft});assert.equal(verdict.passed,true,JSON.stringify(verdict));
    const install=await runtime.plugins.manager.install(session,{path:draft,digest:verdict.digest});assert.equal(install.runtime_status,'ready',JSON.stringify(install.diagnostics));runtime.plugins.activate(session,'sesame/'+name);
  }
  const host=createHostContextV2(runtime,runtime.capabilities.hostEntry,session),run=(name,args)=>invokeValue(host,'sesame/active-trading#'+name,args);
  const listed=await run('trade_bind',{action:'list'});assert.equal(listed.connections[0].account_id,'local');
  const bound=await run('trade_bind',{action:'bind',account_id:'local',environment:'paper',connection_id:'mt5',operation_id:'bind'}), b={binding_id:bound.binding_id,binding_revision:bound.binding_revision};
  assert.deepEqual(bound.auto_trading,state.getAutoTradingPolicy(session));
  const draft=await run('trade_plan',{...b,action:'create',operation_id:'paper-entry',mode:'authorized',
    rule:{kind:'limit_order',symbol:'DEMO',side:'buy',quantity:{value:'2',unit:'share'},limit_price:{value:'10',currency:'USD'}}});
  const command={action:'activate',operation_id:'activate',plan_id:draft.plan_id,expected_revision:draft.revision};
  await assert.rejects(run('trade_plan',command),{code:'AUTO_TRADING_DISABLED'});
  state.setAutoTradingPolicy(session,{enabled:true});
  const active=await run('trade_plan',command);
  assert.equal(active.state,'active');
  assert.deepEqual(await run('trade_plan',command),active);
  const query={binding_id:b.binding_id,plan_id:active.plan_id};
  let status;
  const deadline=Date.now()+12000;
  do {
    status=await run('trade_status',query);
    if(status.orders[0]?.state==='filled')break;
    await delay(100);
  } while(Date.now()<deadline);
  assert.equal(status.orders[0]?.state,'filled',JSON.stringify(await run('trade_plan',{action:'get',plan_id:active.plan_id})));
  const summary=await run('trade_review',query);
  assert.equal(summary.orders.length,1);assert.equal(summary.fills.length,1);assert.equal(summary.fees_by_currency.USD,'0.03');
  const producer={id:'sesame/backtrader',version:'1.0.0'},provenance={kind:'demo',references:[]};
  const rows=[{orderId:'test-a',executedSize:'1'},{orderId:'test-a',executedSize:'2'},{orderId:'test-b',executedSize:'0'}];
  const table=runtime.contractArtifacts.publish(producer,{operationId:'baseline-orders',manifest:{kind:'data',schemaVersion:'1.0.0',
    content:{format:'json-rows',path:'rows.json',rowCount:rows.length,columns:['orderId','executedSize'],provenance},provenance,dependencies:[],
    blobs:[{path:'rows.json',mediaType:'application/json',...runtime.contractArtifacts.blob(JSON.stringify(rows))}]}});
  const baseline=runtime.contractArtifacts.publish(producer,{operationId:'baseline-result',manifest:{kind:'strategy.result',schemaVersion:'1.0.0',
    content:{status:'completed',data:[{id:'orders',ref:table}]},provenance:{kind:'derived',references:[table]},dependencies:[table],blobs:[]}});
  assert.deepEqual(summary.attribution.counterfactual.gaps,['baseline_not_supplied']);
  const before=await run('trade_review',{...query,as_of:Date.parse(summary.as_of)-1,baseline_ref:baseline});
  assert.deepEqual(before.attribution.counterfactual.gaps,['baseline_unobserved_by_cutoff']);
  const comparison=await run('trade_review',{...query,baseline_ref:baseline});
  assert.deepEqual(comparison.attribution.counterfactual.comparison,{metric:'orders_with_fills',actual:1,baseline:1,difference:0});
  await run('trade_plan',{action:'stop',plan_id:active.plan_id,expected_revision:active.revision,operation_id:'finish'});
});
