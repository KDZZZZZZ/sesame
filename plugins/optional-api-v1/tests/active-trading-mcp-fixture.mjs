import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const toolsUsed = new Set(['strategy_development_plan','strategy_development_build','strategy_development_verify','backtrader_backtest',
  'trade_bind','trade_account','trade_plan','trade_event','trade_status','trade_review']);

function unpack(content) {
  const raw = typeof content === 'string' ? content : content?.map(p => p.text).join('');
  if (raw == null) throw Error('Missing agent tool output');
  let parsed;
  try { parsed=JSON.parse(raw); }
  catch (error) { throw new Error('Tool returned non-JSON output '+JSON.stringify(raw.slice(0,220)),{cause:error}); }
  return parsed.value ?? parsed;
}

export async function delegatedAcceptance(hostRoot, directory) {
  const hostImport = path => import(pathToFileURL(join(hostRoot,path)));
  const sdk=join(hostRoot,'node_modules','@earendil-works','pi-coding-agent');
  const pkg=JSON.parse(await readFile(join(sdk,'package.json'),'utf8'));
  const {ModelRuntime}=await import(pathToFileURL(join(sdk,pkg.exports['.'].import)));
  const {startServer} = await hostImport('modules/agent/server.js');
  const {respond} = await hostImport('tests/fixtures/agent-messaging-runtime.js');
  const queue=[], trace=[], seen=new Set();
  let next=Promise.withResolvers(), current, closed=false, app, store, accepted, request, lastAnswer, localDeadline;
  const key='isolated-delegated-strategy-20261127';
  function move(){const old=next;next=Promise.withResolvers();old.resolve();}
  function streamed(res,name,args) {
    const chunk=(delta,finish_reason=null)=>JSON.stringify({id:'local-script',object:'chat.completion.chunk',created:1,model:'choice',
      choices:[{index:0,delta,finish_reason}]});
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: '+chunk({role:'assistant',tool_calls:[{index:0,id:'tool_'+crypto.randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]})+'\n\n');
    res.end('data: '+chunk({},'tool_calls')+'\n\ndata: [DONE]\n\n');
  }
  const provider=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks)),messages=body.messages;
      const available=new Set((body.tools??[]).map(t=>t.function?.name));
      const result=messages.filter(m=>m.role==='tool').at(-1);
      if(result && !seen.has(result.tool_call_id)){
        seen.add(result.tool_call_id);
        if(current){
          try{
            const value=unpack(result.content);
            if(value.code && value.error!==false || value.isError || value.error?.code)throw Error('Agent capability '+current.tool+': '+JSON.stringify(value).slice(0,500));
            if(current.loading){current.loading=false;}
            else {const done=current;current=null;trace.push({tool:done.tool,action:done.input?.action??null});done.resolve(value);}
          }catch(e){current?.reject(new Error('Task tool '+current.tool+': '+e.message,{cause:e}));current=null;}
        }
      }
      if(lastAnswer && !current && !queue.length)return respond(res,lastAnswer);
      while(!current && !queue.length && !closed && !lastAnswer)await next.promise;
      if(closed)return respond(res,'Isolated task released.');
      if(lastAnswer && !current && !queue.length)return respond(res,lastAnswer);
      current??=queue.shift();
      if(current.final){const text=JSON.stringify(current.answer);lastAnswer=text;current.resolve();current=null;move();return respond(res,text);}
      // Plugins are activated in the task scope. The first model turn may predate activation.
      if(!available.has(current.tool)){
        if(current.reloaded || !available.has('plugin_load'))throw Error('Tool unavailable in this task: '+current.tool);
        current.reloaded=true;current.loading=true;return streamed(res,'plugin_load',{pluginId:'sesame/'+current.plugin});
      }
      return streamed(res,current.tool,current.input);
    }catch(e){current?.reject(e);current=null;res.destroy(e);}
  });
  await new Promise(ok=>provider.listen(0,'127.0.0.1',ok));
  const models=await ModelRuntime.create({authPath:join(directory,'fixture-auth.json'),modelsPath:null,
    modelsStorePath:join(directory,'fixture-models.json'),refreshOnCreate:false});
  models.registerProvider('fixture-online',{baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',api:'openai-completions',apiKey:'local-fixture-only',
    models:[{id:'choice',name:'Scripted isolated model',reasoning:false,input:['text'],contextWindow:96000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  await models.setRuntimeApiKey('fixture-online','local-fixture-only');
  const options={modelRuntime:models,model:models.getModel('fixture-online','choice'),
    plugins:{'sesame/mt5':{disabled:true,autoConnect:false}}};
  async function rpc(method,params) {
    const token=store.get('secret','mcp-access').token;
    const resp=await fetch(app.origin+'/api/v1/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Mcp-Method':method,...(params.name?{'Mcp-Name':params.name}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method,params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}},...params}})});
    assert.equal(resp.status,200);
    const body=await resp.json();assert.equal(body.error,undefined);return body.result;
  }
  async function call(name,args) {
    const result=await rpc('tools/call',{name,arguments:args});assert.equal(result.isError,false,JSON.stringify(result.content).slice(0,600));
    return result.structuredContent;
  }
  async function enqueue(task){
    const deferred=Promise.withResolvers(),job={...task,...deferred};queue.push(job);move();
    const ac=new AbortController();
    try{return await Promise.race([deferred.promise,wait(45000,undefined,{signal:ac.signal}).then(async()=>{
      const status=await call('sesamebot_status',{taskId:accepted.taskId});
      throw Error('External task did not return '+(task.tool??'final')+'; state '+status.status+' '+(status.error?.code??''));
    })]);}finally{ac.abort();}
  }
  return {options,
    async start(runtime,localStore) {
      store=localStore;app=await startServer({runtime,store,port:0});
      const publicTools=(await rpc('tools/list',{})).tools, submit=publicTools.find(t=>t.name==='sesamebot_submit');
      assert.deepEqual(Object.keys(submit.inputSchema.properties).sort(),['requestId','task','title']);
      assert.equal(publicTools.some(t=>/grant.*approve|approve.*grant/.test(t.name)),false);
      localDeadline=Date.now()+10*60*1000;
      request={requestId:key,title:'Isolated EURUSD strategy and review',task:'Mandate '+key+'. Observe the simulated EURUSD account 42 and run the supplied research and controlled strategy. Deadline '+new Date(localDeadline).toISOString()+'. The isolated conversation permits demo entries only. Return the actual broker receipt and final review.'};
      accepted=await call('sesamebot_submit',request);
      store.setAutoTradingPolicy(accepted.conversationId,{enabled:true,allow_live:false});
      assert.notEqual(accepted.conversationId,'conv_main');assert.equal(accepted.requestId,key);
      assert.equal((await call('sesamebot_submit',request)).taskId,accepted.taskId);
      return accepted.conversationId;
    },
    invoke(plugin,tool,input){assert.ok(toolsUsed.has(tool),tool);return enqueue({plugin,tool,input});},
    async finish({project,backtest,summary,session,receipt,plan,deadline,shadow,receivedAt,restart}) {
      const reply={mandate:key,plan:plan.plan_id,receipt:receipt.receipt_id,review:summary.review_ref,broker_order:receipt.broker_order_ref,
        fills:summary.fills.map(f=>({id:f.fill_id,quantity:f.quantity,price:f.price})),fees:summary.fees_by_currency};
      await enqueue({final:true,answer:reply});
      let answer,until=performance.now()+60000;
      const settled=new Set(['completed','interrupted','failed','cancelled']);
      do{answer=await call('sesamebot_result',{taskId:accepted.taskId});if(settled.has(answer.status))break;await wait(200);}while(performance.now()<until);
      assert.ok(settled.has(answer.status),'Task failed to reach a terminal status: '+answer.status);
      assert.deepEqual(JSON.parse(answer.text),reply);
      assert.equal(answer.text,lastAnswer);
      const policy=store.getAutoTradingPolicy(accepted.conversationId);
      assert.equal(policy.allow_live,false);
      const proof={verified_at:new Date(performance.timeOrigin+performance.now()).toISOString(),transport:'SesameBot HTTP MCP /api/v1/mcp (loopback), scripted model',
        mandate:key,task_id:accepted.taskId,private_task_scope:session===accepted.conversationId&&session!=='conv_main',
        deadline:{mandate_text_utc:new Date(localDeadline).toISOString(),mcp_has_enforced_deadline_field:false,
          engine_expires_at:new Date(deadline).toISOString(),shadow_expiry_verified:shadow.expired_without_order},
        shadow,
        external_agent_calls:trace,conversation_auto_trading:{fixture_only:true,...policy},
        research:{project_digest:project.digest,native_backtrader_result_digest:backtest.digest},
        controlled_trade:{terminal:'synthetic MT5 SDK transport',broker_writes:1,real_broker_writes:0,filled:receipt.filled_qty,receipt_id:receipt.receipt_id,
          order_ref:receipt.order_ref,broker_order_ref:receipt.broker_order_ref,fills:reply.fills,fees:reply.fees},
        external_review:{review_ref:summary.review_ref,result_digest:hash(reply),result_status:answer.status,first_read_utc:new Date(receivedAt).toISOString()}};
      const originalRecord=store.get('mcp_task',accepted.taskId);
      const installed=app.runtime.plugins.entry('sesame/backtrader');
      proof.backtrader_package={version:installed.version,digest:installed.digest};
      if(answer.status!=='completed'){
        proof.task_error_code=answer.error?.code;
        const owned=new Set(app.runtime.sesamebot.runs(originalRecord).map(run=>run.id));
        proof.failed_runs=store.list('run').filter(run=>owned.has(run.id)&&run.status==='unknown').map(run=>({
          kind:run.kind,status:run.status,error_code:run.error?.code,
          ...(run.error?.message?.includes('EBUSY')&&run.error?.message?.includes('.backtrader-worker-')?{
            filesystem_error:'EBUSY',locked_directory:'workspaces/tasks/<task>/<run>/work/.backtrader-worker-<random>'}:{})
        }));
      }
      const originalConsumption=store.list('trading_grant_consumption').map(item=>item.id).sort();
      assert.equal(originalConsumption.length,1);
      await app.close();app=null;
      const shutdownFailures=installed.diagnostics.filter(item=>item.severity==='error'&&item.component==='deactivation');
      proof.backtrader_package.shutdown_diagnostic_count=shutdownFailures.length;
      const newApp=await restart();app=newApp;store=newApp.store;
      const reread=await call('sesamebot_result',{taskId:accepted.taskId});
      assert.equal(reread.status,answer.status);assert.deepEqual(JSON.parse(reread.text),reply);
      assert.equal(reread.taskId,accepted.taskId);assert.equal(reread.completedAt,answer.completedAt);
      assert.equal(store.get('mcp_task',accepted.taskId).responseId,originalRecord.responseId);
      assert.deepEqual(store.list('trading_grant_consumption').map(item=>item.id).sort(),originalConsumption);
      assert.equal(reread.progress.totalRuns,answer.progress.totalRuns);
      assert.notEqual(new Date().toISOString().slice(0,10),new Date(receivedAt).toISOString().slice(0,10));
      proof.restart={reopened_original_store:true,read_via:'sesamebot_result',same_task_id:reread.taskId===accepted.taskId,same_result_digest:hash(JSON.parse(reread.text))===proof.external_review.result_digest,
        next_read_utc:new Date().toISOString(),terminal_tasks_replayed:false,unchanged_grant_consumptions:originalConsumption.length,unchanged_owned_runs:reread.progress.totalRuns};
      await writeFile(process.env.SESAME_BOT_ACCEPTANCE_RECEIPT,JSON.stringify(proof,null,2)+'\n',{encoding:'utf8'});
      assert.equal(answer.status,'completed',JSON.stringify(proof.failed_runs));
      assert.deepEqual(shutdownFailures,[],'Backtrader must release its process and database when the host closes');
      return proof;
    },
    async close(){closed=true;move();await app?.close();provider.closeAllConnections();await new Promise(ok=>provider.close(ok));}
  };
}
