import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '@sesame/plugin-sdk/protocol';
import { Value } from '@sesame/plugin-sdk/schema/value';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { executeOnlineOrder, recoverOnlineOrder, onlineOrderId } from '../retired/strategy-development-online/online-orders.js';
import { onlineOrder } from '../packages/portfolio-execution/online-order.js';
import { closeRecords, records } from '../packages/portfolio-execution/records.js';
import { createExecutionAdapter } from '../packages/mt5/backend/execution-adapter.js';
import { sourceIdentity } from '../packages/mt5/backend/contract-mapping.js';
import { declaredPlugins, manifests } from './portfolio-adapter-fixture.mjs';

const runner = 'sesame/strategy-development#online_strategy_run', portfolio = 'sesame/portfolio-execution#portfolio_online_order';
const account = { accountId: '42', server: 'FTMO-Demo', revision: '1' };
const instrument = { sourceId: sourceIdentity(account.server), instrumentId: 'EURUSD' };
const owner = 'conv_owner', programDigest = digest('fixed strategy'), now = Date.UTC(2026, 10, 25, 12, 3, 14, 125);
const auth = { userAuthorized: true, side: 'buy', maxLots: '0.02', priceLimit: '1.15', orderTypes: ['limit', 'market'] };
const portfolioSchema = readPackageDirectory(new URL('../packages/portfolio-execution/', import.meta.url)).capabilities.capabilities
  .find(cap => cap.id === 'portfolio_online_order');

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const root = mkdtempSync(join(tmpdir(), 'sesame-online-orders-'));
  const state = { nativeMode: 0, ask: 1.12, age: 100, allow: true, sends: [], checks: [], lookups: [], reads: [], commands: new Map() };
  const official = {
    settings: () => ({ version: 1, account: { login: '42', server: account.server }, allow_trading: state.allow }),
    catalog: () => ({ items: [{ server: 'python', tools: [{ name: 'order_send', callable: state.allow, inputSchema: { properties: { execution_guard: {} } } }] }] }),
    async call(req, session) {
      const { tool, arguments: input } = req, at = Date.now() - state.age;
      const values = {
        account_info: { login: state.nativeLogin ?? '42', server: account.server, trade_mode: state.nativeMode, trade_allowed: true, trade_expert: true },
        terminal_info: { connected: true, trade_allowed: true, tradeapi_disabled: false },
        symbol_info: { name: 'EURUSD', point: 0.00001, volume_min: 0.01, volume_step: 0.01, volume_max: 100, filling_mode: 2 },
        symbol_info_tick: { time_msc: at, bid: state.ask - 0.0001, ask: state.ask }, orders_get: state.activeOrders ?? [], positions_get: [],
        order_check: { retcode: 0 }, history_orders_get: state.historyOrders ?? [], history_deals_get: state.deals ?? [],
      };
      state.reads.push({ tool, input });
      state.beforeRead?.(tool);
      if (tool === 'order_send') {
        assert.equal(session, owner);
        assert.equal(state.nativeMode, 0);
        assert.equal(input.execution_guard.demo_only, true);
        state.sends.push(req);
        const result = { status: 'returned', result: { result: { retcode: 10008, order: '12345', deal: '0' } } };
        state.commands.set(req.command_id, result);
        if (state.lostReply) throw new Error('Simulated response loss after native acceptance');
        return result;
      }
      assert.ok(Object.hasOwn(values, tool), 'Only the fixture SDK may answer ' + tool);
      const clock = { status: 'verified', source: 'mt5/python/symbol_info_tick', accountId: '42', server: account.server,
        rawTimeMs: at, sourceTimeMs: at, basis: 'utc', offsetMinutes: 0, ruleId: 'test', ruleRevision: 'test-1' };
      if (tool === 'order_check') {
        state.checks.push(input); assert.equal(session, owner);
        const result = { id: req.command_id, server: 'python', tool, conversation_id: session, status: 'returned',
          result: { result: values[tool], validation_evidence: { nativeTradeMode: 0, checkedAt: Date.now(), request: input.request,
            clock, rawTimeMs: at, bid: state.ask - 0.0001, ask: state.ask, price: input.request.price } } };
        state.commands.set(req.command_id, result);
        if (state.lostCheckReply) throw Error('Simulated interruption after the terminal checked the order');
        return result;
      }
      return { status: 'returned', result: { result: values[tool], ...(tool === 'symbol_info_tick' ? { quote_clock: clock } : {}) } };
    },
    command(id, session) {
      state.lookups.push({ id, session });
      assert.equal(session, owner);
      if (state.missingCommand && !state.commands.has(id)) throw Object.assign(new Error('Original command not retained'), { code: 'NOT_FOUND' });
      return state.commands.get(id) ?? { status: 'outcome_unknown' };
    },
  };
  const newWorkflow = (name = 'a') => {
    const context = { kind: 'subagent', sessionId: 'child_' + name, runId: 'run_' + name, ownerSessionId: owner, storageRoot: root };
    function proof(frames) {
      const chain = frames.map(capabilityId => ({ capabilityId, pluginId: capabilityId.split('#')[0] }));
      return { provenance: { caller: { ...chain.at(-2), sessionId: context.sessionId, runId: context.runId },
        workflow: { sessionId: context.sessionId, ownerSessionId: owner, runId: context.runId }, chain } };
    }
    const port = { context, plugins: { read: declaredPlugins() }, capabilities: {} };
    const adapter = createExecutionAdapter({ context }, { official });
    const native = async (id, args, opts, viaPortfolio) => {
      const name = id.split('#').at(-1), declaration = manifests.mt5.capabilities.find(row => row.id === name);
      assert.equal(Value.Check(declaration.inputSchema, args), true, 'MT5 input schema ' + name);
      const value = await adapter[name.replace('mt5_execution_', '')](args, opts.signal, proof(viaPortfolio ? [runner, portfolio, id] : [runner, id]));
      if (name === 'mt5_execution_recover') assert.equal(Value.Check(declaration.outputSchema, value), true, 'MT5 output schema ' + name);
      return value;
    };
    port.capabilities.invoke = async (id, args, opts = {}) => ({ type: 'result', value: await native(id, args, opts, true) });
    const strategy = { context, capabilities: { async invoke(id, args, opts = {}) {
      assert.equal(id, portfolio);
      assert.equal(Value.Check(portfolioSchema.inputSchema, args), true);
      const value = await onlineOrder(port, args, opts.signal, proof([runner, portfolio]));
      assert.equal(Value.Check(portfolioSchema.outputSchema, value), true);
      return { type: 'result', value };
    } } };
    return { port, strategy, proof, adapter, readQuote: (args = {}) => native('sesame/mt5#mt5_execution_snapshot',
      { symbol: 'EURUSD', expected_account: account, online_observation: true, ...args }, {}, false) };
  };
  const initial = newWorkflow();
  t.after(() => { closeRecords(initial.port); rmSync(root, { recursive: true, force: true }); });
  return { ...initial, state, newWorkflow };
}

