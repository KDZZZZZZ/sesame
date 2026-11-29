import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { createExecutionAdapter } from '../packages/mt5/backend/execution-adapter.js';
import { sourceIdentity } from '../packages/mt5/backend/contract-mapping.js';
import { delegatedAcceptance } from './active-trading-mcp-fixture.mjs';

test('MT5 program checks use the bound account, server, native lots and only order_check', async () => {
  const account = { accountId: '42', server: 'test-broker', revision: '1' }, symbol = 'EURUSD', calls = [];
  const args = { account, instrument: { sourceId: sourceIdentity(account.server), instrumentId: symbol },
    action: 'market', side: 'buy', quantity: '0.01', quantity_unit: 'lots', operation_id: 'frozen-intent' };
  let retcode = 0;
  const service = createExecutionAdapter({ context: { kind: 'main', sessionId: 'test' } }, { official: {
    settings: () => ({ version: 1, account: { login: account.accountId, server: account.server } }),
    call: async ({ tool, arguments: input }) => {
      calls.push({ tool, input });
      const values = { account_info: { login: 42, server: account.server, trade_mode: 2 },
        symbol_info: { name: symbol, volume_min: 0.01, volume_step: 0.01, volume_max: 100, filling_mode: 2 },
        symbol_info_tick: { bid: 1.12, ask: 1.12001, time_msc: Date.now() }, order_check: { retcode, comment: 'fixture' } };
      assert.ok(Object.hasOwn(values, tool), tool);
      return { status: 'returned', result: { result: values[tool], last_error: [1, 'Success'] } };
    },
  } });
  const accepted = await service.check(args);
  assert.equal(accepted.status, 'validated'); assert.equal(accepted.nativeTradeMode, 2);
  assert.equal(accepted.submissionAttempted, false); assert.equal(accepted.createsOrder, false);
  assert.equal(accepted.request.volume, 0.01); assert.equal(accepted.request.price, 1.12001);
  assert.deepEqual(calls.at(-1).input.validation_guard, { expected_account: account.accountId, expected_server: account.server });
  retcode = 10016;
  const declined = await service.check({ ...args, action: 'limit', limit_price: '1.11' });
  assert.equal(declined.native.retcode, 10016); assert.equal(declined.status, 'rejected'); assert.equal(declined.request.type, 'ORDER_TYPE_BUY_LIMIT');
  for (const overrides of [ { account: { ...account, revision: '2' } }, { instrument: { ...args.instrument, sourceId: 'other-broker' } },
    { quantity: '0.001' }, { quantity_unit: 'shares' }, { action: 'stop' } ]) await assert.rejects(service.check({ ...args, ...overrides }));
  assert.equal(calls.filter(call => call.tool === 'order_check').length, 2);
  assert.equal(calls.filter(call => call.tool === 'order_send').length, 0);
});

