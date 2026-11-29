import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OnlineScheduler } from '../online-scheduler.js';
import { onlineCapabilities } from '../online-runtime.js';
import { digest } from '@sesame/plugin-sdk/protocol';

const start = Date.parse('2026-11-26T12:00:00Z');
const intent = { kind: 'order_intent', quantity: '0.01' };
const ok = () => ({ checkpoint: { n: 1 } });
const error = code => Object.assign(new Error('private provider failure details'), { code });
async function fixture(t, timing = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sesame-event-audit-'));
  const owner = { context: { kind: 'main', sessionId: 'owner', storageRoot: root } };
  const neighbor = { context: { ...owner.context, sessionId: 'another' } };
  let now = start;
  const open = () => new OnlineScheduler(owner, {}, { now: () => now, intervalMs: 100 });
  let scheduler = open();
  t.after(async () => { await scheduler.close(); await rm(root, { recursive: true, force: true }); });
  const spec = { operationId: 'plan', startAt: start, expiresAt: start + 60000, ...timing };
  const { id } = scheduler.create(owner, spec);
  await scheduler.tick(id, { step: ok });
  return { owner, neighbor, id, spec, get s() { return scheduler; }, move: ms => { now = start + ms; },
    restart: async () => { await scheduler.close(); scheduler = open(); },
    add: (name, offset, payload = {}, kind = 'data_update') => scheduler.enqueue(owner, id, { id: name, kind, at: start + offset, payload }),
    audit: event => scheduler.eventStatus(owner, id, event), tick: driver => scheduler.tick(id, driver) };
}

test('transient failures keep original input and order across restart, while a different plan continues', async t => {
  const f = await fixture(t), attempts = [], dispatched = [];
  f.add('failed-first', 50, { fixed: 'revision-a' }); f.add('later', 80);
  let poll = 0, count = 0;
  const driver = { poll: () => ({ cursor: { sourceRevision: ++poll } }),
    step: (p, e) => {
      if (e.id === 'later') return { checkpoint: { head: e.id }, intents: [intent] };
      attempts.push([e.id, e.payload.fixed, p.cursor.sourceRevision, p.checkpoint.n]);
      if (++count < 3) throw error('SOURCE_UNAVAILABLE');
      return { checkpoint: { head: e.id } };
    },
    dispatch: (p, op) => { dispatched.push(op.event.id); return { status: 'validated' }; } };
  f.move(100); const first = await f.tick(driver);
  assert.equal(first.eventFailure.status, 'retrying'); assert.equal(first.eventFailure.attempts, 1);
  assert.equal(first.eventFailure.nextAttemptAt, start + 1100); assert.equal(f.audit('later').attempts, 0);
  const other = f.s.create(f.owner, { ...f.spec, operationId: 'another-plan' });
  assert.equal((await f.s.tick(other.id, { step: () => ({ checkpoint: {}, intents: [intent] }), dispatch: driver.dispatch })).status, 'completed');
  await f.restart(); f.move(850); await f.tick(driver); assert.equal(count, 1);
  f.move(1100); await f.tick(driver);
  assert.equal(f.audit('failed-first').nextAttemptAt, start + 4100);
  f.move(4100); await f.tick(driver); const complete = await f.tick(driver);
  assert.equal(complete.status, 'completed'); assert.equal(complete.eventFailure, null);
  assert.deepEqual(attempts, Array(3).fill(['failed-first', 'revision-a', 1, 1]));
  const record = f.audit('failed-first');
  assert.equal(record.status, 'processed'); assert.equal(record.attempts, 3); assert.equal(record.failures, 2);
  assert.equal(record.lastErrorCode, 'SOURCE_UNAVAILABLE'); assert.equal(record.finishedAt, start + 4100);
  assert.deepEqual(f.s.get(f.owner, f.id, { recentFailures: true }).recentEventFailures, [record]); assert.equal(complete.counts.processingFailures, 2);
  assert.deepEqual(dispatched, ['timer:' + new Date(start).toISOString(), 'later']);
});

