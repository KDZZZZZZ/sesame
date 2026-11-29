import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentCapabilities } from '../packages/trading-decision/agent-tools.js';
import { setInstance } from '../packages/trading-decision/state.js';
import { fixture } from './trading-decision-plans-fixture.mjs';

function agentTools(t, f) {
  setInstance(f.main, { runtime: f.runtime });
  t.after(() => setInstance(f.main, null));
  const tools = new Map(createAgentCapabilities(f.main).map(tool => [tool.name, tool]));
  return (name, args) => tools.get('trading_decision_' + name).execute(args);
}

test('a retained uncertain execution explains the account lock on submission, redelivery, read and filtered list', async t => {
  const f = await fixture(t), call = agentTools(t, f);
  const old = await f.runtime.configure(f.main, f.input({ id: 'prior' }));
  const next = await f.runtime.configure(f.main, f.input({ id: 'next' }));
  const eventPlan = await f.runtime.configure(f.main, f.input({ id: 'event-plan', event_keys: ['test'] }));
  f.runtime.save({ id: 'uncertain', planId: old.id, plan: old, status: 'interrupted', executionStartedAt: f.time,
    tasks: [], reports: [], createdAt: f.time });
  const args = { plan_id: next.id, request_id: 'once' };
  const queued = await call('run', args);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.blockedBy.runId, 'uncertain');
  assert.equal(queued.blockedBy.planId, old.id);
  assert.equal(queued.blockedBy.status, 'interrupted');
  assert.match(queued.blockedBy.reason, /reconcile/i);
  const { runs: [event] } = await call('event', { key: 'test', event_id: 'once' });
  assert.equal(event.planId, eventPlan.id);
  for (const receipt of [await call('run', args), event, await call('runs', { action: 'read', run_id: queued.id }),
    (await call('runs', { action: 'list', plan_id: next.id })).items[0]]) {
    assert.deepEqual(receipt.blockedBy, queued.blockedBy);
  }
  assert.equal(f.runtime.run(queued.id).blockedBy, undefined);
  assert.equal(f.requests.length, 0);
  f.runtime.update('uncertain', { plan: { ...old, ownerConversationId: 'other-owner' } });
  const foreign = (await call('runs', { action: 'read', run_id: queued.id })).blockedBy;
  assert.deepEqual([foreign.runId, foreign.planId, foreign.status], [null, null, null]);
  assert.match(foreign.reason, /conversation/);
  assert.equal((await call('runs', { action: 'list' })).items.some(run => run.id === 'uncertain'), false);

  // Report publication can remain pending after the business run releases the account.
  f.runtime.update('uncertain', { status: 'completed', reportPending: true, reportError: { code: 'ARCHIVE' } });
  assert.equal((await call('runs', { action: 'read', run_id: queued.id })).blockedBy, undefined);
  // The fixture has no broker; cancel the event before checking a single admission.
  f.runtime.cancel(event.id, 'fixture cleanup');
  f.runtime.pump();
  await f.waitFor(() => f.requests.length === 1);
});

for (const outcome of ['interrupted', 'control-error', 'other-error']) {
  test('an admitted run survives coalescing and its final business status survives host ' + outcome, async t => {
    const f = await fixture(t), call = agentTools(t, f);
    const plan = await f.runtime.configure(f.main, f.input());
    let accept;
    f.main.capabilities.invoke = () => new Promise(resolve => { accept = resolve; });
    f.main.runs = { ...f.main.runs, wait: async () => {
      if (outcome === 'interrupted') return { reason: 'interrupted', run: { status: 'interrupted' } };
      throw Object.assign(new Error('Host report settlement'), { code: outcome === 'control-error' ? 'RUN_INTERRUPTED' : 'HOST_ERROR' });
    } };
    const active = await call('run', { plan_id: plan.id, request_id: 'first' });
    try {
      const pending = await call('run', { plan_id: plan.id, request_id: 'second' });
      assert.equal(f.runtime.run(active.id).status, 'queued');
      assert.equal(active.blockedBy, undefined);
      assert.equal(pending.blockedBy.runId, active.id);
      assert.equal(pending.blockedBy.status, 'queued');
      f.runtime.cancel(pending.id, 'fixture cleanup');
    } finally {
      const status = outcome === 'control-error' ? 'cancelled' : 'completed';
      f.runtime.update(active.id, { status, completedAt: f.time, reportPending: true });
      accept({ type: 'run', run: { id: 'fixture-host-run' } });
      await f.waitFor(() => f.runtime.running.size === 0);
      assert.equal(f.runtime.run(active.id).status, status);
      assert.equal(f.runtime.run(active.id).error, undefined);
      assert.equal(f.events.some(event => event.topic === 'workspace.trading-decision.run.interrupted'), false);
    }
  });
}
