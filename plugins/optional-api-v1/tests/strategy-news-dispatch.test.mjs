import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '@sesame/plugin-sdk/protocol';
import { onlineDriver } from '../retired/strategy-development-online/online-driver.js';
import { executeOnlineOrder, onlineOrderId, recoverOnlineOrder } from '../retired/strategy-development-online/online-orders.js';

const now = 1800000000000;
const ref = { id: 'desk.news', revision: 1 };
const source = { providerId: 'sesame/news-stream#feed', revision: 'fixed-plugin-revision',
  binding: { channelRefs: [ref], requiredLookbackMs: 60000 } };

function fixture(t, failurePolicy = 'block') {
  t.mock.timers.enable({ apis: ['Date'], now });
  const state = { heartbeat: now - 400, permitted: true, messages: [], modelError: null };
  const key = digest('model-decision');
  const spec = { account: { server: 'broker', accountId: 'one', revision: '1' }, instrument: { sourceId: 'mt5', instrumentId: 'EURUSD' },
    mode: 'check', startAt: now - 60000, expiresAt: now + 90000, programDigest: digest('program'), adapterDigest: digest('adapter'),
    programRef: {}, modelTimeouts: { gate: 60000 }, modelBudget: 1, parameters: {}, sides: {}, feeds: {}, seed: {},
    pollMs: 6000, timeframe: '5m', newsInputs: { gate: { source, lookbackMs: 60000, maxStalenessMs: 1000, failurePolicy } } };
  const event = { id: 'release', kind: 'timer', at: now - 6, payload: {} };
  const intent = { kind: 'order_intent', eventId: event.id, programDigest: spec.programDigest, asOf: new Date(event.at).toISOString(),
    symbol: 'EURUSD', quantityUnit: 'lots', side: 'buy', quantity: '0.01', orderType: 'market' };
  const plan = { id: 'instance', ownerSessionId: 'owner', spec, checkpoint: {
    modelGates: { gate: { status: 'completed', requestKey: key, expiresAt: now + 45000 } } },
    cursor: { lastQuotePoll: now, bars: { at: now, end: now } }, pendingModelRequests: [] };
  const host = { context: { kind: 'main', sessionId: 'owner' },
    data: { sources: async () => ({ items: [{ ref: source, available: true }] }),
      watch: async () => ({ close: async () => {}, events: (async function*(){})() }) },
    capabilities: { async invoke(target, input) {
      const id = typeof target === 'string' ? target : target.id;
      const result = value => ({ type: 'result', value });
      if (id.includes('sesame/news-stream')) assert.equal(target.revision, source.revision);
      if (id.endsWith('#backtrader_program_step')) return result({ status: 'completed', programDigest: spec.programDigest,
        adapterDigest: spec.adapterDigest, eventId: input.event.id, checkpoint: {}, modelRequests: [], intents: [intent] });
      if (id.endsWith('#news_channels')) return result({ status: 'ok', data: { items: [
        { ref, health: { observedState: 'running', heartbeatAt: state.heartbeat } } ], nextCursor: null } });
      if (id.endsWith('#news_collect')) return result({ status: 'ok', data: { items: [], nextCursor: null } });
      if (id.endsWith('#news_query')) return result(state.permitted ? { status: 'ok', data: {} } :
        { status: 'blocked', errors: [{ code: 'PERMISSION_DENIED', message: 'Revoked fixture permission' }] });
      if (id.endsWith('#strategy_decision')) throw Object.assign(new Error('Fixture preparation error'), { code: state.modelError });
      assert.ok(id.endsWith('#portfolio_online_order'));
      state.messages.push(input);
      if (input.action === 'status') throw Object.assign(new Error('Receipt unavailable'), { code: 'NOT_FOUND' });
      return result({ id: input.operation_id, instanceId: plan.id, account: spec.account, status: 'validated', submission_attempted: false });
    } } };
  const driver = onlineDriver(host), signal = new AbortController().signal;
  t.after(() => driver.close());
  async function reserve() {
    const output = await driver.step(plan, event, signal);
    plan.checkpoint = output.checkpoint;
    return { id: onlineOrderId('owner', plan.id), event, intent, evidence: output.evidence, expiresAt: output.expiresAt };
  }
  return { host, state, plan, event, intent, key, driver, signal, reserve };
}

