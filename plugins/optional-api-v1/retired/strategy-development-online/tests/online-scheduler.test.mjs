import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OnlineScheduler } from '../online-scheduler.js';

const start = Date.parse('2026-11-26T14:32:00.000Z');
const buy = { kind: 'order_intent', side: 'buy', symbol: 'EURUSD', quantity: '0.01' };
const noop = plan => ({ checkpoint: plan.checkpoint ?? { steps: 0 }, intents: [] });
const event = (id, at, kind = 'quote', payload = {}) => ({ id, at, kind, payload });
function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function setup(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sesame-online-strategy-'));
  const owner = { context: { kind: 'main', sessionId: 'conv-owner', storageRoot: root } };
  const stranger = { context: { ...owner.context, sessionId: 'conv-neighbor' } };
  const clock = { value: start - 1000 }, schedulers = [];
  const open = () => {
    const scheduler = new OnlineScheduler(owner, {}, { now: () => clock.value, intervalMs: 20, leaseMs: 30000, ...extra });
    schedulers.push(scheduler); return scheduler;
  };
  t.after(async () => {
    for (const scheduler of schedulers) await scheduler.close();
    await rm(root, { recursive: true, force: true });
  });
  return { owner, stranger, clock, open, spec: { operationId: 'test', startAt: start, expiresAt: start + 60000, symbol: 'EURUSD' } };
}