function decision(id, kind = 'timer', mode = 'check') {
  const event = { id: kind + '-' + id, kind, at: now - 4000, payload: {} };
  const plan = { id, ownerSessionId: owner, spec: { account, instrument, programDigest, mode,
    startAt: now - 600000, expiresAt: now + 120000, authorization: { ...auth } } };
  const intent = { kind: 'order_intent', programDigest, eventId: event.id, asOf: new Date(event.at).toISOString(),
    symbol: 'EURUSD', side: 'buy', quantity: '0.01', quantityUnit: 'lots', orderType: 'limit', price: '1.10' };
  return { plan, op: { id: onlineOrderId(owner, id), event, intent, expiresAt: plan.spec.expiresAt } };
}

test('each event can reach native order_check at its original time without an M5 bar; check receipts survive a new controller', async t => {
  const f = fixture(t);
  for (const kind of ['timer', 'quote', 'model_result', 'semantic_event', 'bar_closed', 'data_update', 'order_update']) {
    const { plan, op } = decision(kind, kind);
    const checked = await executeOnlineOrder(f.strategy, plan, op);
    assert.equal(checked.status, 'validated', JSON.stringify(checked));
    assert.deepEqual(checked.receipt.broker.account, account);
    assert.equal(checked.submissionAttempted, false);
    assert.equal(f.state.checks.at(-1).validation_guard.online.expires_at, op.event.at + 60000);
    assert.equal(f.state.checks.at(-1).validation_guard.online.price_limit, auth.priceLimit);
    closeRecords(f.port);
    assert.deepEqual(await recoverOnlineOrder(f.newWorkflow('b').strategy, plan, op), checked);
  }
  assert.equal(f.state.checks.length, 7); assert.equal(f.state.sends.length, 0);
});