const hostRoot = process.env.SESAME_HOST_ROOT, python = process.env.SESAME_QUANT_PYTHON;
test('MT5 market_read → fixed Python strategy → Cerebro → six active-trading tools and one isolated MT5 transport write', {
  skip: !hostRoot || !python, timeout: process.env.SESAME_BOT_ACCEPTANCE_RECEIPT ? 600000 : 360000,
}, async t => {
  const start = Date.UTC(2026, 10, 25, 9), minute = 60000, count = 25;
  const closeTime = start + count * 5 * minute;
  t.mock.timers.enable({ apis: ['Date'], now: closeTime + 500 });
  const hostModule = path => import(pathToFileURL(join(hostRoot, path)));
  const { Runtime } = await hostModule('modules/agent/runtime.js');
  const { Store } = await hostModule('modules/agent/store.js');
  const { createHostContextV2 } = await hostModule('modules/plugins/host-v2/context.js');
  const directory = await mkdtemp(join(tmpdir(), 'sesame-strategy-mt5-'));
  const store = new Store(join(directory, 'store'));
  const bot = process.env.SESAME_BOT_ACCEPTANCE_RECEIPT ? await delegatedAcceptance(hostRoot,directory) : null;
  const options = { piDir: join(directory, 'pi'), officialPluginsDirectory: join(directory, 'empty'),
    ...bot?.options };
  const runtime = await new Runtime(store, options).init();
  t.after(async () => {
    try {
      await bot?.close();
      if (!store.closed) { await runtime.close(); store.close(); }
    } finally {
      if (bot && process.platform==='win32') {
        // Fail on an open ledger at its exact path instead of retrying every ancestor of the temporary directory.
        const ledger=join(directory,'store','plugins','data','sesame','backtrader','execution.sqlite');
        for (const suffix of ['', '-wal', '-shm']) await rm(ledger+suffix,{force:true});
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 8 });
    }
  });
  let session = 'conv_main', workspace = runtime.workspaces.root(session);
  const model = { provider: 'fixture-online', id: 'choice', api: 'fixture', maxTokens: 4096 }, modelInputs = [];
  const modelControl = { hold: null, limited: false };
  if(!bot) runtime.modelRuntime = { getModels: () => [model], getModel: () => model, hasConfiguredAuth: () => true };
  const choiceTransport = { async completeSimple(selected, context) {
    assert.equal(selected.id, model.id);
    const evidence = JSON.parse(context.messages[1].content).inputs[0];
    modelInputs.push(JSON.parse(evidence.files[0].content));
    if (modelControl.hold) await modelControl.hold;
    if (modelControl.limited) throw Object.assign(new Error('private fixture provider detail'), { status: 429, code: 'MODEL_RATE_LIMITED' });
    return { provider: model.provider, model: model.id, stopReason: 'stop', content: [{ type: 'text',
      text: JSON.stringify({ choice: 'pass', reason: 'Current fixture announcement meets the rule', evidence: [evidence.ref] }) }],
      usage: { input: 17, output: 8 } };
  } };
  runtime.sessionModels = bot ? new Proxy(runtime.sessionModels,{get:(obj,k)=>k==='completeSimple'?choiceTransport.completeSimple:Reflect.get(obj,k,obj)}) : choiceTransport;
  for (const [profile, name] of [['api-v1', 'workspace'], ['api-v1', 'data-access'], ['api-v1', 'strategy-authoring'], ['api-v1', 'memory'],
    ...['mt5', 'backtrader', 'active-trading', 'strategy-development'].map(name => ['optional-api-v1', name])]) {
    const installed = runtime.plugins.entries.get(`sesame/${name}`);
    if (!installed) {
      const draft = join(workspace, 'draft-' + name);
      const source=bot && name==='backtrader' && process.env.SESAME_BOT_ARCHIVED_BACKTRADER || new URL(`../../${profile}/packages/${name}/`, import.meta.url);
      await cp(source, draft, { recursive: true });
      const inspected = await runtime.plugins.manager.test(session, { path: draft });
      assert.equal(inspected.passed, true, JSON.stringify(inspected));
      const result = await runtime.plugins.manager.install(session, { path: draft, digest: inspected.digest });
      assert.equal(result.runtime_status, 'ready', JSON.stringify(result.diagnostics));
    }
    runtime.plugins.activate(session, `sesame/${name}`);
  }
  if(bot) {
    session=await bot.start(runtime,store);
    workspace=runtime.workspaces.root(session);
    for(const name of ['workspace','data-access','strategy-authoring','memory','mt5','backtrader','active-trading','strategy-development'])
      runtime.plugins.activate(session,'sesame/'+name);
  }
  const host = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  const call = (tool, input) => {
    const [plugin,name]=tool.split('#');
    if(bot && (['program-plan','conditional-plan','conditional-build','conditional-verify','bind-42','conditional-mt5',
      'activate-plan','disclose-filing','broker-checked-shadow'].includes(input.operation_id) ||
      name==='trade_account')) return bot.invoke(plugin,name,input);
    return invokeValue(host, 'sesame/' + tool, input);
  };
  const entry = runtime.plugins.entry('sesame/mt5'), mt5Host = createHostContextV2(runtime, entry, session);
  const { instance } = await import(pathToFileURL(join(entry.root, 'state.js')));
  const { mt5 } = instance(mt5Host);
  // All market and SDK traffic ends inside this fixture. The installed providers, order logic and native Backtrader remain in use.
  await mt5.monitor?.close();
  const server = 'FTMO-Demo', symbol = 'EURUSD';
  const instrument = { sourceId: sourceIdentity(server), instrumentId: symbol };
  const nativeAccount = { login: '42', server, trade_mode: 0, trade_allowed: true, trade_expert: true,
    balance: 10000, equity: 10000, currency: 'USD', margin_free: 10000 };
  const history = Array.from({ length: count + 1 }, (_, i) => {
    const price = 1 + i / 1000;
    return { time: new Date(start + (120 + 5 * i) * minute).toISOString().slice(0, 19).replace('T', ' '),
      open: price, high: price + 0.0005, low: price - 0.0005, close: price, tick_volume: 10 + i };
  });
  mt5.official.config.account = { login: '42', server }; mt5.official.config.version = 1; mt5.official.config.allow_trading = true;
  mt5.official.config.servers.terminal = { enabled: true, token: 'synthetic-fixture-only', url: 'http://127.0.0.1:1/mcp' };
  mt5.market.read = async method => {
    if (method === 'get_trading_account_info') return { account: nativeAccount, terminal: { server_connected: true } };
    if (method === 'get_marketwatch_symbols') return { symbols: [{ symbol, description: 'Euro/US Dollar', digits: 5 }] };
    if (method === 'get_time_information') return { trade_server_last_known_time: new Date(Date.now() + 120 * minute).toISOString().slice(0, 19) };
    assert.equal(method, 'get_chart_history'); return { history };
  };
  const sends = [], checks = [], tickets = new Map(), pending = [], past = [], deals = [], positions = [];
  mt5.official.catalog = async () => ({ items: [{ server: 'python', tools: [{ name: 'order_send', callable: true, inputSchema: { properties: { execution_guard: {} } } }] }] });
  mt5.official.command = async id => tickets.get(id);
  mt5.official.call = async ({ tool, arguments: args, command_id }) => {
    const received = Date.now(), raw = received + 120 * minute;
    const select = (rows, field = 'ticket') => rows.filter(row =>
      (!args.ticket || row[field] === String(args.ticket)) && (!args.symbol || row.symbol === args.symbol) &&
      (!args.position || row.position_id === String(args.position)));
    const values = { account_info: nativeAccount, terminal_info: { connected: true, trade_allowed: true, tradeapi_disabled: false },
      symbol_info: { name: symbol, volume_min: 0.01, volume_step: 0.01, volume_max: 100, filling_mode: 2, point: 0.00001,
        trade_tick_size: 0.00001, trade_contract_size: 100000, currency_profit: 'USD', currency_base: 'EUR' },
      symbol_info_tick: { bid: 1.12, ask: 1.12001, time_msc: raw }, positions_get: select(positions),
      orders_get: select(pending), history_orders_get: select(past), history_deals_get: select(deals, 'order'), order_calc_margin: 10,
      order_check: { retcode: 0, comment: 'Checked by the local MT5 fixture' }, order_send: { retcode: 10008, order: '1001', deal: '0' } };
    assert.ok(Object.hasOwn(values, tool), tool);
    if (tool === 'order_check') checks.push(args);
    if (tool === 'order_send') {
      assert.equal(nativeAccount.trade_mode, 0);
      assert.equal(args.execution_guard.demo_only, true);
      assert.ok(args.execution_guard.expires_at > Date.now() && args.execution_guard.expires_at <= Date.now() + 5000);
      assert.equal(args.request.action, 'TRADE_ACTION_PENDING');
      assert.equal(args.request.type, 'ORDER_TYPE_BUY_LIMIT');
      assert.equal(args.request.price, 1.11); assert.equal(args.request.volume, 0.01);
      assert.equal(sends.length, 0, 'a single authorized strategy signal must result in one transport write');
      sends.push(args);
      pending.push({ ticket: '1001', symbol, state: 1, type: 2, volume_current: 0.01, volume_initial: 0.01,
        price_open: args.request.price, sl: 0, tp: 0, comment: args.request.comment });
    }
    const quote = { status: 'verified', source: 'mt5/python/symbol_info_tick', basis: 'server-wall', accountId: '42', server,
      ruleId: 'fixture-clock', ruleRevision: 'fixture-clock-1', rawTimeMs: raw, sourceTimeMs: received, offsetMinutes: 120 };
    const response = { status: 'returned', result: { result: values[tool], last_error: [1, 'Success'], ...(tool === 'symbol_info_tick' ? { quote_clock: quote } : {}) } };
    if (tool === 'order_send') tickets.set(command_id, response);
    return response;
  };
  function fillPending() {
    const [entry] = pending.splice(0);
    assert.ok(entry);
    past.push({ ...entry, state: 4, volume_current: 0 });
    deals.push({ ticket: '2001', order: entry.ticket, symbol, type: 0, entry: 0, position_id: '5001', volume: 0.01, price: 1.11,
      time_msc: Date.now(), commission: -0.07, fee: 0, swap: 0, profit: 0 });
    positions.push({ ticket: '5001', identifier: '5001', symbol, type: 0, volume: 0.01, price_open: 1.11, sl: 0, tp: 0 });
  }
  const source = (await host.data.sources({ providerId: 'sesame/mt5#market' })).items[0].ref;
  const data = await call('data-access#market_read', { operation_id: 'sdk-fixture-bars', title: 'Simulated FTMO terminal bars', source, instrument,
    range: { from: { basis: 'utc', unixMs: start }, to: { basis: 'utc', unixMs: start + count * 5 * minute } },
    spec: { timeframe: '5m', priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } }, include_forming: false, volume_kind: 'tick' });
  assert.equal(data.rowCount, count); assert.equal(data.status, 'complete');
  const plan = await call('strategy-development#strategy_development_plan', { operation_id: 'program-plan', goal: 'Test a deterministic MT5 strategy on synthetic terminal data.' });
  await writeFile(join(workspace, 'check-strategy.json'), JSON.stringify({ strategyId: 'test.mt5', entry: 'rules.py:on_event', triggers: ['bar_closed'],
    inputs: { bars: { kind: 'bars', binding: 'primary', primary: true, symbol, quantityUnit: 'lots' } } }));
  await writeFile(join(workspace, 'rules.py'), [
    'def on_event(ctx, event):', '    window = ctx.data.window("bars", count=21)', '    if not window.complete or (ctx.state.get("triggered") and float(window.rows[-1].close) < 1.0239):', '        return []',
    '    if window.rows[-1].close <= max(row.high for row in window.rows[:-1]):', '        return []', '    ctx.state["triggered"] = True',
    '    return [{"kind": "order_intent", "side": "buy", "symbol": "EURUSD", "quantity": "0.01", "orderType": "limit", "price": "1.11"}]',
  ].join('\n'));
  const built = await call('strategy-development#strategy_development_build', { operation_id: 'program-build', project_ref: plan.projectRef, manifest_path: 'check-strategy.json', python_path: python });
  await call('backtrader#backtrader_environment', { action: 'inspect', python_path: python });
  const result = await call('backtrader#backtrader_backtest', { operation_id: 'program-native', title: 'Simulated MT5 market, native match',
    program_ref: built.implementation.program.ref, adapter_digest: built.implementation.program.adapterDigest, data: data.ref,
    config: { capital: '10000', commission: '0.001', slippage: '0', feed: { timeframe: 'minutes', compression: 5 } } });
  assert.equal(result.status, 'completed', JSON.stringify(result.diagnostics));
  async function rows(id) {
    const ref = result.data.find(item => item.id === id).ref;
    const item = await host.resources.read(ref, { part: 'content', entry: 'rows.json', encoding: 'base64' });
    return JSON.parse(Buffer.from(item.content, 'base64'));
  }
  const intents = await rows('intents'); assert.equal(intents.length, 2);
  assert.ok((await rows('orders')).some(order => order.status === 'Completed'));
  const confirmation = { type: 'user_message', id: 'isolated-mt5-risk' };
  store.put('message', { id: confirmation.id, role: 'user', status: 'accepted', created_at: new Date().toISOString(), conversation_id: session,
    content: [{ type: 'text', text: 'Confirm the account 42 demo risk limits in this isolated fixture.' }] });
  const saved = await call('memory#memory_manage', { action: 'save', confirmation_source: confirmation, entry: {
    category: 'trading/risk-rules', title: 'Account 42 demo limits', summary: 'EURUSD only, USD 1500 per order.',
    evidence: 'explicit', scope: { kind: 'global' }, sources: [confirmation], content: JSON.stringify({
      schema: 'sesame.account-risk/1', currency: 'USD', account_id: '42', environment: 'demo', allowed_symbols: [symbol],
      max_order_notional: '1500', max_open_notional: '4000', max_symbol_quantity: '0.03', allow_short: false }) } });
  assert.deepEqual(saved.confirmed_by, confirmation);
  const run = (name, args) => call('active-trading#trade_' + name, args);
  const bound = await run('bind', { action: 'bind', account_id: '42', connection_id: 'mt5', environment: 'demo', operation_id: 'bind-42' });
  const binding = { binding_id: bound.binding_id, binding_revision: bound.binding_revision };
  const account = await run('account', { binding_id: bound.binding_id, symbols: [symbol], max_age_ms: 5000 });
  assert.equal(account.quotes[0].quote.ask, '1.12001');
  const last = intents.at(-1);
  const preview = await run('plan', { ...binding, action:'create',mode:'shadow',operation_id:'preview-observed-backtest',rule:{
    kind:'limit_order',symbol:last.symbol,side:last.side,quantity:{value:last.quantity,unit:'lot'},limit_price:{value:last.price,currency:'USD'}}});
  assert.equal((await run('plan',{action:'validate',plan_id:preview.plan_id,expected_revision:preview.revision})).validation.valid,true);
  assert.equal(sends.length,0);
  const toggle=enabled=>store.setAutoTradingPolicy(session,{enabled});
  const outcome=await exercisePlan({ t, runtime, workspace, call, run, data, source, binding, instrument, model, modelInputs, modelControl, checks, sends, fillPending, toggle, delegated:!!bot });
  if(bot) {
    const live=await bot.invoke('active-trading','trade_status',{binding_id:binding.binding_id,order_ref:outcome.order.order_ref,reconcile:true});
    const summary=await bot.invoke('active-trading','trade_review',{binding_id:binding.binding_id,receipt_id:live.receipt_id});
    assert.equal(live.receipt_id,outcome.order.receipt_id);assert.equal(summary.fills[0].fill_id,'2001');
    assert.equal(sends.length,1);
    const receipt=await bot.finish({project:outcome.project,backtest:outcome.backtest,summary,session,
      receipt:live,plan:outcome.plan,deadline:outcome.plan.expires_at,shadow:outcome.shadow,receivedAt:Date.now(),restart:async()=>{
        assert.equal(store.closed,true);
        t.mock.timers.setTime(Date.now()+86400000);
        const {startServer}=await hostModule('modules/agent/server.js');
        return startServer({port:0,dataDir:join(directory,'store'),runtimeOptions:options});
      }});
    assert.equal(receipt.restart.same_result_digest,true);
  }
});