test('a ready quote reaches the rule while an independent provider is still waiting', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const scheduler = open(), { id } = scheduler.create(owner, spec), seen = [];
  clock.value = start;
  const result = await scheduler.tick(id, {
    async poll(_plan, at, signal, deliver) {
      deliver({ events: [event('broker-quote', at, 'quote')], cursor: { quote: 'broker-quote' } });
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      deliver({ events: [event('late-news', at, 'semantic_event')], cursor: { news: 'late' } });
    },
    step(plan, next) {
      seen.push(next.id);
      return { ...noop(plan), intents: next.kind === 'quote' ? [buy] : [] };
    },
    dispatch: () => ({ status: 'validated', submissionAttempted: false }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.cursor, { quote: 'broker-quote' });
  assert.deepEqual(seen, ['broker-quote']);
  assert.equal(result.counts.dispatches, 1);
});

test('timer is independent of quotes, event windows are half-open, recovered model/quote conditions create exactly one native operation', async t => {
  const { owner, stranger, clock, open, spec } = await setup(t);
  const s = open();
  const { id } = s.create(owner, spec);
  assert.equal(s.create(owner, spec).id, id);
  assert.throws(() => s.create(owner, { ...spec, symbol: 'OTHER' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => s.get(stranger, id), { code: 'FORBIDDEN' });
  assert.deepEqual(s.list(stranger), []);
  const received = [], dispatches = [];
  const driver = {
    poll: async () => { throw new Error('feed warming up'); },
    step: (p, e) => {
      received.push(e.kind);
      if (e.kind === 'timer') return { checkpoint: { opened: e.payload.scheduledAt }, requests: [{ requestKey: 'm1', asOf: e.at, requestRef: 'proof' }] };
      if (e.kind === 'quote') return { checkpoint: { ...p.checkpoint, spread: e.payload.spread } };
      assert.ok(p.checkpoint.opened === start && p.checkpoint.spread < 0.0002 && e.payload.choice === 'yes');
      return { checkpoint: { ...p.checkpoint, allowed: true }, intents: [buy] };
    },
    dispatch: async (p, op) => { dispatches.push(op.id); assert.equal(op.event.at, clock.value); return { status: 'submitted', ticket: 'sim-1' }; },
  };
  assert.equal((await s.tick(id, driver)).status, 'waiting');
  assert.deepEqual(received, []);
  clock.value = start;
  const atStart = await s.tick(id, driver);
  assert.equal(atStart.status, 'active'); assert.deepEqual(received, ['timer']);
  assert.equal(atStart.lastPollError.message, 'feed warming up');
  assert.equal(atStart.pendingModelRequests[0].requestKey, 'm1');
  await s.close();
  const restored = open();
  clock.value += 50;
  const quote = event('q1', clock.value, 'quote', { spread: 0.0001 });
  const sleepBefore = restored.get(owner, id).nextWakeAt;
  assert.ok(sleepBefore <= clock.value);
  restored.enqueue(owner, id, quote);
  restored.enqueue(owner, id, quote);
  assert.throws(() => restored.enqueue(owner, id, { ...quote, payload: { spread: 1 } }), { code: 'IDEMPOTENCY_CONFLICT' });
  await restored.tick(id, driver);
  clock.value += 50;
  driver.poll = p => {
    assert.equal(p.pendingModelRequests[0].requestKey, 'm1');
    return { events: [event('model/m1', clock.value, 'model_result', { requestKey: 'm1', choice: 'yes' })],
      resolvedRequests: ['m1'], cursor: { market: 19 } };
  };
  const completed = await restored.tick(id, driver);
  assert.deepEqual(received, ['timer', 'quote', 'model_result']);
  assert.equal(completed.status, 'completed'); assert.equal(completed.operation.receipt.ticket, 'sim-1');
  assert.equal(completed.counts.dispatches, 1); assert.deepEqual(completed.pendingModelRequests, []);
  assert.deepEqual(completed.cursor, { market: 19 });
  assert.equal(completed.operation.expiresAt, spec.expiresAt);
  await restored.tick(id, driver); assert.equal(dispatches.length, 1);
  assert.deepEqual(restored.plansForWake(), []);
});

test('an empty or completely missed window leaves zero orders across restart', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const a = open(); const first = a.create(owner, spec), missed = a.create(owner, { ...spec, operationId: 'missed' });
  let checks = 0, orders = 0;
  const driver = { step: p => { checks++; return noop(p); }, dispatch: () => { orders++; return { status: 'submitted' }; } };
  clock.value = start + 1;
  assert.equal((await a.tick(first.id, driver)).lastEvent.at, start + 1);
  await a.close();
  clock.value = spec.expiresAt;
  const b = open();
  assert.deepEqual(b.plansForWake(), []);
  assert.equal((await b.tick(first.id, driver)).status, 'expired');
  assert.equal(b.get(owner, missed.id).status, 'expired');
  assert.equal(b.enqueue(owner, first.id, event('too_late', clock.value)).operation, null);
  assert.equal(checks, 1); assert.equal(orders, 0);
});

test('recovery scans bound each batch and advance to the next eligible window', async t => {
  const { owner, clock, open, spec } = await setup(t), scheduler = open();
  const early = scheduler.create(owner, spec);
  const next = scheduler.create(owner, { ...spec, operationId: 'next', startAt: start + 1 });
  scheduler.create(owner, { ...spec, operationId: 'future', startAt: start + 5000 });
  clock.value = start + 1;
  assert.deepEqual(scheduler.plansForWake(1).map(p => p.id), [early.id]);
  await scheduler.tick(early.id, { step: noop });
  assert.deepEqual(scheduler.plansForWake(1).map(p => p.id), [next.id]);
});

test('pause and the absolute deadline fence an in-progress evaluation in another SQLite connection', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const a = open(), b = open();
  const { id } = a.create(owner, spec); clock.value = start;
  const entered = gate(), release = gate();
  let orders = 0;
  const driver = { step: async () => { entered.resolve(); await release.promise; return { checkpoint: 'decided', intents: [buy] }; },
    dispatch: () => { orders++; return { status: 'submitted' }; } };
  const pending = a.tick(id, driver); await entered.promise;
  assert.equal(b.pause(owner, id).status, 'paused');
  release.resolve(); assert.equal((await pending).status, 'paused');
  assert.equal(orders, 0);
  b.resume(owner, id);
  let calls = 0;
  await b.tick(id, { step: () => { calls++; clock.value = spec.expiresAt; return { checkpoint: 'late', intents: [buy] }; }, dispatch: driver.dispatch });
  assert.equal(b.get(owner, id).status, 'expired');
  assert.equal(calls, 1); assert.equal(orders, 0);
});

test('a reserved order survives competing workers, crash uncertainty and read-only recovery after expiry', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const a = open(), b = open(); const { id } = a.create(owner, spec);
  clock.value = start;
  const sent = gate(), release = gate(), native = [];
  const driver = { operationId: p => 'fixed-native-' + p.id.slice(-20),
    step: () => ({ checkpoint: { fired: true }, intents: [buy] }),
    dispatch: async (p, op) => {
      assert.deepEqual(b.read(id).operation, op);
      native.push(op.id); sent.resolve(); await release.promise;
      throw Object.assign(new Error('transport interrupted after broker dispatch'), { code: 'TIMEOUT' });
    },
  };
  const first = a.tick(id, driver); await sent.promise;
  const second = await b.tick(id, driver);
  assert.equal(second.status, 'dispatching'); assert.equal(native.length, 1);
  assert.equal(b.pause(owner, id).status, 'dispatching');
  release.resolve(); const uncertain = await first;
  assert.equal(uncertain.status, 'unknown'); assert.equal(uncertain.operation.receipt.status, 'outcome_unknown');
  assert.deepEqual(b.plansForWake(), []);
  clock.value = spec.expiresAt + 1000; await a.close();
  let checks = 0;
  const recover = { ...driver, recover: (p, op) => {
    assert.equal(op.id, native[0]); checks++;
    if (checks === 1) throw Object.assign(new Error('not yet in journal'), { code: 'NOT_FOUND', details: { submission_attempted: false } });
    return { status: 'order_observed', ticket: 42 };
  } };
  assert.equal((await b.tick(id, recover)).status, 'unknown');
  assert.equal(checks, 1); const wakeAt = b.read(id).nextWakeAt;
  clock.value = wakeAt;
  const resolved = await b.tick(id, recover);
  assert.equal(resolved.status, 'completed'); assert.equal(resolved.operation.receipt.ticket, 42);
  assert.equal(resolved.counts.dispatches, 1); assert.equal(checks, 2); assert.equal(native.length, 1);
});

