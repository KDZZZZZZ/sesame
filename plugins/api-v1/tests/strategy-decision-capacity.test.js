import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { digest } from '@sesame/plugin-sdk/protocol';
import { AgentDecisionService } from '../packages/strategy-authoring/lib/agent-decisions.js';
import { DecisionRecords } from '../packages/strategy-authoring/lib/decision-records.js';

const t = unixMs => ({ basis: 'utc', unixMs });
const evidence = { id: 'input', revision: '1', digest: digest('fixture'), kind: 'resource', schemaVersion: '1.0.0' };
const model = provider => ({ provider, id: 'fixture', configurationDigest: digest(provider) });
const choice = { choice: 'wait', reason: 'Frozen evidence', evidence: [evidence] };
const signal = { direction: 'flat', reason: 'Frozen evidence', evidence: [evidence] };
const response = (input, decision = choice) => ({ model: input.model, text: JSON.stringify(decision), usage: {} });
function request(id, provider = 'a', now = Date.now(), timeoutMs = 3000) {
  return { schemaVersion: '1.0.0', requestId: id, mode: 'live', channel: id,
    scope: { strategyId: 'test', runId: 'run', account: { connectionId: 'fixture', accountId: 'only' }, instrument: { sourceId: 'fixture', instrumentId: 'SIM' } },
    triggeredAt: t(now), dataCutoffAt: t(now), inputs: [{ ref: evidence, availableAt: t(now) }],
    program: { id: 'node', version: '1', role: 'choice', feedback: 'market', choices: ['wait', 'go'],
      model: model(provider), prompt: 'Test', ttlMs: 300000, maxInputAgeMs: 300000, maxTokens: 40, timeoutMs, failurePolicy: 'halt_new_risk' } };
}
async function setup(testContext, complete, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'strategy-queue-')), handles = [];
  function open() {
    const records = new DecisionRecords(root);
    const service = new AgentDecisionService({ records, models: options.models ?? (() => [model('a'), model('b')]),
      readInputs: options.readInputs ?? (async () => [evidence]), verifyRefs: async () => {}, complete, emit: options.emit }, options);
    handles.push({ service, records }); return service;
  }
  testContext.after(async () => {
    for (const handle of handles) { await handle.service.close(); handle.records.close(); }
    await rm(root, { recursive: true, force: true });
  });
  return { service: open(), reopen: open };
}

test('accepted inference and publication outlive the short polling capability that submitted them', async testContext => {
  const frames = new AsyncLocalStorage(), reply = Promise.withResolvers();
  const activation = new AbortController(), poll = new AbortController(), operations = [];
  const { service } = await frames.run(activation.signal, () => setup(testContext, (input, attemptSignal) => {
    operations.push(frames.getStore());
    const transport = new Promise((resolve, reject) => {
      const signal = AbortSignal.any([frames.getStore(), attemptSignal]);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      reply.promise.then(() => resolve(response(input)));
    });
    return transport;
  }, { emit: () => operations.push(frames.getStore()) }));
  const job = await frames.run(poll.signal, () => service.submit(request('short-poll'), { signal: poll.signal }));
  await turn();
  poll.abort(); await turn();
  assert.equal(service.get(job.id).status, 'running');
  reply.resolve();
  assert.equal((await service.wait(job.id)).status, 'completed');
  assert.deepEqual(operations, [activation.signal, activation.signal]);
});

test('stuck transport times out logically and stays counted through close and reopen; another provider can run', { timeout: 5000 }, async testContext => {
  const hung = Promise.withResolvers(), calls = [];
  const { service, reopen } = await setup(testContext, (input, abort) => {
    calls.push({ id: input.requestId, abort, timeoutMs: input.timeoutMs });
    return input.requestId === 'hang/0' ? hung.promise.then(() => response(input)) : response(input);
  });
  const firstInput = request('hang', 'a', Date.now(), 150);
  const first = await service.submit(firstInput);
  const timeout = await service.wait(first.id);
  assert.equal(timeout.status, 'timed_out'); assert.equal(timeout.attempts[0].status, 'timed_out');
  assert.equal(timeout.output, null); assert.ok(calls[0].abort.aborted);
  await service.close();

  const reopened = reopen();
  const waiting = await reopened.submit(request('also-a'));
  const other = await reopened.submit(request('b-while-hung', 'b'));
  assert.equal((await reopened.wait(other.id)).status, 'completed');
  assert.deepEqual(calls.map(row => row.id), ['hang/0', 'b-while-hung/0']);
  assert.equal(reopened.get(waiting.id).queueState.reason, 'capacity');
  assert.equal((await reopened.submit(firstInput)).status, 'timed_out');
  hung.resolve();
  assert.equal((await reopened.wait(waiting.id)).status, 'completed');
  assert.equal(reopened.get(first.id).output, null);
  assert.deepEqual(calls.map(row => row.id), ['hang/0', 'b-while-hung/0', 'also-a/0']);
});

