import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describeProgram } from '../program.js';

const hostRoot = process.env.SESAME_HOST_ROOT, python = process.env.SESAME_QUANT_PYTHON;
const packages = fileURLToPath(new URL('../../', import.meta.url));
const manifest = {
  strategyId: 'research.program', implementation: { program: { entry: 'signal.py:on_event' } },
  modules: [{ id: 'execution', entry: 'execution.py:execute' }],
  inputs: { prices: { kind: 'bars', symbol: 'SIM', quantityUnit: 'units' }, news: { kind: 'semantic_events' } },
  parameters: { size: 1 }, triggers: ['bar_closed'],
  modelNodes: { filter: { modelBinding: 'archived', promptFile: 'filter.md', choices: ['pass', 'wait'], fallbackChoice: 'wait',
    feedback: 'market', timeoutMs: 100, ttlMs: 200 } },
};

test('build requires portable distinct files, implemented modules, bounded model outputs and unambiguous primary bars', () => {
  assert.deepEqual(describeProgram(manifest).paths, ['execution.py', 'filter.md', 'signal.py']);
  for (const inputs of [{}, {book:{kind:'quotes'}}, {alerts:{kind:'semantic_events'}}]) {
    assert.doesNotThrow(()=>describeProgram({...manifest,symbol:'SIM',triggers:['timer','quote','semantic_event'],inputs}));
  }
  for (const changes of [{ files: ['../outside.py'] }, { files: ['Signal.py'] }, { files: ['nul.py'] },
    { modules: [{ id: 'unbound' }] }, { inputs: { first: { kind: 'bars' }, second: { kind: 'bars' } } },
    { modelNodes: { filter: { ...manifest.modelNodes.filter, fallbackChoice: 'unconfigured' } } }]) {
    assert.throws(() => describeProgram({ ...manifest, ...changes }), { code: 'INVALID_ARGUMENT' });
  }
});