test('timer demo order is capped by the earlier plan expiry and journals one broker command for the original owner', async t => {
  const f = fixture(t), { plan, op } = decision('single', 'timer', 'demo_submit');
  plan.spec.expiresAt = op.expiresAt = now + 5000;
  const concurrent = await Promise.all([executeOnlineOrder(f.strategy, plan, op), executeOnlineOrder(f.newWorkflow('race').strategy, plan, op)]);
  const receipt = concurrent.find(value => value.status === 'submitted');
  assert.ok(receipt, JSON.stringify(concurrent)); assert.equal(receipt.submissionAttempted, true);
  assert.equal(receipt.receipt.broker.conversationId, owner);
  assert.equal(receipt.receipt.broker.timeframe, null); assert.equal(receipt.receipt.broker.strategyEvent.at, op.event.at);
  const native = f.state.sends[0];
  assert.equal(native.arguments.execution_guard.expires_at, plan.spec.expiresAt);
  assert.deepEqual(native.arguments.execution_guard.expected_positions, []);
  assert.equal(native.arguments.request.type, 'ORDER_TYPE_BUY_LIMIT');
  assert.equal(native.arguments.request.volume, 0.01); assert.equal(native.arguments.request.price, 1.1);
  const otherEvent = { ...op, event: { ...op.event, id: 'second-trigger', kind: 'quote' },
    intent: { ...op.intent, eventId: 'second-trigger' } };
  await assert.rejects(executeOnlineOrder(f.strategy, plan, otherEvent), { code: 'IDEMPOTENCY_CONFLICT' });
  closeRecords(f.port);
  t.mock.timers.setTime(now + 90000);
  const recovered = await recoverOnlineOrder(f.newWorkflow('restart').strategy, plan, op);
  assert.equal(recovered.status, 'submitted'); assert.deepEqual(f.state.lookups, [{ id: native.command_id, session: owner }]);
  assert.equal(f.state.sends.length, 1);
});