async function exercisePlan({ t, runtime, workspace, call, run, data, source, binding, instrument, model, modelInputs, modelControl, checks, sends, fillPending, toggle, delegated }) {
  const iso = value => new Date(value).toISOString(), origin = Date.now();
  const decision = input => call('strategy-authoring#strategy_decision', input);
  const allModels = (await decision({ action: 'models' })).models;
  const selected = allModels.find(row => row.provider === model.provider && row.id === model.id);
  assert.ok(selected?.configurationDigest);
  function evidence(name, rows) {
    const provenance = { kind: 'observed', references: [], coverage: { complete: true,
      from: iso(origin - 86400000), to: iso(origin + 86400000), gaps: [] } };
    return runtime.contractArtifacts.publish({ id: 'fixture/online-filings', version: '1.0.0', digest: 'sha256:' + 'b'.repeat(64) }, {
      operationId: 'fixture-news-' + name, manifest: { kind: 'data', schemaVersion: '1.0.0', provenance,
        content: { format: 'json-rows', path: 'rows.json', rowCount: rows.length, columns: Object.keys(rows[0]), provenance },
        dependencies: [], blobs: [{ path: 'rows.json', mediaType: 'application/json', ...runtime.contractArtifacts.blob(JSON.stringify(rows)) }] },
    });
  }
  const holding = { id: 'initial', eventTime: iso(origin - 5000), availableAt: iso(origin - 5000), headline: 'No announcement' };
  const initial = evidence('initial', [holding]);
  const released = evidence('release', [holding,
    { id: 'published', eventTime: iso(origin - 500), availableAt: iso(origin + 1000), headline: 'CURRENT-FIXTURE-FILING' },
    { id: 'later', eventTime: iso(origin - 500), availableAt: iso(origin + 3600000), headline: 'FUTURE-FIXTURE-SENTINEL' }]);
  const manifest = { strategyId: 'test.conditional_mt5', entry: 'conditional.py:on_event',
    inputs: { bars: { kind: 'bars', binding: 'primary', symbol: 'EURUSD', timeframe: '5m', quantityUnit: 'lots' }, news: { kind: 'semantic_events' } },
    triggers: ['timer', 'quote', 'semantic_event', 'model_result'],
    modelBindings: { fixture: selected }, modelNodes: { gate: { modelBinding: 'fixture', promptFile: 'choice.md', choices: ['pass', 'wait'],
      fallbackChoice: 'wait', feedback: 'account', timeoutMs: 30000, ttlMs: 60000 } } };
  const program = [
    'from datetime import timedelta', 'def on_event(ctx, event):',
    '    if event.kind == "timer": ctx.state["open"] = True',
    '    if not ctx.state.get("open") or ctx.state.get("sent"): return []',
    '    if not ctx.quote or float(ctx.quote.ask) - float(ctx.quote.bid) >= 0.0002: return []',
    '    if event.kind == "model_result":',
    '        if event.usable and event.choice == "pass":',
    '            ctx.state["sent"] = True',
    '            return [{"kind":"order_intent","id":"entry","symbol":"EURUSD","side":"buy","quantity":"0.01","quantityUnit":"lots","orderType":"limit","price":"1.11"}]',
    '        return []', '    news = ctx.semantic.window("news", since=ctx.clock.as_of - timedelta(minutes=5))',
    '    if news.complete and any(row.headline == "CURRENT-FIXTURE-FILING" for row in news.rows) and not ctx.state.get("asked"):',
    '        ctx.state["asked"] = True', '        ctx.model.choose("gate", inputs=[news.ref, ctx.quote.ref], decision_id="once")', '    return []',
  ].join('\n');
  await Promise.all([writeFile(join(workspace, 'conditional.json'), JSON.stringify(manifest)),
    writeFile(join(workspace, 'conditional.py'), program), writeFile(join(workspace, 'choice.md'), 'Choose pass or wait from the published evidence only.')]);
  const research = await call('strategy-development#strategy_development_plan', { operation_id: 'conditional-plan', goal: 'Verify a timed conditional demo strategy' });
  const built = await call('strategy-development#strategy_development_build', { project_ref: research.projectRef,
    operation_id: 'conditional-build', manifest_path: 'conditional.json', python_path: python });
  const verified = await call('strategy-development#strategy_development_verify', { operation_id: 'conditional-verify', project_ref: built.projectRef,
    program_fixture: { data: data.ref, program_inputs: { news: initial }, python_path: python,
      config: { capital: '10000', commission: '0', slippage: '0', feed: { timeframe: 'minutes', compression: 5 } } } });
  assert.equal(verified.assessment.status, 'observed', JSON.stringify(verified.assessment));
  const common = { ...binding, strategy_ref: built.projectRef, result_ref: verified.assessment.resultRef, instrument, source,
    max_model_requests: 1, history_bars: 20, poll_ms: 1000, timer_interval_ms: 1000 };
  const plan = args => run('plan', args);
  const status = id => run('status', { binding_id: binding.binding_id, plan_id: id });
  async function until(id, expected, label) {
    const deadline = performance.now() + 35000;
    let record;
    do {
      record = await plan({ action: 'get', plan_id: id });
      if (await expected(record)) return record;
      if (record.state === 'expired' || record.state === 'stopped') break;
      t.mock.timers.setTime(Date.now() + 75);
      await wait(70);
    } while (performance.now() < deadline);
    const review = await run('review', { binding_id: binding.binding_id, plan_id: id });
    assert.fail(label + ': ' + JSON.stringify({ state: record.state, processed: record.processed, last: record.last_event,
      error: record.last_error, events: review.plan_events.slice(-8).map(e => [e.type,e.state,e.code]),
      orders: (await status(id)).orders, checks: checks.length, sends: sends.length, models: modelInputs.length }));
  }
  const create = { ...common, action: 'create', operation_id: 'conditional-mt5', mode: 'authorized', program_inputs: { news: released },
    scope: { symbols: ['EURUSD'], sides: ['buy'], actions: ['submit','cancel'], max_quantity: '0.01', max_notional: '1500',
      currency: 'USD', max_entries: 2, protection: 'none' },
    start_at: iso(Date.now()), expires_at: iso(Date.now() + 120000) };
  const draft = await plan(create);
  let persistedOrder;
  const key = { plan_id: draft.plan_id, expected_revision: draft.revision };
  assert.equal((await plan(create)).plan_id, draft.plan_id);
  assert.equal((await plan({ action: 'validate', ...key })).validation.valid, true);
  toggle(false);
  await assert.rejects(plan({ action: 'activate', ...key, operation_id: 'switch-off' }), { code: 'AUTO_TRADING_DISABLED' });
  toggle(true);
  let release;
  modelControl.hold = new Promise(resolve => { release = resolve; });
  try {
    const active = await plan({ action: 'activate', ...key, operation_id: 'activate-plan' });
    const input = { plan_id: active.plan_id, expected_revision: active.revision, operation_id: 'disclose-filing',
      event_id: 'published-filing', occurred_at: iso(Date.now()), source_ref: released, payload: { filing: 'published' } };
    const event = await run('event', input);
    assert.equal(event.state, 'accepted');
    assert.deepEqual(await run('event', input), event);
    assert.equal((await run('event', { ...input, operation_id: 'duplicate-filing' })).state, 'duplicate');
    const waiting = await until(active.plan_id, () => modelInputs.length === 1, 'awaiting model request');
    const prompt = JSON.stringify(modelInputs[0]);
    assert.ok(prompt.includes('CURRENT-FIXTURE-FILING')); assert.ok(!prompt.includes('FUTURE-FIXTURE-SENTINEL'));
    await until(active.plan_id, record => record.processed > waiting.processed && record.last_event?.startsWith('quote:'), 'quotes must progress during a delayed model request');
    assert.equal(sends.length, 0);
    release(); modelControl.hold = null;
    await until(active.plan_id, async () => (await status(active.plan_id)).orders.some(o => o.state === 'working'), 'waiting for correlated broker ticket');
    const { orders: [working, ...extra] } = await status(active.plan_id);
    assert.equal(extra.length, 0); assert.equal(working.broker_order_ref, '1001');
    assert.equal(working.filled_qty, '0'); assert.equal(working.working_qty, '0.01');
    fillPending();
    const completed = await run('status', { binding_id: binding.binding_id, order_ref: working.order_ref, reconcile: true });
    persistedOrder=completed;
    assert.equal(completed.state, 'filled'); assert.equal(completed.filled_qty, '0.01');
    const review = await run('review', { binding_id: binding.binding_id, plan_id: active.plan_id });
    assert.equal(review.fills.length, 1); assert.equal(review.fills[0].fill_id, '2001');
    assert.equal(review.fees_by_currency.USD, '-0.07');
    for (const kind of ['quote', 'timer', 'semantic_event', 'model_result']) assert.ok(review.plan_events.some(e => e.type === kind && e.state === 'processed'), kind);
    assert.equal((await run('status', { binding_id: binding.binding_id, order_ref: working.order_ref, reconcile: true })).receipt_id, completed.receipt_id);
    assert.equal(sends.length, 1); assert.equal(modelInputs.length, 1);
    await plan({ action: 'stop', plan_id: active.plan_id, expected_revision: active.revision, operation_id: 'stop-fulfilled' });
  } finally { release(); modelControl.hold = null; }
  const expiry = Date.now() + 10000;
  const empty = await plan({ ...common, action: 'create', operation_id: 'missing-condition', mode: 'shadow', program_inputs: { news: initial },
    start_at: iso(Date.now()), expires_at: iso(expiry) });
  await plan({ action: 'activate', plan_id: empty.plan_id, expected_revision: empty.revision, operation_id: 'watch-empty' });
  await until(empty.plan_id, row => row.processed > 0, 'starting shadow observation');
  t.mock.timers.setTime(expiry + 1);
  await until(empty.plan_id, row => row.state === 'expired', 'expiring an unmet condition');
  assert.deepEqual((await status(empty.plan_id)).orders, []);
  assert.equal(sends.length, 1); assert.equal(modelInputs.length, 1);

  const shadowEvidence={expired_without_order:true,expired_plan_id:empty.plan_id,expired_at_utc:iso(expiry)};
  if(delegated){
    const before=checks.length;
    const follower=await plan({...common,action:'create',operation_id:'broker-checked-shadow',mode:'shadow',program_inputs:{news:released},
      start_at:iso(Date.now()),expires_at:iso(Date.now()+90000)});
    const tracking=await plan({action:'activate',plan_id:follower.plan_id,expected_revision:follower.revision,operation_id:'observe-same-build'});
    let preflight;
    await until(tracking.plan_id,async()=>{
      if(checks.length<=before)return false;
      const review=await run('review',{binding_id:binding.binding_id,plan_id:tracking.plan_id});
      preflight=review.preflights.find(p=>p.native_ok===true && p.submission_attempted===false);
      return !!preflight;
    },'confirming the native preflight for the same frozen strategy in shadow mode');
    assert.deepEqual(follower.strategy_ref,draft.strategy_ref);assert.deepEqual(follower.result_ref,draft.result_ref);
    assert.equal(preflight.native_check_retcode,0);assert.equal(sends.length,1);
    Object.assign(shadowEvidence,{plan_id:follower.plan_id,matching_strategy_digest:follower.strategy_ref.digest,
      matching_backtest_digest:follower.result_ref.digest,state:preflight.state,native_check_retcode:preflight.native_check_retcode,submission_attempted:false});
    await plan({action:'stop',plan_id:follower.plan_id,expected_revision:tracking.revision,operation_id:'finish-shadow'});
  }
  const rateLimitedCount=modelInputs.length+1;
  modelControl.limited = true;
  const limited = await plan({ ...common, action: 'create', operation_id: 'limited-provider', mode: 'shadow',
    program_inputs: { news: released }, start_at: iso(Date.now()), expires_at: iso(Date.now() + 90000) });
  const observed = await plan({ action: 'activate', plan_id: limited.plan_id, expected_revision: limited.revision, operation_id: 'watch-provider' });
  const rejected = await until(limited.plan_id, async () => {
    if (modelInputs.length < rateLimitedCount) return false;
    const review = await run('review', { binding_id: binding.binding_id, plan_id: limited.plan_id });
    return review.plan_events.some(e => e.type === 'model_result' && e.state === 'processed' && e.evidence?.model?.choice === null);
  }, 'processing an upstream rate limit');
  const { providers: [budget] } = await decision({ action: 'limits', provider: model.provider });
  assert.ok(budget.effectiveRequestsPerMinute < budget.requestsPerMinute);
  assert.equal(budget.paced, true);
  await until(limited.plan_id, row => row.processed > rejected.processed && row.last_event?.startsWith('quote:'), 'resuming quotes after provider pressure');
  assert.deepEqual((await status(limited.plan_id)).orders, []);
  assert.equal(sends.length, 1); assert.equal(modelInputs.length, rateLimitedCount);
  await plan({ action: 'pause', plan_id: limited.plan_id, expected_revision: observed.revision, operation_id: 'end-rate-test' });
  return {order:persistedOrder,plan:draft,project:built.projectRef,backtest:verified.assessment.resultRef,shadow:shadowEvidence};
}