test('a replacement process only reconciles the durable operation after the submitting process exits without a receipt', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const replacement = open(), { id } = replacement.create(owner, spec);
  // Reuse the SDK module registration from the parent test runner.
  const preload = [];
  for (const [index, arg] of process.execArgv.entries()) {
    if (/^--(?:import|loader|require)$/.test(arg)) preload.push(arg, process.execArgv[index + 1]);
    if (/^--(import|loader|require)=/.test(arg)) preload.push(arg);
  }
  const child = spawnSync(process.execPath, [...preload, '--input-type=module', '--eval', `
    const [moduleURL, root, id, time] = process.argv.slice(1);
    const { OnlineScheduler } = await import(moduleURL);
    const scheduler = new OnlineScheduler({ context: { storageRoot: root } }, {}, { now: () => Number(time) });
    await scheduler.tick(id, {
      step: () => ({ checkpoint: { fired: true }, intents: [{ kind: 'order_intent' }] }),
      dispatch: () => process.exit(74),
    });
  `, new URL('../online-scheduler.js', import.meta.url).href, owner.context.storageRoot, id, String(start)],
  { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(child.status, 74, child.error?.message ?? child.stderr);
  const saved = replacement.read(id);
  assert.equal(saved.status, 'dispatching'); assert.equal(saved.checkpoint.fired, true);
  assert.equal(saved.operation.receipt, null); assert.equal(saved.counts.dispatches, 1);
  clock.value = spec.expiresAt + 1000;
  const observed = await replacement.tick(id, { recover: (plan, op) => {
    assert.equal(op.id, saved.operation.id); return { status: 'order_observed', ticket: 'existing' };
  } });
  assert.equal(observed.status, 'completed'); assert.equal(observed.counts.dispatches, 1);
  assert.equal(observed.counts.recoveries, 1); assert.equal(observed.operation.receipt.ticket, 'existing');
});

test('time ordering, future events, stale signals and duplicate events do not consume the one allowed order', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const s = open(), p = s.create(owner, { ...spec, maxDecisionAgeMs: 1000 });
  clock.value = start; await s.tick(p.id, { step: noop });
  s.enqueue(owner, p.id, event('published later', start + 10000, 'semantic_event'));
  const seen = [], sent = [];
  const driver = { step: async (plan, e) => { seen.push(e.id); return { checkpoint: { count: seen.length }, intents: [buy] }; },
    dispatch: (plan, op) => { sent.push(op.event.id); return { status: 'validated' }; } };
  clock.value = start + 6000;
  s.enqueue(owner, p.id, event('stale', start + 100));
  assert.equal((await s.tick(p.id, driver)).operation, null);
  assert.deepEqual(seen, ['stale']); assert.deepEqual(sent, []);
  s.enqueue(owner, p.id, event('arrived out of order', start + 50));
  clock.value = start + 10000;
  assert.equal((await s.tick(p.id, driver)).operation.receipt.status, 'validated');
  assert.deepEqual(seen, ['stale', 'published later']);
  assert.deepEqual(sent, ['published later']);
});