test('price, fixed account, original event, quantity and explicit authority fail closed before dispatch', async t => {
  const f = fixture(t);
  for (const [id, change, code] of [
    ['side', ({ op }) => { op.intent.side = 'sell'; }, 'FORBIDDEN'],
    ['size', ({ op }) => { op.intent.quantity = '0.03'; }, 'FORBIDDEN'],
    ['auth', ({ plan }) => { plan.spec.authorization.userAuthorized = false; }, 'FORBIDDEN'],
    ['symbol', ({ op }) => { op.intent.symbol = 'GBPUSD'; }, 'SOURCE_DATA_INVALID'],
    ['digest', ({ op }) => { op.intent.programDigest = digest('other'); }, 'SOURCE_DATA_INVALID'],
    ['event', ({ op }) => { op.intent.eventId = 'other-event'; }, 'SOURCE_DATA_INVALID'],
    ['window', ({ plan }) => { plan.spec.startAt = now; }, 'SIGNAL_EXPIRED'],
    ['limit', ({ op }) => { op.intent.price = '2.1'; }, 'PRICE_LIMIT'],
  ]) {
    const d = decision(id, 'model_result', 'demo_submit'); change(d);
    const result = await executeOnlineOrder(f.strategy, d.plan, d.op);
    assert.equal(result.status, 'rejected'); assert.equal(result.submissionAttempted, false); assert.equal(result.error.code, code);
  }
  for (const [id, configure, code] of [
    ['fresh-price', () => { f.state.ask = 1.16; }, 'PRICE_LIMIT'],
    ['sell-price', d => { d.plan.spec.authorization = { ...auth, side: 'sell', priceLimit: '1.10' };
      d.op.intent.side = 'sell'; d.op.intent.price = '1.30'; f.state.ask = 1.05; }, 'PRICE_LIMIT'],
    ['old-tick', () => { f.state.age = 5200; }, 'STALE_QUOTE'],
    ['real', () => { f.state.nativeMode = 2; }, 'DEMO_ACCOUNT_REQUIRED'],
    ['account', d => { d.plan.spec.account = { ...account, revision: '2' }; }, 'ACCOUNT_MISMATCH'],
    ['source', d => { d.plan.spec.instrument = { ...instrument, sourceId: 'another-feed' }; }, 'ACCOUNT_MISMATCH'],
  ]) {
    f.state.ask = 1.12; f.state.age = 100; f.state.nativeMode = 0;
    const d = decision(id, 'semantic_event'); configure(d);
    const result = await executeOnlineOrder(f.strategy, d.plan, d.op);
    assert.equal(result.status, 'rejected'); assert.equal(result.receipt.error.code, code, id);
  }
  assert.equal(f.state.checks.length, 0); assert.equal(f.state.sends.length, 0);
});

test('lost native response recovers the original accepted order after restart, absence never starts a new order', async t => {
  const f = fixture(t), { plan, op } = decision('lost', 'quote', 'demo_submit');
  f.state.lostReply = true; op.intent.orderType = 'market'; delete op.intent.price;
  const unknown = await executeOnlineOrder(f.strategy, plan, op);
  assert.equal(unknown.status, 'outcome_unknown');
  assert.equal(f.state.sends.length, 1); assert.equal(f.state.sends[0].arguments.request.type, 'ORDER_TYPE_BUY');
  closeRecords(f.port);
  const next = f.newWorkflow('resumed');
  const restored = await recoverOnlineOrder(next.strategy, plan, op);
  assert.equal(restored.status, 'submitted'); assert.equal(restored.submissionAttempted, true); assert.equal(f.state.lookups[0].id, f.state.sends[0].command_id);
  const absent = decision('before-broker', 'timer', 'demo_submit');
  const missing = await recoverOnlineOrder(next.strategy, absent.plan, absent.op);
  assert.equal(missing.status, 'outcome_unknown'); assert.equal(missing.error.code, 'NOT_FOUND');
  assert.equal(f.state.sends.length, 1);
  assert.equal(records(next.port).get('online_operations', absent.op.id, true), undefined);
});

test('a lost native preflight receipt uses the original read-only command across workflow restart and expiry', async t => {
  const f = fixture(t), { plan, op } = decision('lost-check', 'semantic_event');
  f.state.lostCheckReply = true;
  const unknown = await executeOnlineOrder(f.strategy, plan, op);
  assert.equal(unknown.status, 'outcome_unknown'); assert.equal(unknown.submissionAttempted, false);
  assert.equal(f.state.checks.length, 1);
  closeRecords(f.port); t.mock.timers.setTime(now + 450000);
  const restored = await recoverOnlineOrder(f.newWorkflow('resume-check').strategy, plan, op);
  assert.equal(restored.status, 'validated'); assert.equal(restored.submissionAttempted, false);
  assert.equal(restored.receipt.broker.native.retcode, 0); assert.equal(restored.receipt.broker.checkedAt, now);
  assert.deepEqual(f.state.lookups, [{ id: restored.receipt.broker.nativeCommandId, session: owner }]);
  assert.equal(f.state.checks.length, 1); assert.equal(f.state.sends.length, 0);
});

