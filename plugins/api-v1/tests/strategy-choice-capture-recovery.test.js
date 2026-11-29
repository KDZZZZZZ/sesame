import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as turn } from 'node:timers/promises';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { captureProgramChoices } from '../packages/strategy-authoring/lib/program-choices.js';
import { AgentDecisionService } from '../packages/strategy-authoring/lib/agent-decisions.js';
import { DecisionRecords } from '../packages/strategy-authoring/lib/decision-records.js';

const model = { provider: 'fixture', id: 'model', configurationDigest: digest('model') };
const asOf = '2024-06-01T12:00:00.000Z';
const key = id => digest(['choice', id]);
function ref(id, kind) { return { id, kind, digest: digest(id), revision: '1', schemaVersion: '1.0.0' }; }
async function fixture(t, ids) {
  const root = await mkdtemp(join(tmpdir(), 'strategy-choices-')), storage = new DecisionRecords(root);
  const traceRef = ref('trace', 'data'), programRef = ref('program', 'resource'), resultRef = ref('result', 'strategy.result');
  const program = { version: 1, runtimeVersion: 'strategy-ctx-v1', files: { 'prompt.md': 'Read only the frozen facts.' }, manifest: {
    strategyId: 's', modelNodes: { gate: { feedback: 'market', choices: ['pass', 'wait'], promptFile: 'prompt.md', model, ttlMs: 10000, timeoutMs: 5000 } } } };
  const programDigest = digest(program), source = canonical(program);
  const trace = ids.map(id => { const window = { ref: digest(['row', id]), complete: true, rows: [{ price: '10' }] };
    return { kind: 'model_request', node: 'gate', feedback: 'market', eventId: id, decisionId: 'check', epoch: 0, asOf,
      requestKey: key(id), programDigest, inputsDigest: digest([window.ref]), scopeKey: digest('market'), inputs: [window.ref], windows: [window] }; });
  const archive = new Map(), temporary = new Map(), calls = [], controls = {};
  function save(r, producer, content, bytes = '', dependencies = []) { archive.set(r.id, { ref: r, producer, content, bytes, dependencies }); }
  save(traceRef, 'sesame/backtrader', { format: 'json-rows', path: 'rows.json', rowCount: trace.length }, JSON.stringify(trace));
  save(programRef, 'sesame/strategy-development', { type: 'strategy-development.program', path: 'record.json', digest: digest(source) }, source);
  save(resultRef, 'sesame/backtrader', { programDigest, programRef, status: 'completed', data: [{ id: 'program_trace', ref: traceRef }] }, '', [traceRef, programRef]);
  const host = { resources: {
    async read(r, query) {
      const data = archive.get(r.id); assert.ok(data, r.id);
      if (query.part === 'manifest') return { kind: r.kind, content: data.content, dependencies: data.dependencies };
      if (query.part === 'metadata') return { ref: r, producer: { id: data.producer } };
      return { total: Buffer.byteLength(data.bytes), content: Buffer.from(data.bytes).toString('base64') };
    },
    async create(item, { operationId }) {
      if (item.kind === 'file') temporary.set(item.parent.id + '/' + item.name, Buffer.from(item.source.content, 'base64').toString());
      return { id: operationId };
    },
    async publish(dir, manifest, { operationId }) {
      const data = temporary.get(dir.id + '/' + manifest.content.path);
      if (manifest.content.type === 'strategy-program-window') controls.evidence?.(JSON.parse(data).eventId);
      else controls.publish?.();
      const result = ref(operationId, manifest.kind);
      const prior = archive.get(result.id); if (prior) assert.equal(prior.bytes, data);
      save(result, 'sesame/strategy-authoring', manifest.content, data, manifest.dependencies);
      return { ref: result };
    },
  } };
  const nameOf = requestId => ids.find(id => requestId.startsWith('program-choice:' + key(id)));
  const service = new AgentDecisionService({ records: storage, models: () => [model],
    readInputs: async req => { controls.prepare?.(nameOf(req.requestId)); return req.inputs; }, verifyRefs: async () => {},
    complete: async req => { const id = nameOf(req.requestId); calls.push(id); await controls.complete?.(id);
      return { model, text: JSON.stringify({ choice: 'wait', reason: 'Frozen fixture', evidence: [req.input.inputs[0].ref] }) }; } });
  t.after(async () => { await service.close(); storage.close(); await rm(root, { recursive: true, force: true }); });
  const input = { operation_id: 'capture', result_ref: resultRef, max_requests: ids.length, latency_ms: 5 };
  return { service, host, controls, calls, input, run: (args = input, signal) => captureProgramChoices(host, service, args, signal) };
}