test('same timestamp applies observed data before timer, and ambiguous multi-intent decisions produce zero submissions', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const s = open(), p = s.create(owner, spec);
  clock.value = start;
  const seen = [];
  const result = await s.tick(p.id, { poll: () => ({ events: [event('q', start), event('s', start, 'semantic_event')] }),
    step: (plan, e) => {
      seen.push(e.kind); return { checkpoint: seen.length, intents: e.kind === 'timer' ? [buy, buy] : [] };
    } });
  assert.deepEqual(seen, ['semantic_event', 'quote', 'timer']);
  assert.equal(result.status, 'rejected'); assert.equal(result.lastError.code, 'UNSUPPORTED_INTENT');
  assert.equal(result.operation, null); assert.equal(result.counts.dispatches, 0);
});

test('UTC periodic timers retain their phase after restart and collapse already missed slots', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const s = open(), instance = s.create(owner, { ...spec, timerIntervalMs: 1000 }), seen = [];
  const driver = { step: (p, e) => { seen.push([e.payload.scheduledAt, e.at]); return noop(p); } };
  clock.value = start + 130;
  await s.tick(instance.id, driver); assert.deepEqual(seen, [[start, start + 130]]);
  clock.value = start + 999; await s.tick(instance.id, driver); assert.equal(seen.length, 1);
  clock.value = start + 1000; await s.tick(instance.id, driver);
  assert.deepEqual(seen[1], [start + 1000, start + 1000]);
  await s.close();
  const restarted = open();
  clock.value = start + 14210; await restarted.tick(instance.id, driver);
  assert.deepEqual(seen[2], [start + 14000, start + 14210]);
  assert.equal(restarted.read(instance.id).nextTimerAt, start + 15000);
  assert.equal(seen.length, 3);
  clock.value = spec.expiresAt;
  assert.equal((await restarted.tick(instance.id, driver)).status, 'expired'); assert.equal(seen.length, 3);
});

test('an unavailable quote feed never delays a timer-only decision', async t => {
  const { owner, clock, open, spec } = await setup(t, { pollTimeoutMs: 120000 });
  const s = open(), { id } = s.create(owner, spec); clock.value = start;
  const provider = gate(); let dispatched = false;
  const result = await s.tick(id, { poll: () => provider.promise, step: (p, e) => {
    assert.equal(e.kind, 'timer'); return { checkpoint: {}, intents: [buy] };
  }, dispatch: () => { dispatched = true; return { status: 'validated' }; } });
  assert.ok(dispatched); assert.equal(result.status, 'completed');
  provider.resolve({ events: [event('too late', start)] });
});