test('permanent errors stop dependent evaluation, keep receiving evidence, and allow one owner recovery per operation ID', async t => {
  const f = await fixture(t); let invalid = true, attempts = 0, observed = 0;
  f.add('bad', 10);
  const driver = { poll: () => { observed++; return {}; }, step: (_, e) => {
    if (e.id === 'bad') { attempts++; if (invalid) throw error('SOURCE_DATA_INVALID'); }
    return ok();
  } };
  f.move(100); assert.equal((await f.tick(driver)).status, 'blocked');
  const published = { id: 'update', kind: 'semantic_event', payload: { ref: 'immutable-news' } };
  f.move(200); f.s.enqueueObserved(f.owner, f.id, published);
  f.s.pause(f.owner, f.id); assert.throws(() => f.s.enqueueObserved(f.owner, f.id, { ...published, id: 'other' }), { code: 'EVENT_NOT_ACCEPTED' });
  assert.doesNotThrow(() => f.s.enqueueObserved(f.owner, f.id, published));
  assert.equal(f.s.resume(f.owner, f.id).status, 'blocked');
  f.move(300); await f.tick(driver); assert.ok(observed > 1);
  assert.equal(f.audit('update').status, 'queued'); assert.equal(f.audit('bad').attempts, 1);
  assert.throws(() => f.s.retryEvent(f.neighbor, f.id, 'bad', 'op-1'), { code: 'FORBIDDEN' });
  f.s.retryEvent(f.owner, f.id, 'bad', 'op-1'); f.s.retryEvent(f.owner, f.id, 'bad', 'op-1');
  await f.tick(driver); assert.equal(attempts, 2); assert.equal(f.audit('bad').status, 'failed');
  await f.restart();
  assert.equal(f.s.retryEvent(f.owner, f.id, 'bad', 'op-1').status, 'blocked');
  assert.throws(() => f.s.retryEvent(f.owner, f.id, 'update', 'op-1'), { code: 'IDEMPOTENCY_CONFLICT' });
  invalid = false; f.s.retryEvent(f.owner, f.id, 'bad', 'op-2'); await f.tick(driver);
  assert.equal(f.audit('bad').attempts, 3); assert.equal(f.audit('bad').manualRetries, 2);
  assert.equal(f.audit('bad').status, 'processed'); assert.equal(f.audit('update').status, 'processed');
});

test('the published event ID survives a duplicated public publish, and a paused window explicitly rejects a new observation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sesame-event-receipt-')), now = Date.now();
  const source = { producer: 'fixture/news', providerId: null, revision: null, operation: null };
  const data = { id: 'filings', revision: '1', kind: 'data', schemaVersion: '1.0.0', digest: digest('news') };
  const manifest = { kind: 'data', content: { format: 'json-rows', path: 'rows.json', rowCount: 0, provenance: { kind: 'observed' } },
    blobs: [{ path: 'rows.json', digest: digest('[]'), size: 2 }] };
  const host = { context: { kind: 'main', sessionId: 'owner', storageRoot: root }, resources: { async read(ref, options) {
    if (options.part === 'metadata') return { ref, createdAt: now, producer: { id: source.producer } };
    if (options.part === 'manifest') return manifest;
    return { content: 'W10=', total: 2 };
  } } };
  const seeder = new OnlineScheduler(host), caps = Object.fromEntries(onlineCapabilities(host).map(c => [c.name, c.execute]));
  t.after(async () => { await caps.online_strategy_dispose(); await seeder.close(); await rm(root, { recursive: true, force: true }); });
  await caps.online_strategy_activate();
  const { id } = seeder.create(host, { operationId: 'future', startAt: now + 60000, expiresAt: now + 120000,
    mode: 'check', modelBudget: 0, sides: { news: { source, kind: 'semantic_events' } } });
  const live = caps.strategy_development_live, update = { plan_id: id, action: 'publish', operation_id: 'filing', alias: 'news', data_ref: data };
  const accepted = await live(update);
  assert.deepEqual((await live({ action: 'get', plan_id: id })).recentEventFailures, []);
  assert.equal(accepted.publishedEvent.status, 'preloaded'); assert.equal(accepted.publishedEvent.kind, 'semantic_event');
  assert.deepEqual((await live({ action: 'event_status', plan_id: id, event_id: accepted.publishedEvent.id })), accepted.publishedEvent);
  await live({ action: 'pause', plan_id: id });
  assert.deepEqual((await live(update)).publishedEvent, accepted.publishedEvent);
  await assert.rejects(live({ ...update, operation_id: 'new' }), { code: 'EVENT_NOT_ACCEPTED' });
  const foreign = onlineCapabilities({ ...host, context: { ...host.context, sessionId: 'neighbor' } }).find(c => c.name === 'strategy_development_live');
  await assert.rejects(foreign.execute({ action: 'event_status', plan_id: id, event_id: accepted.publishedEvent.id }), { code: 'FORBIDDEN' });
});

test('repeated owner pauses resume at once without spending the automatic failure allowance', async t => {
  const f = await fixture(t); f.add('event', 10); f.move(100);
  for (let pause = 0; pause < 3; pause++) {
    let entered, finish;
    const started = new Promise(resolve => { entered = resolve; }), release = new Promise(resolve => { finish = resolve; });
    const tick = f.tick({ step: async () => { entered(); await release; return ok(); } });
    await started; f.s.pause(f.owner, f.id); finish(); await tick;
    assert.equal(f.audit('event').status, 'paused'); f.s.resume(f.owner, f.id);
  }
  await f.tick({ step: () => { throw error('SOURCE_UNAVAILABLE'); } });
  const failed = f.audit('event');
  assert.equal(failed.attempts, 4); assert.equal(failed.pauses, 3); assert.equal(failed.cycleAttempts, 1);
  assert.equal(failed.nextAttemptAt, start + 1100);
  f.move(1100); await f.tick({ step: ok }); assert.equal(f.audit('event').status, 'processed');
});

