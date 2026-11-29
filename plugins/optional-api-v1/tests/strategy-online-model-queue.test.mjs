import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { DecisionRecords } from '../../api-v1/packages/strategy-authoring/lib/decision-records.js';
import { liveProgramChoice } from '../../api-v1/packages/strategy-authoring/lib/program-choices.js';
import { planDriver } from '../packages/active-trading/lib/plan-driver.js';
import { OnlineScheduler } from '../retired/strategy-development-online/online-scheduler.js';

const start = Date.parse('2026-11-25T14:32:00Z'), iso = n => new Date(n).toISOString();
const account = { accountId: 'synthetic', server: 'fixture-demo', revision: '1' };
const instrument = { sourceId: 'fixture-mt5', instrumentId: 'EURUSD' };
const node = { promptFile: 'choice.md', model: { provider: 'fixture', id: 'test', configurationDigest: digest('model') },
  feedback: 'account', choices: ['pass', 'wait'], timeoutMs: 10000, ttlMs: 24000 };
const program = { manifest: { strategyId: 'test.queue', modelNodes: { gate: node } }, files: { 'choice.md': 'private fixture prompt' } };
const key = digest('frozen decision'), intent = { kind: 'order_intent', symbol: 'EURUSD', side: 'buy', quantity: '0.01' };

function resources() {
  const artifacts = new Map(), contents = new Map();
  let reads = 0;
  function save(id, body, manifest, producer) {
    const ref = { kind: 'resource', schemaVersion: '1.0.0', revision: '1', id, digest: digest([id, body, manifest]) };
    artifacts.set(id, { body, manifest, ref, producer });
    return ref;
  }
  const source = canonical(program), fixed = save('program', source, { kind: 'resource', dependencies: [], provenance: { kind: 'observed' },
    content: { type: 'strategy-development.program', path: 'record.json', digest: digest(source) } }, 'sesame/strategy-development');
  return { fixed, readCount: () => reads, port: {
    async read(ref, { part }) {
      reads++;
      const record = artifacts.get(ref.id);
      if (part === 'manifest') return record.manifest;
      if (part === 'metadata') return { ref, producer: { id: record.producer } };
      return { total: Buffer.byteLength(record.body), content: Buffer.from(record.body).toString('base64') };
    },
    async create(value, options) {
      if (value.kind === 'directory') return { id: options.operationId };
      const content = value.source.content;
      contents.set(value.parent.id, value.source.encoding === 'base64' ? Buffer.from(content, 'base64').toString() : content);
      return { id: options.operationId };
    },
    async publish(root, manifest, { operationId }) {
      const producer = manifest.content.type === 'strategy-program-window' ? 'sesame/strategy-authoring' : 'sesame/active-trading';
      return { ref: save(operationId, contents.get(root.id), manifest, producer) };
    },
  } };
}