test('partial evidence and preparation errors resume the same capture; successful and terminal provider jobs never resubmit', async t => {
  const f = await fixture(t, ['evidence', 'prepare', 'terminal', 'success']);
  f.controls.evidence = id => { if (id === 'evidence') throw Object.assign(new Error('private archive diagnostic'), { code: 'EIO' }); };
  f.controls.prepare = id => { if (id === 'prepare') throw Object.assign(new Error('private provider credential'), { code: 'UNTRUSTED_PRIVATE_VALUE' }); };
  f.controls.complete = id => { if (id === 'terminal') throw Object.assign(new Error('private transport'), { code: 'MODEL_UNAVAILABLE' }); };
  const first = await f.run(); assert.equal(first.rows, 1); assert.equal(first.selected, 4);
  assert.deepEqual(first.failed.map(e => [e.requestKey, e.stage, e.recovery, e.attempted, e.code]), [
    [key('evidence'), 'evidence', 'retry_same_request', false, 'EIO'], [key('prepare'), 'prepare', 'retry_same_request', false, 'MODEL_PREPARATION_FAILED'],
    [key('terminal'), 'status', 'terminal', true, 'MODEL_UNAVAILABLE']]);
  assert.doesNotMatch(JSON.stringify(first), /private|UNTRUSTED/i); assert.deepEqual(f.calls, ['terminal', 'success']);
  delete f.controls.evidence; delete f.controls.prepare; delete f.controls.complete;
  const recovered = await f.run(); assert.equal(recovered.rows, 3); assert.equal(recovered.failed.length, 1);
  assert.notEqual(recovered.model_timeline.digest, first.model_timeline.digest);
  assert.deepEqual(await f.run(), recovered); assert.deepEqual(f.calls, ['terminal', 'success', 'evidence', 'prepare']);
  assert.equal(JSON.parse(Buffer.from((await f.host.resources.read(first.model_timeline, { part: 'content' })).content, 'base64')).length, 1);
});

test('capture cancellation and final publication errors preserve exact completed and in-flight job identities', async t => {
  const f = await fixture(t, ['slow', 'next']), requested = Promise.withResolvers(), reply = Promise.withResolvers();
  f.controls.complete = id => { if (id === 'slow') { requested.resolve(); return reply.promise; } };
  const abort = new AbortController(), work = f.run(f.input, abort.signal);
  await requested.promise; await turn(); abort.abort(new DOMException('operator canceled', 'AbortError'));
  await assert.rejects(work, { name: 'AbortError' }); assert.deepEqual(f.calls, ['slow']);
  reply.resolve(); await turn();
  f.controls.publish = () => { throw Object.assign(new Error('archive broken'), { code: 'EIO' }); };
  await assert.rejects(f.run(), { code: 'EIO' }); assert.deepEqual(f.calls, ['slow', 'next']);
  delete f.controls.publish;
  assert.equal((await f.run()).rows, 2); assert.deepEqual(f.calls, ['slow', 'next']);
});

test('a previously accepted job with missing status remains lookup-only and global input limits never invoke a provider', async t => {
  const f = await fixture(t, ['one', 'two']);
  await assert.rejects(f.run({ ...f.input, max_requests: 1 }), /exceed max_requests/);
  await assert.rejects(f.run({ ...f.input, request_keys: [key('unknown')] }), /missing from the selected trace/);
  assert.deepEqual(f.calls, []);
  f.controls.evidence = () => { throw Object.assign(new Error('owner changed'), { code: 'FORBIDDEN' }); };
  await assert.rejects(f.run(), { code: 'FORBIDDEN' }); assert.deepEqual(f.calls, []); delete f.controls.evidence;
  const wait = f.service.wait.bind(f.service), jobId = digest(['decision', 'program-choice:' + key('one')]);
  f.service.wait = async (id, signal) => { const result = await wait(id, signal); if (id === jobId) throw Error('private read error'); return result; };
  const partial = await f.run(); assert.equal(partial.rows, 1); assert.equal(partial.failed[0].recovery, 'lookup_job');
  assert.equal(partial.failed[0].code, 'JOB_READ_FAILED'); assert.deepEqual(f.calls, ['one', 'two']);
  f.service.records.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('decision_job', jobId);
  f.service.wait = wait;
  const lost = await f.run(); assert.equal(lost.rows, 1); assert.equal(lost.failed[0].code, 'JOB_NOT_FOUND');
  assert.equal(lost.failed[0].recovery, 'lookup_job'); assert.deepEqual(f.calls, ['one', 'two']);
  const otherOperation = await f.run({ ...f.input, operation_id: 'new-inspection' });
  assert.equal(otherOperation.failed[0].recovery, 'lookup_job'); assert.deepEqual(f.calls, ['one', 'two']);
});