test('automatic attempts are bounded and a retry never reopens an expired model decision', async t => {
  const f = await fixture(t, { expiresAt: start + 16000 });
  f.add('weak-feed', 1, { expiresAt: new Date(start + 8000).toISOString() }, 'model_result'); f.add('causal-successor', 2);
  const bad = { step: () => { throw error('DEPENDENCY_UNAVAILABLE'); } };
  for (const offset of [100, 1100, 4100]) { f.move(offset); await f.tick(bad); }
  const failed = f.audit('weak-feed');
  assert.equal(failed.attempts, 3); assert.equal(failed.status, 'failed'); assert.equal(failed.deadlineAt, start + 8000);
  f.move(8000); const expired = f.audit('weak-feed');
  assert.equal(expired.status, 'expired'); assert.equal(expired.lastErrorCode, 'DEPENDENCY_UNAVAILABLE');
  assert.throws(() => f.s.retryEvent(f.owner, f.id, 'weak-feed', 'too-late'), { code: 'EVENT_EXPIRED' });
  f.move(16000); const elapsed = await f.tick(bad);
  assert.equal(elapsed.status, 'expired'); assert.equal(elapsed.operation, null);
  assert.equal(f.audit('causal-successor').status, 'expired'); assert.equal(f.audit('causal-successor').blockedBy, 'weak-feed');
});

for (const status of ['validated', 'rejected', 'outcome_unknown']) {
  test('the one-shot reservation seals remaining events before a ' + status + ' receipt', async t => {
    const f = await fixture(t); f.add('entry', 1); f.add('second-intent', 2);
    f.move(100);
    const result = await f.tick({ step: () => ({ checkpoint: {}, intents: [intent], requests: [{ requestKey: 'model', deadline: start + 6000 }] }),
      dispatch: () => {
        const skipped = f.audit('second-intent'); assert.equal(skipped.status, 'skipped');
        assert.equal(skipped.code, 'SINGLE_OPERATION_RESERVED'); assert.equal(skipped.attempts, 0);
        assert.equal(skipped.blockedBy, 'entry');
        return { status };
      } });
    assert.equal(result.operation.receipt.status, status);
    assert.deepEqual(result.pendingModelRequests, []); assert.equal(result.cursor.modelJobs.model.code, 'SINGLE_OPERATION_RESERVED');
    assert.equal(f.audit('entry').status, 'processed'); assert.equal(f.audit('entry').attempts, 1);
    assert.throws(() => f.s.enqueueObserved(f.owner, f.id, { id: 'new', kind: 'quote', payload: {} }), { code: 'EVENT_NOT_ACCEPTED' });
  });
}

for (const [kind, payload, cap] of [
  ['bar_closed', { observation: { bars: { end: start - 57500 } } }, 2500],
  ['quote', { observation: { snapshot: { quote: { sourceTimeMs: start - 1000 } } } }, 4000],
  ['timer', { scheduledAt: start }, 5000],
]) {
  test('manual retry preserves the original ' + kind + ' validity boundary', async t => {
    const f = await fixture(t, { maxDecisionAgeMs: 5000 }); f.add('stale', 50, payload, kind);
    f.move(100); await f.tick({ step: () => { throw error('SOURCE_DATA_INVALID'); } });
    assert.equal(f.audit('stale').deadlineAt, start + cap);
    f.move(cap); assert.equal(f.audit('stale').status, 'expired');
    assert.throws(() => f.s.retryEvent(f.owner, f.id, 'stale', 'revive'), { code: 'EVENT_EXPIRED' });
  });
}

for (const status of ['order_cancelled', 'order_expired']) {
  test('native ' + status + ' closes reconciliation without issuing a replacement', async t => {
    const f = await fixture(t); f.add('order', 1); f.move(100);
    const reserved = await f.tick({ step: () => ({ checkpoint: {}, intents: [intent] }),
      dispatch: () => ({ status: 'outcome_unknown' }) });
    assert.equal(reserved.status, 'unknown');
    await f.restart(); f.move(61000); const observed = await f.tick({ recover: (_, op) => {
      assert.equal(op.id, reserved.operation.id); return { status, ticket: 'existing' };
    } });
    assert.equal(observed.status, 'completed'); assert.equal(observed.operation.receipt.status, status);
    assert.equal(observed.counts.dispatches, 1); assert.equal(observed.counts.recoveries, 1);
  });
}