test('installed public tools compile a program, verify events, optimize, and replay untouched held-out evidence after source edits', {
  skip: !hostRoot || !python, timeout: 180000,
}, async t => {
  const { Store } = await import(pathToFileURL(join(hostRoot, 'modules/agent/store.js')));
  const { Runtime } = await import(pathToFileURL(join(hostRoot, 'modules/agent/runtime.js')));
  const { createHostContextV2 } = await import(pathToFileURL(join(hostRoot, 'modules/plugins/host-v2/context.js')));
  const directory = await mkdtemp(join(tmpdir(), 'sesame-program-native-'));
  const store = new Store(join(directory, 'app'));
  const runtime = await new Runtime(store, { piDir: join(directory, 'pi'), officialPluginsDirectory: join(directory, 'empty') }).init();
  t.after(async () => { await runtime.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  const model = { provider: 'program-fixture', id: 'decision', api: 'fixture', maxTokens: 4096 };
  const providerInputs = [];
  runtime.modelRuntime = { getModels: () => [model], getModel: () => model, hasConfiguredAuth: () => true };
  runtime.sessionModels = { async completeSimple(selected, context) {
    assert.equal(selected.id, model.id);
    const input = JSON.parse(context.messages[1].content), evidence = input.inputs[0];
    providerInputs.push(JSON.parse(evidence.files[0].content));
    return { provider: model.provider, model: model.id, stopReason: 'stop', content: [{ type: 'text',
      text: JSON.stringify({ choice: 'pass', reason: 'Observed published fixture disclosure', evidence: [evidence.ref] }) }], usage: { input: 20, output: 10 } };
  } };
  for (const name of ['backtrader', 'strategy-development', 'strategy-authoring']) {
    const draft = join(workspace, 'draft-' + name);
    const source = name === 'strategy-authoring' ? join(packages, '..', '..', 'api-v1', 'packages', name) : join(packages, name);
    await cp(source, draft, { recursive: true });
    const checked = await runtime.plugins.manager.test(session, { path: draft });
    assert.equal(checked.passed, true, JSON.stringify(checked.diagnostics));
    const installed = await runtime.plugins.manager.install(session, { path: draft, digest: checked.digest });
    assert.equal(installed.runtime_status, 'ready', JSON.stringify(installed.diagnostics));
    runtime.plugins.activate(session, installed.id);
  }
  const actor = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  async function call(name, args) {
    const started = await actor.capabilities.invoke('sesame/strategy-development#strategy_development_' + name, args);
    if (started.type === 'result') return started.value;
    for (;;) {
      const { run, reason } = await actor.runs.wait(started.run, { until: 'settled', timeoutMs: 30000 });
      if (reason === 'timeout') continue;
      assert.equal(run.status, 'completed', JSON.stringify(run.error));
      return run.output;
    }
  }
  function dataset(name, rows, extra = {}) {
    const blob = runtime.contractArtifacts.blob(JSON.stringify(rows));
    return runtime.contractArtifacts.publish({ id: 'fixture/demo-evidence', version: '1.0.0', digest: 'sha256:' + 'a'.repeat(64) }, {
      operationId: name, manifest: { kind: 'data', schemaVersion: '1.0.0', content: { format: 'json-rows', path: 'rows.json',
        rowCount: rows.length, columns: Object.keys(rows[0] ?? {}), provenance: { kind: 'demo', ...extra } },
      dependencies: [], blobs: [{ path: 'rows.json', mediaType: 'application/json', ...blob }] },
    });
  }
  const timestamp = day => new Date(Date.UTC(2025, 0, day)).toISOString();
  const bars = start => Array.from({ length: 6 }, (_, i) => ({ datetime: timestamp(start + i), open: String(100 + i), high: String(102 + i),
    low: String(99 + i), close: String(101 + i), volume: '10' }));
  const development = dataset('dev', bars(1)), holdout = dataset('hold', bars(15));
  const news = day => dataset('news-' + day, [{ id: 'filing', availableAt: timestamp(day), eventTime: timestamp(day), headline: 'Published' }],
    { coverage: { complete: true, from: timestamp(day - 3), to: timestamp(day + 8), gaps: [] } });
  const devNews = news(1), holdoutNews = news(15);
  const source = [
    'from datetime import timedelta', 'def on_event(ctx, event):',
    '    prices = ctx.data.window("prices", count=2)',
    '    disclosures = ctx.semantic.window("news", since=ctx.clock.as_of - timedelta(days=2))',
    '    if prices.complete and disclosures.complete and disclosures.rows and not ctx.state.get("entered"):',
    '        ctx.state["entered"] = True', '        return [{"kind": "signal", "direction": "long"}]', '    return []',
  ].join('\n');
  await Promise.all([
    writeFile(join(workspace, 'strategy.json'), JSON.stringify(manifest)), writeFile(join(workspace, 'filter.md'), '固定模板'),
    writeFile(join(workspace, 'signal.py'), source), writeFile(join(workspace, 'execution.py'), [
      'def execute(ctx, event):', '    if any(row["kind"] == "signal" for row in event.outputs):',
      '        return [{"kind":"order_intent","side":"buy","symbol":"SIM","quantity":str(ctx.parameters.size),"quantityUnit":"units","orderType":"limit","price":"107"}]',
      '    return []',
    ].join('\n')),
  ]);
  const planned = await call('plan', { operation_id: 'project', goal: '研究模拟标的的开仓条件。', design: {
    strategyId: manifest.strategyId, program_modules: [{ id: 'execution', entry: 'execution.py:execute' }],
  } });
  assert.ok(planned.gaps.some(gap => gap.code === 'missing_program_module'));
  const build = { project_ref: planned.projectRef, manifest_path: 'strategy.json', python_path: python };
  const built = await call('build', { ...build, operation_id: 'build' });
  const program = built.implementation.program;
  assert.equal(program.runtimeVersion, 'strategy-ctx-v1');
  assert.ok(!built.gaps.some(gap => gap.code === 'missing_program_module'));
  assert.match(program.adapterDigest, /^sha256:/);
  assert.equal(program.entry, 'signal.py:on_event');
  const config = { capital: '10000', commission: '0.001', slippage: '0.0002', feed: { timeframe: 'days', compression: 1 } };
  const verified = await call('verify', { operation_id: 'verify', project_ref: built.projectRef,
    program_fixture: { data: development, program_inputs: { news: devNews }, config, python_path: python } });
  assert.equal(verified.assessment.status, 'observed', JSON.stringify(verified.assessment));
  assert.ok(verified.assessment.eventCount >= 6);
  const native = runtime.contractArtifacts.read(verified.assessment.resultRef).manifest.content;
  assert.deepEqual(native.programRef, program.ref);
  const readRows = async ref => {
    const { manifest: m } = runtime.contractArtifacts.read(ref);
    const part = await actor.resources.read(ref, { part: 'content', entry: m.content.path, encoding: 'base64', offset: 0, length: 262144 });
    return JSON.parse(Buffer.from(part.content, 'base64'));
  };
  assert.equal((await readRows(verified.assessment.intentsRef)).length, 1);
  assert.ok((await readRows(native.data.find(table => table.id === 'orders').ref)).some(row => row.status === 'Completed'));
  await writeFile(join(workspace, 'signal.py'), 'this is invalid Python syntax !!!');
  await assert.rejects(call('build', { ...build, operation_id: 'bad-build' }), /compil|syntax/i);
  const search = await call('backtest', { project_ref: built.projectRef, operation_id: 'search', experiment: {
    backend: 'backtrader', development, program_inputs: { news: devNews }, holdout_program_inputs: { news: holdoutNews }, config,
    python_path: python, objective: { metric: 'netReturn', direction: 'maximize' }, parameter_space: { size: [1, 2] }, max_trials: 2,
  } });
  assert.equal(search.experiment.status, 'selected', JSON.stringify(search.experiment.gaps));
  assert.equal(search.experiment.counts.completed, 2); assert.equal(search.experiment.best.parameters.size, 2);
  const confirmed = await call('backtest', { project_ref: search.projectRef, operation_id: 'confirm', experiment: {
    backend: 'backtrader', selection_ref: search.experiment.selectionRef, holdout, python_path: python,
  } });
  assert.equal(confirmed.experiment.status, 'completed', JSON.stringify(confirmed.experiment.gaps));
  const result = runtime.contractArtifacts.read(confirmed.experiment.holdout.resultRef).manifest.content;
  assert.deepEqual(result.programInputs, { news: holdoutNews }); assert.deepEqual(result.programRef, program.ref);
  assert.equal(result.adapterDigest, program.adapterDigest);
  const reopened = await call('read', { project_ref: confirmed.projectRef });
  assert.equal(reopened.validation.strategy.nativeScope, 'strategy_program_backtrader');
  assert.equal(reopened.project.implementation.program.digest, program.digest);
  assert.equal(await readFile(join(workspace, 'signal.py'), 'utf8'), 'this is invalid Python syntax !!!');

  // Exercise the installed public decision service and inference port. Only the provider transport is a fixture.
  async function decision(args) {
    const value = await actor.capabilities.invoke('sesame/strategy-authoring#strategy_decision', args);
    assert.equal(value.type, 'result'); return value.value;
  }
  const selected = (await decision({ action: 'models' })).models.find(row => row.provider === model.provider && row.id === model.id);
  assert.ok(selected?.configurationDigest);
  const gated = { ...manifest, triggers: ['bar_closed', 'model_result'], modelBindings: { archived: selected },
    modelNodes: { filter: { ...manifest.modelNodes.filter, timeoutMs: 10000, ttlMs: 3 * 86400000 } } };
  await Promise.all([writeFile(join(workspace, 'strategy.json'), JSON.stringify(gated)), writeFile(join(workspace, 'signal.py'), [
    'from datetime import timedelta', 'def on_event(ctx, event):', '    if event.kind == "model_result":',
    '        return [{"kind":"signal"}] if event.usable and event.choice == "pass" else []',
    '    if ctx.state.get("asked"): return []', '    bars = ctx.data.window("prices", count=2)',
    '    news = ctx.semantic.window("news", since=ctx.clock.as_of - timedelta(days=2))',
    '    if bars.complete and news.complete and news.rows:',
    '        ctx.state["asked"] = True', '        ctx.model.choose("filter", inputs=[bars.ref, news.ref], decision_id=event.id)', '    return []',
  ].join('\n'))]);
  const fixed = (await call('build', { ...build, operation_id: 'gated-build' })).projectRef;
  const disclosures = dataset('delayed-filings', [
    { id: 'early', eventTime: timestamp(1), availableAt: timestamp(1), headline: 'KNOWN-FILING' },
    { id: 'late', eventTime: timestamp(1), availableAt: timestamp(4), headline: 'FUTURE-EVIDENCE-SENTINEL' },
  ], { coverage: { complete: true, from: timestamp(-1), to: timestamp(10), gaps: [] } });
  const fixture = { data: development, program_inputs: { news: disclosures }, config, python_path: python };
  const replay = (id, timeline) => call('verify', { project_ref: fixed, operation_id: id,
    program_fixture: { ...fixture, ...(timeline ? { model_timeline: timeline } : {}) } }).then(answer => answer.assessment);
  const missing = await replay('before-collection');
  assert.equal(missing.counts.model_request, 1); assert.equal((await readRows(missing.intentsRef)).length, 0);
  assert.equal(providerInputs.length, 0);
  const capture = { action: 'capture_choices', result_ref: missing.resultRef, operation_id: 'historical-choices', max_requests: 1, latency_ms: 2500 };
  const captured = await decision(capture);
  assert.deepEqual(captured.failed, []); assert.equal(captured.rows, 1); assert.equal(providerInputs.length, 1);
  assert.ok(JSON.stringify(providerInputs[0]).includes('KNOWN-FILING'));
  assert.ok(!JSON.stringify(providerInputs[0]).includes('FUTURE-EVIDENCE-SENTINEL'));
  const [recorded] = await readRows(captured.model_timeline);
  assert.equal(recorded.choice, 'pass'); assert.equal(Date.parse(recorded.availableAt) - Date.parse(recorded.asOf), 2500);
  const replayed = await replay('after-collection', captured.model_timeline);
  const filled = runtime.contractArtifacts.read(replayed.resultRef).manifest.content;
  const [intent] = await readRows(replayed.intentsRef);
  assert.ok(intent); assert.equal(replayed.counts.model_request, 1);
  const fills = (await readRows(filled.data.find(t => t.id === 'orders').ref)).filter(order => order.status === 'Completed');
  assert.equal(fills.length, 1);
  assert.ok(Date.parse(fills[0].executedTime) >= Date.parse(recorded.availableAt));
  assert.deepEqual((await decision(capture)).model_timeline, captured.model_timeline);
  assert.equal(providerInputs.length, 1);
});