test('only uniquely attributed final MT5 pending history resolves an original lost submission', async t => {
  const cases = [
    ['cancelled without a ticket', 'order_cancelled', 2],
    ['expired with native ticket', 'order_expired', 6],
    ['rejected with native command missing', 'rejected', 5],
    ['partial fill then cancel', 'partially_filled', 2],
    ['all lots accounted for by exact deals', 'execution_observed', 4],
    ['filled history without its deals', 'outcome_unknown', 4],
    ['ambiguous order tickets', 'outcome_unknown', 2],
    ['wrong symbol', 'outcome_unknown', 2],
    ['wrong side', 'outcome_unknown', 2],
    ['wrong size', 'outcome_unknown', 2],
    ['wrong limit price', 'outcome_unknown', 2],
    ['wrong comment', 'outcome_unknown', 2],
    ['missing partial fill', 'outcome_unknown', 6],
    ['fill exceeds balance', 'outcome_unknown', 6],
    ['duplicates in deal history', 'outcome_unknown', 2],
    ['active order conflicts with closed history', 'outcome_unknown', 2],
    ['native refusal conflicts with historical cancel', 'outcome_unknown', 2],
    ['accepted order conflicts with historical rejection', 'outcome_unknown', 5],
    ['partial receipt conflicts with all lots unfilled', 'outcome_unknown', 6],
    ['account changes during history read', 'outcome_unknown', 2],
  ];
  for (const [name, status, nativeState] of cases) await t.test(name, async t => {
    const f = fixture(t), { plan, op } = decision('historical-' + nativeState, 'timer', 'demo_submit');
    op.intent.quantity = '0.02'; f.state.lostReply = true;
    assert.equal((await executeOnlineOrder(f.strategy, plan, op)).status, 'outcome_unknown');
    const native = f.state.sends[0], ticket = '9007199254740993', position = '9007199254740995';
    const known = name === 'expired with native ticket';
    f.state.commands.set(native.command_id, known
      ? { status: 'returned', result: { result: { retcode: 10012, order: ticket } } } : { status: 'unknown' });
    if (name.startsWith('native refusal')) f.state.commands.set(native.command_id, { status: 'failed', result: { submission_attempted: false } });
    if (name.startsWith('accepted order conflicts')) f.state.commands.set(native.command_id, { status: 'returned', result: { result: { retcode: 10008 } } });
    if (name.startsWith('partial receipt')) f.state.commands.set(native.command_id, { status: 'returned', result: { result: { retcode: 10010 } } });
    if (name.includes('command missing')) { f.state.commands.clear(); f.state.missingCommand = true; }
    const row = { ticket, state: nativeState, type: 2, symbol: 'EURUSD', comment: native.arguments.request.comment,
      price_open: 1.1, volume_initial: 0.02, volume_current: 0.02, position_id: '0', time_done_msc: now + 1000 };
    f.state.historyOrders = [row];
    if (name.startsWith('ambiguous')) f.state.historyOrders.push({ ...row, ticket: '777' });
    if (name === 'wrong symbol') row.symbol = 'GBPUSD';
    if (name === 'wrong side') row.type = 3;
    if (name === 'wrong size') row.volume_initial = 0.03;
    if (name === 'wrong limit price') row.price_open = 1.11;
    if (name === 'wrong comment' || known) row.comment = 'broker-rewritten';
    if (name === 'active order conflicts with closed history') f.state.activeOrders = [{ ...row, state: 1 }];
    if (nativeState === 4) {
      row.volume_current = 0; row.position_id = position;
      if (name.startsWith('all lots')) f.state.deals = [{ ticket: '317', order: ticket, position_id: position, symbol: 'EURUSD', type: 0, volume: 0.02 }];
    }
    if (['partial fill then cancel', 'missing partial fill', 'fill exceeds balance', 'duplicates in deal history'].includes(name)) {
      row.volume_current = 0.01; row.position_id = position;
      const fill = { ticket: '9007199254740997', order: ticket, position_id: position, symbol: 'EURUSD', comment: 'broker-rewritten', type: 0, volume: 0.01 };
      f.state.deals = name === 'missing partial fill' ? [] : name === 'duplicates in deal history' ? [fill, fill] : [fill];
      if (name === 'fill exceeds balance') fill.volume = 0.02;
    }
    closeRecords(f.port); t.mock.timers.setTime(now + 90000);
    const next = f.newWorkflow('recovered');
    if (name === 'account changes during history read') {
      f.state.beforeRead = method => { if (method === 'history_orders_get') f.state.nativeLogin = 'other'; };
      await assert.rejects(recoverOnlineOrder(next.strategy, plan, op), { code: 'ACCOUNT_MISMATCH' });
      assert.equal(records(next.port).get('commands', op.id).status, 'outcome_unknown');
      assert.equal(f.state.sends.length, 1);
      return;
    }
    const out = await recoverOnlineOrder(next.strategy, plan, op);
    assert.equal(out.status, status);
    assert.equal(f.state.sends.length, 1);
    assert.match(JSON.stringify(f.state.lookups), new RegExp(native.command_id));
    const evidence = out.receipt.broker.evidence;
    if (name.includes('command missing')) assert.equal(evidence.command.status, 'not_found');
    const historyReads = f.state.reads.filter(call => call.tool === 'history_orders_get');
    assert.equal(historyReads.length, 1);
    if (known) assert.deepEqual(historyReads[0].input, { ticket });
    else assert.ok(historyReads[0].input.date_from && historyReads[0].input.date_to);
    if (status !== 'outcome_unknown') {
      assert.equal(out.submissionAttempted, true);
      assert.equal(out.error, undefined);
      assert.ok(out.receipt.broker.originalSubmissionError);
      assert.equal(evidence.historicalOutcome.orderId, ticket);
      assert.equal(evidence.historicalOutcome.filledQuantity, status === 'partially_filled' ? '0.01' : status === 'execution_observed' ? '0.02' : '0');
      assert.equal(evidence.historicalOutcome.remainingQuantity, status === 'partially_filled' ? '0.01' : status === 'execution_observed' ? '0' : '0.02');
      assert.equal((await recoverOnlineOrder(next.strategy, plan, op)).status, status);
      if (status === 'partially_filled') assert.equal(evidence.deals.length, 1);
    } else {
      assert.equal(out.submissionAttempted, null);
      if (name === 'ambiguous order tickets') {
        const second = decision('another-instance', 'timer', 'demo_submit');
        second.op.event.at = Date.now();
        second.op.intent.asOf = new Date(second.op.event.at).toISOString();
        const rejected = await executeOnlineOrder(next.strategy, second.plan, second.op);
        assert.equal(rejected.receipt.broker.error.code, 'UNRESOLVED_ORDER');
      }
    }
    assert.equal(f.state.sends.length, 1);
  });
});