test('absolute window deadline covers queueing, cannot be extended on replay, and ignored abort cannot block close', { timeout: 5000 }, async testContext => {
  const hung = Promise.withResolvers(), calls = [];
  const { service } = await setup(testContext, input => { calls.push(input); return hung.promise.then(() => response(input)); }, { concurrency: 1 });
  const first = await service.submit(request('occupant'));
  const next = request('window'); const stop = Date.now() + 100;
  const queued = await service.submit(next, { deadlineAt: stop });
  assert.equal(queued.deadlineAt, stop);
  assert.equal((await service.submit(next, { deadlineAt: stop + 10000 })).deadlineAt, stop);
  const result = await service.wait(queued.id);
  assert.equal(result.status, 'expired'); assert.equal(result.output, null); assert.deepEqual(result.attempts, []);
  const stopped = service.wait(first.id);
  await service.close();
  assert.equal((await stopped).status, 'canceled'); assert.equal(calls.length, 1);
  hung.resolve(); await turn();
  assert.equal(service.get(first.id).output, null);
});

test('concurrent preparations reserve a bounded slot before I/O, deduplicate, and release their callers on cancel/close', async testContext => {
  const pending = Promise.withResolvers(); let reads = 0, calls = 0;
  const { service } = await setup(testContext, () => { calls++; }, { readInputs: () => { reads++; return pending.promise; } });
  const all = Array.from({ length: 64 }, (_, i) => request('prep' + i));
  const observed = all.map(value => service.submit(value).catch(error => error.code));
  const duplicate = service.submit(all[0]).catch(error => error.code);
  await turn();
  assert.equal(reads, 64);
  await assert.rejects(service.submit(request('overflow')), e => e.code === 'RESOURCE_EXHAUSTED' && e.details.capacity === 64);
  service.cancel(digest(['decision', all[0].requestId]));
  assert.equal(await observed[0], 'CANCELED'); assert.equal(await duplicate, 'CANCELED');
  await service.close(); assert.ok((await Promise.all(observed)).every(code => code === 'CANCELED'));
  pending.resolve([evidence]); await turn();
  assert.equal(calls, 0); assert.equal(service.records.list('decision_job').length, 0);
});

test('429 applies cooldown and pacing to the original retry and following request while another provider runs', async testContext => {
  let now = 1000000;
  const calls = [], tooMany = Object.assign(new Error('too many'), { status: 429, details: { retryAfterMs: 2000 } });
  const { service } = await setup(testContext, input => {
    calls.push(input.requestId);
    if (input.requestId === 'retry/0') throw tooMany;
    return response(input, input.requestId.startsWith('retry/') ? signal : choice);
  }, { clock: () => now });
  service.rateLimits.configure('a', 8, now);
  const retry = request('retry', 'a', now, 120000);
  Object.assign(retry.program, { role: 'signal', maxRetries: 1 }); delete retry.program.choices;
  const first = await service.submit(retry); await turn();
  const pending = service.get(first.id);
  assert.equal(pending.status, 'retrying'); assert.equal(pending.queueState.reason, 'cooldown');
  assert.equal(pending.queueState.nextAt, service.rateLimits.inspect('a', now).nextAt);
  assert.equal(service.rateLimits.inspect('a', now).effectiveRequestsPerMinute, 4);
  assert.equal(pending.attempts[0].code, 'MODEL_RATE_LIMITED');
  const queued = await service.submit(request('after-retry', 'a', now, 120000));
  const b = await service.submit(request('other', 'b', now)); assert.equal((await service.wait(b.id)).status, 'completed');
  now += 2001; service.pump(); assert.equal(service.get(first.id).queueState.reason, 'pacing');
  assert.deepEqual(calls, ['retry/0', 'other/0']);
  const retryAt = service.get(first.id).queueState.nextAt;
  now = retryAt - 1; service.pump(); assert.equal(calls.length, 2);
  now = retryAt; service.pump();
  const done = await service.wait(first.id);
  assert.equal(done.status, 'completed'); assert.deepEqual(done.attempts.map(x => x.status), ['rate_limited', 'completed']);
  assert.equal(done.attempts[1].startedAt, retryAt);
  assert.deepEqual(calls, ['retry/0', 'other/0', 'retry/1']);
  const afterAt = service.get(queued.id).queueState.nextAt;
  assert.equal(afterAt - retryAt, 15000);
  now = afterAt; service.pump();
  assert.equal((await service.wait(queued.id)).attempts[0].startedAt, afterAt);
  assert.deepEqual(calls, ['retry/0', 'other/0', 'retry/1', 'after-retry/0']);
});