test('when Python takes longer than the timer interval, quotes are polled again before the next decision', async t => {
  const { owner, clock, open, spec } = await setup(t, { intervalMs: 1000 });
  const scheduler = open(), { id } = scheduler.create(owner, { ...spec, timerIntervalMs: 2000 });
  let polls = 0;
  const driver = { poll: (_p, at) => ({ events: ++polls === 2 ? [event('new-tick', at, 'quote')] : [] }),
    step: (plan, e) => {
      clock.value += 3000;
      return { checkpoint: { ...plan.checkpoint, observed: e.id }, intents: e.kind === 'quote' ? [buy] : [] };
    }, dispatch: () => ({ status: 'validated', submissionAttempted: false }) };
  clock.value = start;
  const first = await scheduler.tick(id, driver);
  assert.equal(first.status, 'active'); assert.equal(first.counts.processed, 1);
  const second = await scheduler.tick(id, driver);
  assert.equal(polls, 2); assert.equal(second.status, 'completed');
  assert.equal(second.operation.event.id, 'new-tick');
});

test('a late first wake uses the current periodic slot and discards an expired single timer intent', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const s = open(), window = { ...spec, expiresAt: start + 180000 };
  const single = s.create(owner, window), repeated = s.create(owner, { ...window, operationId: 'periodic', timerIntervalMs: 5000 });
  clock.value = start + 80100;
  const driver = { step: (_p, e) => ({ checkpoint: { at: e.payload.scheduledAt }, intents: [buy] }),
    dispatch: () => ({ status: 'validated', submissionAttempted: false }) };
  const missed = await s.tick(single.id, driver);
  assert.equal(missed.operation, null);
  assert.equal(missed.counts.dispatches, 0);
  const current = await s.tick(repeated.id, driver);
  assert.equal(current.checkpoint.at, start + 80000);
  assert.equal(current.counts.dispatches, 1);
});

test('verified creation and external observation retries retain the original warm snapshot and availability time', async t => {
  const { owner, clock, open, spec } = await setup(t); const a = open(), b = open();
  const requestDigest = 'sha256:' + 'a'.repeat(64), enriched = { ...spec, requestDigest, seed: 'warm-1' };
  const { id } = a.create(owner, enriched);
  assert.equal(b.create(owner, { ...enriched, seed: 'warm-2' }).spec.seed, 'warm-1');
  assert.throws(() => b.create(owner, { ...enriched, requestDigest: 'sha256:' + 'b'.repeat(64) }), { code: 'IDEMPOTENCY_CONFLICT' });
  const supplied = { id: 'filing-1', kind: 'semantic_event', payload: { ref: 'frozen-1' } };
  clock.value = start + 10; a.enqueueObserved(owner, id, supplied);
  clock.value = start + 80; b.enqueueObserved(owner, id, supplied);
  assert.equal(b.read(id).counts.received, 1);
  let originalTime;
  await b.tick(id, { step: (p, e) => { if (e.kind === 'semantic_event') originalTime = e.at; return noop(p); } });
  assert.equal(originalTime, start + 10);
  clock.value = spec.expiresAt;
  assert.throws(() => b.enqueueObserved(owner, id, { ...supplied, payload: { ref: 'changed' } }), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('only the latest owner-published revision before opening becomes initial input after restart', async t => {
  const { owner, clock, open, spec } = await setup(t);
  const first = open(), { id } = first.create(owner, { ...spec, sides: { news: { ref: 'seed' } } });
  const filing = (key, ref) => ({ id: key, kind: 'semantic_event', payload: { source: 'news', observation: { alias: 'news', side: { ref } } } });
  first.enqueueObserved(owner, id, filing('release', 'draft'));
  first.enqueueObserved(owner, id, filing('correction', 'revised'));
  first.enqueueObserved(owner, id, filing('release', 'draft'));
  assert.throws(() => first.enqueueObserved(owner, id, filing('release', 'changed')), { code: 'IDEMPOTENCY_CONFLICT' });
  await first.close();
  clock.value = start;
  const restarted = open(), events = [];
  const p = await restarted.tick(id, { step: (plan, e) => { events.push(e.kind); return { checkpoint: { initial: plan.preloadedSides.news.ref } }; } });
  assert.deepEqual(events, ['timer']);
  assert.deepEqual(p.checkpoint, { initial: 'revised' });
  assert.equal(p.counts.dispatches, 0);
});