test('broker ports accept only the attested strategy workflow and its original account and owner', async t => {
  const f = fixture(t), { plan, op } = decision('scope'), target = 'sesame/mt5#mt5_execution_snapshot';
  f.state.allow = false;
  assert.equal((await f.readQuote()).quote.ask, '1.12');
  await assert.rejects(f.readQuote({ expected_account: { ...account, accountId: '41' } }), { code: 'ACCOUNT_MISMATCH' });
  for (const mutate of [
    p => { p.caller.capabilityId = 'sesame/strategy-development#other'; },
    p => { p.chain[0].pluginId = 'foreign/plugin'; },
    p => { p.workflow.ownerSessionId = 'other-owner'; },
    p => { p.caller.sessionId = 'previous-child'; },
    p => { p.agent = { status: 'running' }; },
  ]) {
    const from = f.proof([runner, portfolio]); mutate(from.provenance);
    await assert.rejects(onlineOrder(f.port, { action: 'status', account, operation_id: op.id, instance_id: plan.id }, undefined, from), { code: 'FORBIDDEN' });
    const raw = f.proof([runner, target]); mutate(raw.provenance);
    await assert.rejects(f.adapter.snapshot({ symbol: 'EURUSD', expected_account: account }, undefined, raw));
  }
  const wrong = { ...plan, ownerSessionId: 'different' };
  await assert.rejects(executeOnlineOrder(f.strategy, wrong, op), { code: 'FORBIDDEN' });
  assert.equal(f.state.sends.length, 0);
});
