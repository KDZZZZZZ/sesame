import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.SESAME_HOST_ROOT;
test('decision tools use the real host inference port, persistent namespace and artifact publication', { skip: !root, timeout: 90000 }, async t => {
  const load = path => import(pathToFileURL(join(root, path)));
  await load('modules/plugins/sdk-loader.js');
  const { Store } = await load('modules/agent/store.js'), { Runtime } = await load('modules/agent/runtime.js');
  const { createHostContextV2 } = await load('modules/plugins/host-v2/context.js');
  const { invokeValue } = await import('@sesame/plugin-sdk/capabilities');
  const directory = mkdtempSync(join(tmpdir(), 'sesame-decisions-host-'));
  const store = new Store(join(directory, 'store'));
  const runtime = await new Runtime(store, { piDir: join(directory, 'pi'), officialPluginsDirectory: join(directory, 'empty') }).init();
  t.after(async () => { await runtime.close(); store.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 8 }); });
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const name of ['workspace', 'strategy-authoring']) {
    if (!runtime.plugins.entries.has('sesame/' + name)) {
      const draft = join(workspace, 'draft-' + name);
      cpSync(new URL('../packages/' + name + '/', import.meta.url), draft, { recursive: true });
      const inspected = await runtime.plugins.manager.test(session, { path: draft });
      assert.equal(inspected.passed, true, JSON.stringify(inspected.diagnostics));
      const installed = await runtime.plugins.manager.install(session, { path: draft, digest: inspected.digest });
      assert.equal(installed.runtime_status, 'ready', JSON.stringify(installed.diagnostics));
    }
    runtime.plugins.activate(session, 'sesame/' + name);
  }
  const api = runtime.contractArtifacts, entry = { id: 'fixture/decisions', version: '1.0.0', digest: 'sha256:' + 'a'.repeat(64) };
  const evidence = api.publish(entry, { operationId: 'demo-evidence', manifest: { kind: 'resource', schemaVersion: '1.0.0', content: { close: '65000' }, dependencies: [], blobs: [], provenance: { kind: 'demo', references: [] } } });
  const model = { provider: 'fixture', id: 'fixed', api: 'fixture', maxTokens: 4096 };
  const firstStarted = Promise.withResolvers(), finishFirst = Promise.withResolvers();
  let calls = 0, throttled = false;
  runtime.modelRuntime = { getModels: () => [model], getModel: () => model, hasConfiguredAuth: () => true };
  runtime.sessionModels = { async completeSimple(selected, context, options) {
    calls++;
    assert.equal(selected.id, 'fixed');
    if (calls === 1) {
      firstStarted.resolve();
      await finishFirst.promise;
      assert.equal(options.signal.aborted, false, 'Closing a short status/submission call must not cancel the accepted decision');
    }
    if (throttled) throw Object.assign(new Error('Throttled'), { status: 429, headers: { 'retry-after': '3' } });
    const input = JSON.parse(context.messages.at(-1).content);
    assert.equal(input.inputs[0].content.close, '65000');
    return { provider: 'fixture', model: 'fixed', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ direction: 'flat', reason: 'Fictional test observation', evidence: [evidence] }) }], usage: { input: 10, output: 10 } };
  } };
  const host = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  const call = (args, options) => invokeValue(host, 'sesame/strategy-authoring#strategy_decision', args, options);
  assert.equal((await call({ action: 'limits', provider: 'fixture' })).providers[0].requestsPerMinute, 10);
  await call({ action: 'set_limits', provider: 'fixture', requests_per_minute: 6 });
  const models = await call({ action: 'models' }), now = Date.now();
  const request = { schemaVersion: '1.0.0', requestId: 'host-request', scope: { strategyId: 'strategy', runId: 'run', account: { connectionId: 'demo', accountId: '1' }, instrument: { sourceId: 'demo', instrumentId: 'BTC' } }, channel: 'alpha', mode: 'live',
    triggeredAt: { basis: 'utc', unixMs: now }, dataCutoffAt: { basis: 'utc', unixMs: now }, inputs: [{ ref: evidence, availableAt: { basis: 'utc', unixMs: now } }],
    program: { id: 'alpha', version: '1', role: 'signal', feedback: 'market', model: models.models[0], prompt: 'Return a structured fixture decision.', ttlMs: 30000, maxInputAgeMs: 60000, maxTokens: 1000, timeoutMs: 5000, failurePolicy: 'halt_new_risk' } };
  writeFileSync(join(workspace, 'request.json'), JSON.stringify(request));
  const monitor = new AbortController();
  const started = await call({ action: 'submit', request_path: 'request.json' }, { signal: monitor.signal });
  assert.equal(started.status, 'queued');
  await firstStarted.promise;
  monitor.abort();
  finishFirst.resolve();
  const completed = await call({ action: 'status', job_id: started.id, wait: true }); assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
  const timeline = await call({ action: 'timeline', job_id: started.id, as_of_ms: Date.now(), output_path: 'timeline.json', operation_id: 'timeline-evidence' });
  assert.equal(timeline.signals.length, 1); assert.equal(calls, 1); assert.equal(runtime.inferenceCalls, 0);
  assert.equal(api.read(timeline.evidence).manifest.provenance.kind, 'demo');
  assert.equal(JSON.parse(readFileSync(join(workspace, 'timeline.json'))).digest, timeline.digest);
  const preResponse = await call({ action: 'timeline', job_id: started.id, as_of_ms: now - 1, operation_id: 'before-response' });
  assert.equal(preResponse.signals.length, 0);
  const publication = api.read(preResponse.evidence), jobsBlob = publication.manifest.blobs.find(blob => blob.path === 'requests.json');
  assert.deepEqual(JSON.parse(api.readBlob(jobsBlob).toString()), [], 'An earlier export must not contain future request results');

  const historical = structuredClone(request); historical.requestId = 'historical-host'; historical.mode = 'historical'; historical.scope.runId = 'historical-run';
  historical.triggeredAt.unixMs = historical.dataCutoffAt.unixMs = historical.inputs[0].availableAt.unixMs = 1000;
  historical.simulation = { id: 'path', parametersDigest: `sha256:${'c'.repeat(64)}`, stateDigest: `sha256:${'d'.repeat(64)}`, step: 0, latencyMs: 18 };
  writeFileSync(join(workspace, 'historical.json'), JSON.stringify(historical));
  const historyJob = await call({ action: 'submit', request_path: 'historical.json', wait: true }); assert.equal(historyJob.status, 'completed');
  const historyBefore = await call({ action: 'timeline', job_id: historyJob.id, as_of_ms: 1018 });
  await assert.rejects(() => call({ action: 'invalidate', job_id: historyJob.id }), /explicit UTC asOf/);
  await assert.rejects(() => call({ action: 'invalidate', job_id: historyJob.id, as_of_ms: 1017 }), /backwards/);
  const invalidated = await call({ action: 'invalidate', job_id: historyJob.id, as_of_ms: 1020 }); assert.equal(invalidated.invalidatedAt, 1020);
  const historyAfter = await call({ action: 'timeline', job_id: historyJob.id, as_of_ms: 1020 }); assert.equal(historyAfter.effective.length, 0);
  assert.deepEqual(await call({ action: 'timeline', job_id: historyJob.id, as_of_ms: 1018 }), historyBefore);

  throttled = true;
  const recent = structuredClone(request), now2 = Date.now();
  recent.requestId = 'real-host-429';
  recent.triggeredAt.unixMs = recent.dataCutoffAt.unixMs = recent.inputs[0].availableAt.unixMs = now2;
  writeFileSync(join(workspace, '429.json'), JSON.stringify(recent));
  const rejected = await call({ action: 'submit', request_path: '429.json', wait: true });
  assert.equal(rejected.status, 'rate_limited', JSON.stringify(rejected.error));
  assert.equal(rejected.output, null);
  assert.equal(rejected.error.code, 'MODEL_RATE_LIMITED');
  const [budget] = (await call({ action: 'limits' })).providers;
  assert.equal(budget.used, 3);
  assert.equal(budget.reason, 'cooldown');
  assert.equal(budget.requestsPerMinute, 6);
  assert.equal(budget.effectiveRequestsPerMinute, 3);
  assert.equal(budget.minIntervalMs, 20000);
  assert.ok(budget.cooldownUntil >= now2 + 3000 && budget.cooldownUntil <= Date.now() + 3000);
  recent.requestId = 'window-shorter-than-cooldown';
  recent.channel = 'independent-window';
  recent.triggeredAt.unixMs = recent.dataCutoffAt.unixMs = recent.inputs[0].availableAt.unixMs = Date.now();
  recent.program.timeoutMs = 600;
  writeFileSync(join(workspace, 'queued.json'), JSON.stringify(recent));
  const short = await call({ action: 'submit', request_path: 'queued.json', wait: true });
  assert.equal(short.status, 'timed_out');
  assert.deepEqual(short.attempts, []);
  assert.equal(short.output, null);
  assert.equal(calls, 3);
});