async function fixture(t, { window = 30000, loseFirstAck = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const directory = await mkdtemp(join(tmpdir(), 'sesame-choice-queue-')), records = new DecisionRecords(directory);
  const owner = { context: { kind: 'main', storageRoot: directory, sessionId: 'conversation-fixture' } };
  const artifacts = resources(), calls = { submit: 0, observe: 0, market: 0, events: [], orders: [], options: null };
  let jobId;
  const service = { records, get: id => records.get('decision_job', id),
    async submit(request, options) {
      calls.submit++; calls.options = options;
      jobId = digest(['decision', request.requestId]);
      const job = records.put('decision_job', { id: jobId, request, deadlineAt: Math.min(options.deadlineAt, start + node.timeoutMs),
        status: 'queued', queueState: { reason: 'rpm', provider: 'fixture', nextAt: start + 5000 } });
      if (loseFirstAck && calls.submit === 1) throw Object.assign(new Error('lost acknowledgment'), { code: 'UNAVAILABLE' });
      return job;
    } };
  const host = { context: { ownerSessionId: owner.context.sessionId }, resources: artifacts.port, capabilities: { async invoke(id, input) {
    let value;
    if (id.endsWith('#strategy_decision')) {
      calls.observe++;
      value = await liveProgramChoice(host, service, input.request_ref);
    } else {
      assert.ok(id.endsWith('#backtrader_program_step'), id);
      const { event } = input, p = input.checkpoint ?? {}, first = event.kind === 'timer' && !p.asked;
      const modelRequests = [], trace = [];
      calls.events.push(event.kind);
      if (first) modelRequests.push({ node: 'gate', requestKey: key, asOf: event.asOf, epoch: 0, inputsDigest: digest('inputs'),
        scopeKey: digest('scope'), programDigest: digest(program), decisionId: 'first', eventId: event.id, feedback: 'account',
        inputs: ['fixed-window'], windows: [{ ref: 'fixed-window', rows: [], complete: true }] });
      if (event.kind === 'model_result') trace.push({ kind: 'model_result', requestKey: key, node: 'gate',
        usable: event.payload.status === 'completed', expiresAt: event.payload.expiresAt });
      // This callback attempts to open risk during the wait and even after a failed model. Both must be gated.
      value = { status: 'completed', eventId: event.id, adapterDigest: digest('adapter'), programDigest: digest(program), trace,
        checkpoint: { asked: Boolean(first || p.asked) }, modelRequests, intents: (first || p.asked) ? [intent] : [] };
    }
    return { type: 'result', value };
  } } };
  const market={async account() {calls.market++;return {observed_at:Date.now(),orders:[],positions:[],
    balances:[{currency:'USD',available:'100'}],quotes:[{symbol:instrument.instrumentId,quote:{bid:'1.1',ask:'1.1001',source_at:Date.now()}}]};}};
  // Drive today's plan/model code with a controllable clock and durable tick harness.
  const active=planDriver(host,market);
  const driver = { ...active,step:(plan,...args)=>active.step({...plan,epoch:1},...args),operationId:plan=>'op-'+plan.id, dispatch: (_, op) => { calls.orders.push(op); return { status: 'validated' }; } };
  const open = () => new OnlineScheduler(owner, driver, { intervalMs: 50 });
  let scheduler = open();
  t.after(async () => { await scheduler.close(); records.close(); await rm(directory, { recursive: true, force: true }); });
  const plan = scheduler.create(owner, { operationId: 'window', startAt: start, expiresAt: start + window, timerIntervalMs: 1000,
    account, instrument, mode: 'check', timeframe: '5m', pollMs: 200, programRef: artifacts.fixed, adapterDigest: digest('adapter'),
    programDigest: digest(program), modelTimeouts: { gate: node.timeoutMs }, modelBudget: 1, sides: {}, feeds: {},
    seed: { bars: { at: start, end: start } } });
  const tick = async offset => { t.mock.timers.setTime(start + offset); return scheduler.tick(plan.id, driver); };
  await tick(0); await tick(250);
  assert.ok(jobId,JSON.stringify({observed:calls.observe,error:scheduler.read(plan.id).lastError,cursor:scheduler.read(plan.id).cursor?.modelJobs,events:calls.events}));
  return { calls, artifacts, plan, tick, host, service, read: () => scheduler.read(plan.id), get jobId() { return jobId; },
    restart: async () => { await scheduler.close(); scheduler = open(); },
    update: patch => records.update('decision_job', jobId, patch) };
}

test('a queued choice shares one frozen submission while quotes and timers advance; an on-time answer remains usable after restart', async t => {
  const f = await fixture(t), initial = f.read(), reads = f.artifacts.readCount();
  assert.equal(f.calls.submit, 1); assert.equal(f.calls.options.deadlineAt, f.plan.spec.expiresAt);
  const queued = initial.cursor.modelJobs[key];
  assert.equal(queued.jobId, f.jobId); assert.equal(queued.queueReason, 'rpm'); assert.equal(queued.nextCheckAt, start + 5000);
  for (let n = 500; n < 5000; n += 250) await f.tick(n);
  assert.equal(f.calls.observe, 1); assert.ok(f.calls.events.filter(k => k === 'quote').length > 8);
  assert.ok(f.calls.events.filter(k => k === 'timer').length >= 4); assert.ok(f.read().checkpoint.modelBlockedIntents > 8);
  assert.equal(f.calls.orders.length, 0);
  await f.restart();
  f.update({ status: 'completed', output: { choice: 'pass', availableAt: { unixMs: start + 8000 }, expiresAt: { unixMs: start + 24000 } } });
  const final = await f.tick(9000);
  assert.equal(final.status, 'completed', JSON.stringify(final.lastError));
  assert.equal(f.calls.submit, 1); assert.equal(f.calls.observe, 2); assert.equal(f.calls.orders.length, 1);
  assert.equal(final.operation.event.kind, 'model_result'); assert.equal(final.operation.expiresAt, start + 24000);
  assert.equal(f.artifacts.readCount(), reads, 'Bound status must not reread the program, evidence or prompt');
});

test('loss of the submit acknowledgement attaches the same job; another owner cannot look it up', async t => {
  const f = await fixture(t, { loseFirstAck: true });
  assert.equal(f.calls.submit, 1); assert.equal(f.read().cursor.modelJobs[key].jobId, null);
  await f.restart(); await f.tick(1600);
  const pending = f.read().pendingModelRequests[0];
  assert.equal(f.read().cursor.modelJobs[key].jobId, f.jobId); assert.equal(f.calls.submit, 1);
  await assert.rejects(liveProgramChoice({ ...f.host, context: { ownerSessionId: 'a-neighbor' } }, f.service, pending.requestRef));
  assert.equal(f.calls.submit, 1);
});

test('adaptive provider pacing defers the next lookup while independent quotes continue', async t => {
  const f = await fixture(t);
  f.update({ status: 'queued', queueState: { reason: 'pacing', provider: 'fixture', nextAt: start + 9300 } });
  const paced = await f.tick(5000), row = paced.cursor.modelJobs[key];
  assert.equal(row.queueReason, 'pacing'); assert.equal(row.nextCheckAt, start + 9300);
  await f.tick(8100); assert.equal(f.calls.observe, 2); assert.equal(f.calls.submit, 1);
  assert.equal(f.read().operation, null); assert.ok(f.calls.events.includes('quote'));
});

for (const [name, status, change, observeAt] of [
  ['a native provider 429', 'rate_limited', { status: 'failed', error: { code: 'RATE_LIMITED', message: 'private fixture credential' } }, 5000],
  ['provider cooldown beyond the deadline', 'rate_limited', { status: 'rate_limited', error: { code: 'MODEL_RATE_LIMITED' } }, 9500],
  ['a completion exactly on the strict deadline', 'timed_out', { status: 'completed', output: { choice: 'pass', availableAt: { unixMs: start + 10000 }, expiresAt: { unixMs: start + 24000 } } }, 11000],
  ['an on-time answer first observed after its TTL', 'expired', { status: 'completed', output: { choice: 'pass', availableAt: { unixMs: start + 6000 }, expiresAt: { unixMs: start + 9500 } } }, 9750],
  ['a model which remains queued', 'timed_out', { status: 'queued' }, 11000],
]) {
  test(name + ' leaves both the failed decision and later market triggers unable to add risk', async t => {
    const f = await fixture(t); f.update(change);
    await f.tick(observeAt); const after = await f.tick(observeAt + 1500);
    assert.equal(after.cursor.modelJobs[key].status, status); assert.equal(after.checkpoint.modelGates.gate.status, status);
    assert.equal(after.pendingModelRequests.length, 0); assert.equal(after.operation, null); assert.equal(f.calls.orders.length, 0);
    assert.equal(f.calls.submit, 1); assert.ok(!JSON.stringify(after.cursor.modelJobs).includes('private fixture'));
  });
}

test('a window ending while the request is delayed records its reason and performs no further provider calls', async t => {
  const f = await fixture(t, { window: 3000 });
  assert.equal(f.calls.options.deadlineAt, start + 3000);
  const expired = await f.tick(3100), row = expired.cursor.modelJobs[key];
  assert.equal(expired.status, 'expired'); assert.equal(row.code, 'WINDOW_EXPIRED'); assert.equal(row.queueReason, 'rpm');
  assert.equal(row.nextCheckAt, null); assert.equal(f.calls.orders.length, 0); assert.equal(f.calls.observe, 1);
});
