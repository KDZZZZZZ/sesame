import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Opt-in workstation acceptance. The only broker order operation exercised here
// is order_check. The terminal's existing account and permissions stay in force.
const profile = process.env.SESAME_ACTIVE_SHADOW_PROFILE;
const hostRoot = process.env.SESAME_HOST_ROOT, python = process.env.SESAME_QUANT_PYTHON;
const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));

test('FTMO demo: fixed build, broker bars, one real model choice, shadow check and terminal zero-fill review', {
  skip: !profile || !hostRoot || !python, timeout: 600_000,
}, async t => {
  const load = path => import(pathToFileURL(join(hostRoot, path)));
  const { Store } = await load('modules/agent/store.js'), { Runtime } = await load('modules/agent/runtime.js');
  const { createHostContextV2 } = await load('modules/plugins/host-v2/context.js');
  const tmp = await mkdtemp(join(tmpdir(), 'sesame-mt5-order-check-'));
  const app = join(tmp, 'app');
  let store = new Store(app);
  const connection = join(app, 'plugins/data/sesame/mt5/mt5/connection.json');
  let runtime, linked = false;
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      store.close();
      if (linked) await unlink(connection);
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await mkdir(dirname(connection), { recursive: true });
  // The plugin can read the profile using its normal local configuration reader.
  // The test never reads or copies the broker password or terminal token.
  await symlink(join(profile, 'plugins/data/sesame/mt5/mt5/connection.json'), connection, 'file');
  linked = true;
  const pi=join(tmp,'pi');await mkdir(pi,{recursive:true});
  const {DatabaseSync}=await import('node:sqlite');
  const live=new DatabaseSync(join(profile,'app.sqlite'),{readOnly:true});
  const selected=JSON.parse(live.prepare("SELECT body FROM entities WHERE kind='settings' AND id='model'").get().body);live.close();
  // Only the selected provider is made available in the disposable host.
  const provider=process.env.SESAME_SHADOW_PROVIDER ?? selected.provider, modelId=process.env.SESAME_SHADOW_MODEL ?? selected.model;
  const auth=JSON.parse(await readFile(join(profile,'pi','auth.json'),'utf8'));
  assert.ok(auth[provider] || process.env.SESAME_SHADOW_PROVIDER,'No configured credentials for the selected provider');
  if(auth[provider]) await writeFile(join(pi,'auth.json'),JSON.stringify({[provider]:auth[provider]}),{mode:0o600});
  for(const file of ['models-store.json','models.json']) {
    let data;try{data=JSON.parse(await readFile(join(profile,'pi',file),'utf8'));}catch(e){if(e.code==='ENOENT')continue;throw e;}
    const filtered=file==='models.json'?{providers:{[provider]:data.providers?.[provider]}}:{[provider]:data[provider]};
    await writeFile(join(pi,file),JSON.stringify(filtered),{mode:0o600});
  }
  store.put('settings',{id:'model',provider,model:modelId});
  runtime = await new Runtime(store, { piDir:pi, officialPluginsDirectory:join(tmp,'empty') }).init();
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const [name, family] of [['workspace', 'api-v1'], ['data-access', 'api-v1'], ['backtrader', 'optional-api-v1'], ['mt5', 'optional-api-v1'], ['memory','api-v1'],['strategy-authoring','api-v1'],['active-trading','optional-api-v1'], ['strategy-development', 'optional-api-v1']]) {
    const draft = join(workspace, 'draft-' + name);
    await cp(name==='mt5' && process.env.SESAME_SHADOW_MT5_PACKAGE || join(pluginRoot, family, 'packages', name), draft, { recursive: true });
    const tested = await runtime.plugins.manager.test(session, { path: draft });
    assert.equal(tested.passed, true, name + ' ' + JSON.stringify(tested.diagnostics));
    const installed = await runtime.plugins.manager.install(session, { path: draft, digest: tested.digest });
    assert.equal(installed.runtime_status, 'ready', name);
    runtime.plugins.activate(session, installed.id);
  }
  let actor = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  const depDb=new DatabaseSync(join(profile,'plugins/data/sesame/mt5/mt5.sqlite'),{readOnly:true});
  const original=JSON.parse(depDb.prepare("SELECT value FROM records WHERE collection='mt5_dependencies' AND id='local'").get().value);depDb.close();
  const changes=Object.fromEntries(['terminal_directory','data_directory','python','wine','wine_prefix'].filter(k=>original[k]).map(k=>[k,original[k]]));
  const inspection=await actor.capabilities.invoke('sesame/mt5#mt5_dependencies',{action:'inspect'});
  await actor.capabilities.invoke('sesame/mt5#mt5_dependencies',{action:'configure',expected_version:inspection.value.version,command_id:'shadow_existing_dependencies',changes});
  const entry = runtime.plugins.entry('sesame/mt5');
  const { instance } = await import(pathToFileURL(join(entry.root, 'state.js')));
  const { official } = instance(createHostContextV2(runtime, entry, session)).mt5;
  const nativeCall = official.call.bind(official);
  let nativeChecks = 0, sendAttempts = 0;
  official.call = (request, ...rest) => {
    if (request.tool === 'order_send') { sendAttempts++; throw Error('Workstation preflight only'); }
    if (request.tool === 'order_check') nativeChecks++;
    return nativeCall(request, ...rest);
  };
  const call = async (id, args) => {
    const answer = await actor.capabilities.invoke('sesame/' + id, args);
    if (answer.type === 'result') return answer.value;
    for (;;) {
      const { run, reason } = await actor.runs.wait(answer.run, { until: 'settled', timeoutMs: 30000 });
      if (reason === 'timeout') continue;
      assert.equal(run.status, 'completed', run.error?.message);
      return run.output;
    }
  };
  const rowsOf = async ref => {
    const manifest = await actor.resources.read(ref, { part: 'manifest' });
    const page = await actor.resources.read(ref, { part: 'content', entry: manifest.content.path, encoding: 'base64', offset: 0, length: 200000 });
    assert.equal(page.nextOffset, undefined);
    return JSON.parse(Buffer.from(page.content, 'base64'));
  };
  const strategy = (name,args) => call('strategy-development#strategy_development_' + name, args);
  const mt5 = (name,args) => call('mt5#mt5_' + name, args);
  const { account } = await mt5('execution_identity', {});
  assert.ok(account.server && account.accountId && account.revision);
  const connected = await mt5('connect', { command_id: 'strategy-check-connect-001', start_if_needed: true });
  assert.equal(connected.result?.status, 'connected', 'MT5 connection: ' + (connected.result?.code ?? connected.error ?? connected.status));
  const ipc = await mt5('trade', { server: 'python', tool: 'initialize', arguments: {}, command_id: 'strategy-check-python-001' });
  assert.equal(ipc.status, 'returned', 'MT5 Python initialization: ' + ipc.status);
  const { items } = await call('data-access#data_sources', { providerId: 'sesame/mt5#market' });
  assert.ok(items[0]?.ref, 'MT5 market source requires an exact revision');
  const source = items[0].ref, symbol = process.env.SESAME_MT5_CHECK_SYMBOL ?? 'EURUSD';
  const { sourceIdentity } = await import('../packages/mt5/backend/contract-mapping.js');
  const span = 300000;
  const end = process.env.SESAME_MT5_CHECK_UNTIL ? Date.parse(process.env.SESAME_MT5_CHECK_UNTIL) : Math.floor(Date.now() / span) * span - span;
  assert.ok(Number.isSafeInteger(end));
  const instrument = { sourceId: sourceIdentity(account.server), instrumentId: symbol };
  const data = await call('data-access#market_read', { source, instrument, title: 'MT5 strategy integration', operation_id: 'mt5-program-bars',
    spec: { timeframe: '5m', priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } },
    range: { from: { basis: 'utc', unixMs: end - 30 * span }, to: { basis: 'utc', unixMs: end } }, include_forming: false, volume_kind: 'tick' });
  assert.ok(data.rowCount >= 23, 'Expected at least 23 observed closed bars; received ' + data.rowCount);

  const modelRows=await call('strategy-authoring#strategy_decision',{action:'models'});
  const model=modelRows.models.find(row=>row.provider===provider && row.id===modelId);
  assert.ok(model?.configurationDigest,'The selected configured Sesame model must be discoverable');
  const pin={provider:model.provider,id:model.id,configurationDigest:model.configurationDigest};
  const strategyId='acceptance.active_shadow';
  const manifest={strategyId,entry:'shadow.py:on_event',triggers:['bar_closed','timer','model_result'],
    inputs:{bars:{kind:'bars',binding:'primary',symbol,quantityUnit:'lots',timeframe:'5m'}},
    modelNodes:{gate:{promptFile:'gate.md',choices:['inspect','hold'],fallbackChoice:'hold',feedback:'market',timeoutMs:90000,ttlMs:120000,
      maxInputAgeMs:120000,maxTokens:512,model:pin}}};
  const code=[
    'def on_event(ctx, event):',
    '    if event.kind == "timer" and not ctx.state.get("requested"):',
    '        bars = ctx.data.window("bars", count=2)',
    '        ctx.state["window_coverage"] = bars.coverage',
    '        if not bars.complete: return []',
    '        ctx.state["requested"] = True',
    '        ctx.model.choose("gate", inputs=[bars.ref], decision_id=event.id)',
    '    if event.kind == "model_result" and event.usable and not ctx.state.get("observed"):',
    '        ctx.state["observed"] = True',
    '        if not ctx.quote: return []',
    '        return [{"kind":"order_intent","symbol":"EURUSD","side":"buy","quantity":"0.01","quantityUnit":"lots","orderType":"limit","price":str(round(float(ctx.quote.bid)-0.0030,5))}]',
    '    return []'].join('\n');
  await Promise.all([writeFile(join(workspace,'active-manifest.json'),JSON.stringify(manifest)),writeFile(join(workspace,'shadow.py'),code),
    writeFile(join(workspace,'gate.md'),'Inspect the two already observed EURUSD closing prices. Choose inspect for two valid prices and hold if the observations are missing. This task is a shadow-only software check. Use an evidence reference supplied with the request.')]);
  const research=await strategy('plan',{operation_id:'ftmo-plan',goal:'Validate one model decision on observed demo broker data and expire the shadow strategy.',design:{strategyId}});
  const built=await strategy('build',{operation_id:'ftmo-build',project_ref:research.projectRef,manifest_path:'active-manifest.json',python_path:python});
  const checked=await strategy('verify',{operation_id:'ftmo-backtest',project_ref:built.projectRef,program_fixture:{data:data.ref,python_path:python,
    config:{capital:'10000',commission:'0',slippage:'0',feed:{timeframe:'minutes',compression:5}}}});
  const trade=(name,input)=>call('active-trading#trade_'+name,input);
  const bound=await trade('bind',{action:'bind',connection_id:'mt5',account_id:account.accountId,environment:'demo',operation_id:'ftmo-bind'});
  const start=Date.now(),last=start+Number(process.env.SESAME_SHADOW_WINDOW_MS ?? 130000);
  const p=await trade('plan',{action:'create',operation_id:'ftmo-shadow',binding_id:bound.binding_id,binding_revision:bound.binding_revision,
    strategy_ref:built.projectRef,result_ref:checked.assessment.resultRef,source,instrument,mode:'shadow',scope:{currency:'USD'},
    start_at:new Date(start).toISOString(),expires_at:new Date(last).toISOString(),poll_ms:1500,timer_interval_ms:5000,history_bars:30,max_model_requests:1});
  const valid=await trade('plan',{action:'validate',plan_id:p.plan_id,expected_revision:p.revision});
  assert.equal(valid.validation.valid,true,JSON.stringify(valid.validation.gaps));
  await trade('plan',{action:'activate',plan_id:p.plan_id,expected_revision:p.revision,operation_id:'ftmo-activate'});
  let final;
  do{await delay(1000);final=await trade('plan',{action:'get',plan_id:p.plan_id});
    assert.ok(!['AUTHORITY_REQUIRED','CAPABILITY_FORBIDDEN','CAPABILITY_CHANGED','SCHEMA_MISMATCH','UNDECLARED_ARTIFACT'].includes(final.last_error?.code),
      JSON.stringify(final.last_error));}
  while(final.state==='active' && Date.now()<=last+30000);
  const reviewRequest={binding_id:bound.binding_id,plan_id:p.plan_id,as_of:new Date().toISOString()};
  const audit=await trade('review',reviewRequest);
  const raw=new DatabaseSync(join(app,'plugins/data/sesame/active-trading/active-trading.sqlite'),{readOnly:true});
  const records=collection=>raw.prepare('SELECT value FROM records WHERE collection=?').all(collection).map(row=>JSON.parse(row.value));
  const plan=records('plans').find(row=>row.id===p.plan_id), ops=records('plan_operations');
  const events=records('plan_events').filter(e=>e.plan_id===p.plan_id), decisions=events.map(e=>e.evidence?.model).filter(Boolean);raw.close();
  const evidence={server:account.server,symbol,observedBars:data.rowCount,provider,model:modelId,programDigest:built.implementation.program.digest,
    plan_id:p.plan_id,state:final.state,processed:final.processed,operations:ops.map(op=>({state:op.state,code:op.code,check:op.receipt?.state ?? op.receipt?.status,
      native_ok:op.receipt?.native_ok,native_check_retcode:op.receipt?.native_check_retcode,native_code:op.receipt?.native_code,
      submission_attempted:op.receipt?.submission_attempted,gaps:op.receipt?.gaps})),
    eventKinds:[...new Set(events.map(e=>e.kind))],errors:events.filter(e=>e.code).map(e=>({kind:e.kind,code:e.code})).slice(-8),
    sourceErrors:plan.cursor?.errors,lastError:final.last_error,barCoverage:plan.checkpoint?.engine?.state?.window_coverage,
    usedModelRequests:plan.checkpoint?.usedModelRequests,modelGates:plan.checkpoint?.modelGates,
    modelChoices:decisions.map(x=>({choice:x.choice,availableAt:x.availableAt})),
    nativeChecks,sendAttempts,fills:audit.fills?.length,review_ref:audit.review_ref,reviewGaps:audit.gaps,
    reviewProof:{strategyRefs:audit.strategy_refs?.length,programRefs:audit.program_refs?.length,backtestRefs:audit.backtest_refs?.length,
      preflights:audit.preflights?.map(v=>({state:v.state,native_check_retcode:v.native_check_retcode,risk_blocks:v.risk_blocks,submission_attempted:v.submission_attempted})),
      choices:audit.model_decisions?.map(v=>v.choice).filter(Boolean)}};
  await runtime.close();store.close();store=new Store(app);
  runtime=await new Runtime(store,{piDir:pi,officialPluginsDirectory:join(tmp,'empty')}).init();
  actor=createHostContextV2(runtime,runtime.capabilities.hostEntry,session);
  const reopened=await trade('review',reviewRequest),saved=await trade('plan',{action:'get',plan_id:p.plan_id});
  assert.equal(reopened.review_ref,audit.review_ref);assert.equal(saved.state,final.state);
  evidence.restarted={state:saved.state,review_ref:reopened.review_ref,same_fills:JSON.stringify(reopened.fills)===JSON.stringify(audit.fills)};
  t.diagnostic(JSON.stringify(evidence));
  assert.equal(account.server,'FTMO-Demo');assert.equal(final.state,'expired');assert.equal(sendAttempts,0);
  assert.equal(decisions.filter(x=>['inspect','hold'].includes(x.choice)).length,1,'One valid real model result');
  assert.ok(nativeChecks>=1 && ops.some(op=>op.receipt?.native_ok===true && op.receipt?.native_check_retcode===0),'Expected a successful native shadow check');
  assert.ok(audit.preflights.some(v=>v.native_check_retcode===0 && v.submission_attempted===false));
  assert.ok(audit.model_decisions.some(v=>v.choice==='inspect' || v.choice==='hold'));
  assert.equal(audit.fills.length,0);
  if(process.env.SESAME_SHADOW_RECEIPT)await writeFile(process.env.SESAME_SHADOW_RECEIPT,JSON.stringify(evidence,null,2)+'\n');
});