test('order reservation pins the model witness and both pre-dispatch checks constrain the native expiry', async t => {
  const f = fixture(t), op = await f.reserve();
  assert.deepEqual(op.evidence.newsGates, [{ node: 'gate', requestKey: f.key, validUntil: now + 600 }]);
  assert.equal(op.expiresAt, now + 600);
  f.state.heartbeat = now - 700;
  assert.equal((await executeOnlineOrder(f.host, f.plan, op, f.signal)).status, 'validated');
  assert.equal(f.state.messages[0].expires_at, now + 300);
});

test('revocation after reservation rejects before broker contact; an unknown recovery only requests status', async t => {
  const f = fixture(t), op = await f.reserve();
  f.state.permitted = false;
  const rejected = await executeOnlineOrder(f.host, f.plan, op, f.signal);
  assert.equal(rejected.error.code, 'PERMISSION_DENIED');
  assert.equal(rejected.submissionAttempted, false);
  assert.equal(f.state.messages.length, 0);
  const unknown = await recoverOnlineOrder(f.host, f.plan, op, f.signal);
  assert.equal(unknown.status, 'outcome_unknown');
  assert.deepEqual(f.state.messages.map(message => message.action), ['status']);
});

test('a reservation cannot use another model decision or an expired health observation', async t => {
  const f = fixture(t), op = await f.reserve();
  f.plan.checkpoint.modelGates.gate.requestKey = 'other';
  assert.equal((await executeOnlineOrder(f.host, f.plan, op, f.signal)).error.code, 'SOURCE_DATA_INVALID');
  f.plan.checkpoint.modelGates.gate.requestKey = f.key;
  t.mock.timers.setTime(now + 601);
  assert.equal((await executeOnlineOrder(f.host, f.plan, op, f.signal)).error.code, 'SIGNAL_EXPIRED');
  assert.equal(f.state.messages.length, 0);
});

for (const policy of ['block', 'skip', 'expire']) {
  test('an order from a previously completed model observes stale news with policy ' + policy, async t => {
    const f = fixture(t, policy);
    f.state.heartbeat = now - 1001;
    const result = f.driver.step(f.plan, f.event, f.signal);
    if (policy === 'block') await assert.rejects(result, { code: 'SOURCE_UNAVAILABLE' });
    else {
      const step = await result;
      assert.deepEqual(step.intents, []);
      assert.equal(step.checkpoint.modelGates.gate.status, policy === 'skip' ? 'skipped' : 'expired');
      assert.equal(step.checkpoint.modelGates.gate.newsError, 'SOURCE_UNAVAILABLE');
      assert.equal(step.checkpoint.modelBlockedIntents, 1);
    }
    assert.equal(f.state.messages.length, 0);
  });

  test('a deterministic pre-model news failure settles once with policy ' + policy, async t => {
    const f = fixture(t, policy), batches = [];
    const pending = { requestKey: f.key, node: 'gate', requestRef: {}, asOf: now-5, deadline: now+45000 };
    f.plan.pendingModelRequests = [pending]; f.state.modelError = 'MODEL_INPUT_BUDGET';
    await f.driver.poll(f.plan, now, f.signal, batch => batches.push(batch));
    const found = batches.flatMap(batch=>batch.events).filter(event=>event.kind === 'model_result');
    assert.equal(found.length, 1);
    assert.equal(found[0].payload.status, policy === 'skip' ? 'skipped' : policy === 'expire' ? 'expired' : 'failed');
    assert.equal(found[0].payload.observation.newsError, 'MODEL_INPUT_BUDGET');
    assert.deepEqual(batches.flatMap(batch=>batch.resolvedRequests), [f.key]);
    assert.equal(f.state.messages.length, 0);
  });
}
