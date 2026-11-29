import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Opt-in workstation acceptance. The only broker order operation exercised here
// is order_check. The terminal's existing account and permissions stay in force.
const profile = process.env.SESAME_MT5_CHECK_PROFILE;
const hostRoot = process.env.SESAME_HOST_ROOT, python = process.env.SESAME_QUANT_PYTHON;
const pluginRoot = fileURLToPath(new URL('../../../../', import.meta.url));

test('configured Sesame MT5 account supplies bars, receives a strategy lot intent and checks it natively', {
  skip: !profile || !hostRoot || !python, timeout: 360_000,
}, async t => {
  const load = path => import(pathToFileURL(join(hostRoot, path)));
  const { Store } = await load('modules/agent/store.js'), { Runtime } = await load('modules/agent/runtime.js');
  const { createHostContextV2 } = await load('modules/plugins/host-v2/context.js');
  const tmp = await mkdtemp(join(tmpdir(), 'sesame-mt5-order-check-'));
  const app = join(tmp, 'app'), store = new Store(app);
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
  runtime = await new Runtime(store, { piDir: join(tmp, 'pi'), officialPluginsDirectory: join(tmp, 'empty') }).init();
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const [name, family] of [['workspace', 'api-v1'], ['data-access', 'api-v1'], ['backtrader', 'optional-api-v1'], ['mt5', 'optional-api-v1'], ['portfolio-execution', 'optional-api-v1'], ['strategy-development', 'optional-api-v1']]) {
    const draft = join(workspace, 'draft-' + name);
    await cp(join(pluginRoot, family, 'packages', name), draft, { recursive: true });
    const tested = await runtime.plugins.manager.test(session, { path: draft });
    assert.equal(tested.passed, true, name + ' ' + JSON.stringify(tested.diagnostics));
    const installed = await runtime.plugins.manager.install(session, { path: draft, digest: tested.digest });
    assert.equal(installed.runtime_status, 'ready', name);
    runtime.plugins.activate(session, installed.id);
  }
  const actor = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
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
  const { sourceIdentity } = await import('../../../packages/mt5/backend/contract-mapping.js');
  const span = 300000;
  const end = process.env.SESAME_MT5_CHECK_UNTIL ? Date.parse(process.env.SESAME_MT5_CHECK_UNTIL) : Math.floor(Date.now() / span) * span - span;
  assert.ok(Number.isSafeInteger(end));
  const instrument = { sourceId: sourceIdentity(account.server), instrumentId: symbol };
  const data = await call('data-access#market_read', { source, instrument, title: 'MT5 strategy integration', operation_id: 'mt5-program-bars',
    spec: { timeframe: '5m', priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } },
    range: { from: { basis: 'utc', unixMs: end - 30 * span }, to: { basis: 'utc', unixMs: end } }, include_forming: false, volume_kind: 'tick' });
  assert.ok(data.rowCount >= 23, 'Expected at least 23 observed closed bars; received ' + data.rowCount);
  const strategyId = 'acceptance.mt5_lot_check';
  const manifest = { strategyId, entry: 'check.py:on_event', triggers: ['bar_closed'],
    inputs: { bars: { kind: 'bars', binding: 'primary', symbol, quantityUnit: 'lots' } } };
  // Two-sided fixture guarantees exactly one checkable native intent even in a quiet market.
  const code = [
    'def on_event(ctx, event):', '    if ctx.state.get("checked"): return []',
    '    prices = ctx.data.window("bars", count=21)', '    if not prices.complete: return []',
    '    side = "buy" if prices.rows[-1].close >= prices.rows[0].close else "sell"',
    '    ctx.state["checked"] = True',
    '    return [{"kind":"order_intent", "symbol":' + JSON.stringify(symbol) + ', "side":side, "quantity":"0.01", "quantityUnit":"lots", "orderType":"market"}]',
  ].join('\n');
  await Promise.all([writeFile(join(workspace, 'mt5-program.json'), JSON.stringify(manifest)), writeFile(join(workspace, 'check.py'), code)]);
  const plan = await strategy('plan', { operation_id: 'plan-mt5-check', goal: 'Verify a strategy through the configured broker preflight using observed five-minute bars.', design: { strategyId } });
  const built = await strategy('build', { operation_id: 'build-mt5-check', project_ref: plan.projectRef, manifest_path: 'mt5-program.json', python_path: python });
  const checked = await strategy('verify', { operation_id: 'run-mt5-check', project_ref: built.projectRef, program_fixture: {
    data: data.ref, python_path: python, config: { capital: '10000', commission: '0', slippage: '0', feed: { timeframe: 'minutes', compression: 5 } },
  } });
  const resultRef = checked.assessment.resultRef, native = (await actor.resources.read(resultRef, { part: 'manifest' })).content;
  const [intent] = await rowsOf(checked.assessment.intentsRef);
  assert.ok(intent, 'The strategy needs 21 evidenced closed bars within the bounds of this capture');
  assert.equal(intent.symbol, symbol);
  const fills = (await rowsOf(native.data.find(item => item.id === 'orders').ref)).filter(row => row.status === 'Completed');
  assert.equal(fills.length, 1, 'Expected a native simulated fill');
  const args = { strategy_ref: built.projectRef, result_ref: resultRef, intent_id: intent.intentId, account, mode: 'check' };
  const order = await strategy('order', args);
  assert.equal(order.submissionAttempted, false);
  assert.equal(order.createsOrder, false);
  const retcode = order.receipt.native?.retcode;
  assert.equal(retcode, 0, 'MT5 order_check returned ' + retcode + ' (' + order.status + ')');
  assert.equal(nativeChecks, 1);

  // This program consumes the actual tick in an unaligned timer event. A second
  // registered window deliberately falls outside its time rule and expires.
  const specReceipt = await mt5('python', { server: 'python', tool: 'symbol_info', arguments: { symbol }, command_id: 'strategy-timer-spec-001' });
  const spec = specReceipt.result?.result;
  assert.ok(spec?.name === symbol && Number.isInteger(spec.digits) && spec.digits >= 0 && spec.digits <= 12);
  const tickSize = spec.trade_tick_size || spec.point; assert.ok(tickSize > 0);
  const timerId = 'acceptance.mt5_timed_limit';
  const timerManifest = { ...manifest, strategyId: timerId, entry: 'timer_check.py:on_event', triggers: ['quote', 'timer'] };
  const timerCode = [
    'def on_event(ctx, event):',
    '    if event.kind != "timer" or event.scheduledAt % 1000 != 137 or not ctx.quote: return []',
    '    bid, ask = float(ctx.quote.bid), float(ctx.quote.ask)',
    '    if bid <= 0 or ask < bid: return []',
    '    price = round(int(bid * 0.995 / ' + tickSize + ') * ' + tickSize + ', ' + spec.digits + ')',
    '    return [{"kind":"order_intent","symbol":' + JSON.stringify(symbol) + ',"side":"buy","orderType":"limit","price":str(price),"quantity":"0.01","quantityUnit":"lots"}]',
  ].join('\n');
  await Promise.all([writeFile(join(workspace, 'mt5-live-timer.json'), JSON.stringify(timerManifest)), writeFile(join(workspace, 'timer_check.py'), timerCode)]);
  const timerPlan = await strategy('plan', { operation_id: 'plan-mt5-timer', goal: 'Check one native limit intent when an unaligned timer and current quote meet the rule.', design: { strategyId: timerId } });
  const timerBuild = await strategy('build', { operation_id: 'build-mt5-timer', project_ref: timerPlan.projectRef, manifest_path: 'mt5-live-timer.json', python_path: python });
  const timerVerify = await strategy('verify', { operation_id: 'verify-mt5-timer', project_ref: timerBuild.projectRef, program_fixture: {
    data: data.ref, python_path: python, config: { capital: '10000', commission: '0', slippage: '0', feed: { timeframe: 'minutes', compression: 5 } },
  } });
  async function window(operation, ms, duration) {
    const start = (Math.floor(Date.now() / 1000) + 2) * 1000 + ms, until = start + duration;
    let result = await strategy('live', { action: 'create', operation_id: operation, strategy_ref: timerBuild.projectRef,
      result_ref: timerVerify.assessment.resultRef, start_at: new Date(start).toISOString(), expires_at: new Date(until).toISOString(),
      account, source, instrument, mode: 'check', poll_ms: 1000, timer_interval_ms: 3000, history_bars: 30 });
    for (let n = 0; !['completed', 'expired', 'rejected', 'unknown'].includes(result.status) && Date.now() < until + 20000; n++) {
      await delay(n === 0 ? 200 : 800);
      result = await strategy('live', { action: 'get', plan_id: result.id });
    }
    return result;
  }
  const timed = await window('mt5-online-time-137', 137, 75000);
  const broker = timed.operation?.receipt?.receipt?.broker;
  const diagnostic = { status: timed.status, error: timed.lastError?.code,
    ...(timed.lastError?.code === 'STRATEGY_STEP_FAILED' ? { programError: timed.lastError.message } : {}),
    brokerError: timed.operation?.receipt?.receipt?.error?.code,
    sources: Object.fromEntries(Object.entries(timed.sourceErrors ?? {}).map(([key, err]) => [key, err?.code])), counts: timed.counts };
  assert.equal(timed.status, 'completed', JSON.stringify(diagnostic));
  assert.equal(timed.operation.event.kind, 'timer');
  assert.equal(Date.parse(timed.operation.event.id.slice(6)) % 1000, 137);
  assert.equal(timed.operation.intent.eventId, timed.operation.event.id);
  assert.equal(timed.operation.intent.quantity, '0.01');
  const observedQuote = timed.operation.evidence.quote;
  assert.equal(observedQuote.symbol, symbol);
  assert.ok(Number(observedQuote.bid) > 0 && Number(observedQuote.ask) >= Number(observedQuote.bid));
  assert.ok(observedQuote.sourceTimeMs <= timed.operation.event.at && timed.operation.event.at - observedQuote.sourceTimeMs <= 5000);
  assert.equal(timed.operation.intent.orderType, 'limit'); assert.equal(broker.request.type, 'ORDER_TYPE_BUY_LIMIT');
  assert.equal(broker.native.retcode, 0); assert.equal(broker.nativeTradeMode, 0);
  assert.equal(timed.operation.receipt.submissionAttempted, false); assert.equal(broker.createsOrder, false);
  assert.equal(nativeChecks, 2); assert.equal(sendAttempts, 0);
  const expired = await window('mt5-online-time-537', 537, 9000);
  assert.equal(expired.status, 'expired'); assert.equal(expired.operation, null); assert.equal(expired.counts.dispatches, 0);
  assert.equal(nativeChecks, 2); assert.equal(sendAttempts, 0);
  const summary = { server: account.server, nativeTradeMode: order.receipt.nativeTradeMode, symbol, timeframe: 'M5', bars: data.rowCount, coverage: data.status,
    fromUTC: new Date(end - 30 * span).toISOString(), toUTC: new Date(end).toISOString(), programDigest: built.implementation.program.digest,
    nativeEngine: native.engine, simulatedFills: fills.length, intent: { id: intent.intentId, side: intent.side, lots: intent.quantity },
    nativeStatus: order.status, nativeRetcode: retcode, brokerOrderSubmitted: order.submissionAttempted, checkedAt: new Date().toISOString(),
    online: { status: timed.status, programDigest: timerBuild.implementation.program.digest, event: timed.operation.event,
      scheduledAt: new Date(timed.operation.evidence.scheduledAt).toISOString(), observedQuote,
      lots: timed.operation.intent.quantity, limitPrice: timed.operation.intent.price, nativeOrderType: broker.request.type, nativeRetcode: broker.native.retcode,
      brokerCheckedAt: broker.checkedAt, submissionAttempted: timed.operation.receipt.submissionAttempted,
      expiredWindowStatus: expired.status, expiredWindowDispatches: expired.counts.dispatches, nativeChecks, sendAttempts } };
  if (process.env.SESAME_MT5_CHECK_RECEIPT) await writeFile(process.env.SESAME_MT5_CHECK_RECEIPT, JSON.stringify(summary, null, 2) + '\n');
  t.diagnostic(JSON.stringify(summary));
});