test('a full provider spaces its backlog at each gate time and gives waiting strategies turns in FIFO order', async testContext => {
  let now = 2000000;
  const starts = [];
  const { service } = await setup(testContext, input => {
    starts.push({ provider: input.model.provider, id: input.requestId, at: now });
    return response(input);
  }, { clock: () => now });
  const input = (id, strategy = 'burst', provider = 'a') => {
    const value = request(id, provider, now, 240000); value.scope.strategyId = strategy; return value;
  };
  service.rateLimits.configure('a', 5, now);
  for (let i = 0; i < 5; i++) {
    const job = await service.submit(input('seed' + i));
    assert.equal((await service.wait(job.id)).status, 'completed');
  }
  const full = service.rateLimits.inspect('a', now);
  assert.equal(full.reason, 'rpm'); assert.equal(full.effectiveRequestsPerMinute, 4);
  const waiting = new Map();
  for (const [id, strategy] of [['burst-1', 'burst'], ['burst-2', 'burst'], ['burst-3', 'burst'], ['small-1', 'small'], ['small-2', 'small']]) {
    const value = input(id, strategy), job = await service.submit(value);
    waiting.set(id, job.id);
    assert.equal((await service.submit(value)).id, job.id);
  }
  const cutoff = now + 3000;
  const expiring = await service.submit(input('short-window', 'time-boxed'), { deadlineAt: cutoff });
  const other = await service.submit(input('other-provider', 'independent', 'b'));
  assert.equal((await service.wait(other.id)).status, 'completed');
  assert.equal(starts.at(-1).id, 'other-provider/0');
  now = cutoff; service.pump();
  assert.equal((await service.wait(expiring.id)).status, 'expired');
  assert.deepEqual(service.get(expiring.id).attempts, []);

  const aStarts = () => starts.filter(row => row.provider === 'a');
  const order = ['small-1', 'burst-1', 'small-2', 'burst-2', 'burst-3'];
  for (const [index, id] of order.entries()) {
    const gate = service.rateLimits.inspect('a', now);
    assert.equal(gate.reason, index === 0 ? 'rpm' : 'pacing');
    assert.deepEqual(service.get(waiting.get(id)).queueState, { provider: 'a', reason: gate.reason, nextAt: gate.nextAt });
    now = gate.nextAt - 1; service.pump(); await turn();
    assert.equal(aStarts().length, 5 + index);
    now = gate.nextAt; service.pump(); await turn();
    assert.deepEqual(aStarts().at(-1), { provider: 'a', id: id + '/0', at: now });
    const result = service.get(waiting.get(id));
    assert.equal(result.status, 'completed'); assert.deepEqual(result.attempts.map(x => x.startedAt), [now]);
  }
  assert.deepEqual(aStarts().slice(5).map(row => row.id), order.map(id => id + '/0'));
  const resumed = aStarts().slice(5);
  for (let i = 1; i < resumed.length; i++) assert.ok(resumed[i].at - resumed[i - 1].at >= 60000 / 5);
  assert.equal(service.rateLimits.inspect('a', now).effectiveRequestsPerMinute, 5);
});

test('choice reports 429 once, and historical output stays on the simulation clock with a wall timeout', { timeout: 5000 }, async testContext => {
  const never = Promise.withResolvers(); const calls = [];
  const { service } = await setup(testContext, input => {
    calls.push(input.requestId);
    if (input.requestId.startsWith('limit/')) throw 429;
    if (input.requestId.startsWith('history/')) return never.promise.then(() => response(input));
    return response(input);
  });
  const live = request('limit'); const rejected = await service.wait((await service.submit(live)).id);
  assert.equal(rejected.status, 'rate_limited'); assert.equal(rejected.error.code, 'MODEL_RATE_LIMITED');
  assert.equal((await service.submit(live)).status, 'rate_limited');
  const historical = request('history', 'b', 1000, 100);
  historical.mode = 'historical'; historical.scope.runId = 'history';
  historical.simulation = { id: 'simulation', parametersDigest: digest('p'), stateDigest: digest('s'), step: 0, latencyMs: 21 };
  const stopped = await service.wait((await service.submit(historical)).id);
  assert.equal(stopped.status, 'timed_out'); assert.equal(stopped.failedAt.unixMs, 1021); assert.equal(stopped.output, null);
  never.resolve(); await turn();
  const next = structuredClone(historical); next.requestId = 'historical-success'; next.simulation.step = 1;
  next.triggeredAt = t(1021); next.dataCutoffAt = t(1021);
  const saved = await service.wait((await service.submit(next)).id);
  assert.equal(saved.status, 'completed'); assert.equal(saved.output.availableAt.unixMs, 1042);
  assert.deepEqual(calls, ['limit/0', 'history/0', 'historical-success/0']);
});

test('host and SDK timeout errors end a choice with a timed_out receipt', async testContext => {
  const errors = [Object.assign(new Error(), { code: 'TIMEOUT' }), Object.assign(new Error(), { code: 'MODEL_TIMEOUT' }), new DOMException('deadline', 'AbortError')];
  const { service } = await setup(testContext, () => { throw errors.shift(); });
  for (const id of ['host-timeout', 'model-timeout', 'transport-abort']) {
    const record = await service.wait((await service.submit(request(id))).id);
    assert.equal(record.status, 'timed_out'); assert.equal(record.error.code, 'MODEL_TIMEOUT'); assert.equal(record.attempts.length, 1);
  }
});

test('historical captures continue through the rolling minute and pacing with their own short transport timeout', async testContext => {
  let now = 1800000000000; const calls = [];
  const { service } = await setup(testContext, input => { calls.push(input.timeoutMs); return response(input); }, { clock: () => now });
  const history = step => {
    const input = request('capture' + step, 'a', 1000 + 5 * step, 100);
    input.mode = 'historical'; input.simulation = { id: 'batch', step, parametersDigest: digest('p'), stateDigest: digest(step), latencyMs: 1 };
    return input;
  };
  for (let i = 0; i < 10; i++) assert.equal((await service.wait((await service.submit(history(i))).id)).status, 'completed');
  const eleventh = await service.submit(history(10)); await turn();
  const full = service.rateLimits.inspect('a', now);
  assert.deepEqual(service.get(eleventh.id).queueState, { reason: 'rpm', provider: 'a', nextAt: full.nextAt });
  assert.equal(eleventh.deadlineAt, now + 30 * 60000 + 100); assert.equal(calls.length, 10);
  now = full.nextAt; service.pump();
  const result = await service.wait(eleventh.id);
  assert.equal(result.status, 'completed'); assert.equal(result.output.availableAt.unixMs, 1051);
  const twelfth = await service.submit(history(11)); await turn();
  const paced = service.rateLimits.inspect('a', now);
  assert.deepEqual(service.get(twelfth.id).queueState, { reason: 'pacing', provider: 'a', nextAt: paced.nextAt });
  assert.ok(paced.nextAt > now); assert.equal(calls.length, 11);
  now = paced.nextAt; service.pump();
  const nextResult = await service.wait(twelfth.id);
  assert.equal(nextResult.output.availableAt.unixMs, 1056);
  assert.equal(nextResult.attempts[0].startedAt, now); assert.deepEqual(calls, Array(12).fill(100));
});

test('legacy RATE_LIMITED retains the provider and retry clock without resubmitting a choice', async testContext => {
  const { service } = await setup(testContext, () => { throw Object.assign(new Error(), { code: 'RATE_LIMITED', details: { retryAfterMs: 4500 } }); });
  const job = await service.wait((await service.submit(request('legacy-quota'))).id);
  assert.equal(job.status, 'rate_limited'); assert.equal(job.error.details.provider, 'a');
  assert.equal(job.error.details.retryAfterMs, 4500); assert.equal(job.error.details.nextAt, job.queueState.nextAt);
  assert.equal(job.attempts.length, 1);
});
