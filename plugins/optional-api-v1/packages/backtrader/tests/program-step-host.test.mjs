import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hostRoot = process.env.SESAME_HOST_ROOT, python = process.env.SESAME_QUANT_PYTHON;
const packages = fileURLToPath(new URL('../../', import.meta.url));
const soakMs = Math.max(0, Number(process.env.SESAME_BACKTRADER_SOAK_MS) || 0);

test('installed public tools run the same pinned timer program online and through an intrabar replay', {
  skip: !hostRoot || !python, timeout: 180000 + soakMs,
}, async t => {
  const { fixture } = await import(pathToFileURL(join(hostRoot, 'tests/fixture-provider.js')));
  const { createHostContextV2 } = await import(pathToFileURL(join(hostRoot, 'modules/plugins/host-v2/context.js')));
  const app = await fixture();
  t.after(() => app.dispose());
  const runtime = app.runtime, session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const name of ['backtrader', 'strategy-development']) {
    const path = join(workspace, name);
    await cp(join(packages, name), path, { recursive: true });
    const checked = await runtime.plugins.manager.test(session, { path });
    assert.equal(checked.passed, true, JSON.stringify(checked.diagnostics));
    const installed = await runtime.plugins.manager.install(session, { path, digest: checked.digest });
    assert.equal(installed.runtime_status, 'ready', JSON.stringify(installed.diagnostics));
    runtime.plugins.activate(session, installed.id);
  }
  const actor = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  async function call(id, input) {
    const result = await actor.capabilities.invoke('sesame/' + id, input);
    if (result.type === 'result') return result.value;
    for (;;) {
      const { run, reason } = await actor.runs.wait(result.run, { until: 'settled', timeoutMs: 30000 });
      if (reason === 'timeout') continue;
      assert.equal(run.status, 'completed', JSON.stringify(run.error));
      return run.output;
    }
  }
  function data(id, rows) {
    const provenance = { kind: 'demo', references: [] };
    return runtime.contractArtifacts.publish({ id: 'fixture/online-events', version: '1.0.0' }, { operationId: id,
      manifest: { kind: 'data', schemaVersion: '1.0.0', dependencies: [], provenance, content: { format: 'json-rows', path: 'rows.json',
        rowCount: rows.length, columns: Object.keys(rows[0]), provenance },
      blobs: [{ path: 'rows.json', mediaType: 'application/json', ...runtime.contractArtifacts.blob(JSON.stringify(rows)) }] } });
  }
  const strategyId = 'fixture.timer', manifest = { strategyId, entry: 'timer.py:on_event',
    inputs: { bars: { kind: 'bars', symbol: 'SIM', quantityUnit: 'units', binding: 'primary' } }, triggers: ['timer'] };
  const code = ['def on_event(ctx,event):', '    bars = ctx.data.window("bars", count=1)',
    '    if ctx.state.get("sent") or not bars.complete or bars.rows[-1].close != 100: return []',
    '    ctx.state["sent"] = True',
    '    return [{"kind":"order_intent","id":"entry","symbol":"SIM","side":"buy","quantity":"1","orderType":"limit","price":"102"}]'].join('\n');
  await Promise.all([writeFile(join(workspace, 'manifest.json'), JSON.stringify(manifest)), writeFile(join(workspace, 'timer.py'), code)]);
  const research = await call('strategy-development#strategy_development_plan', { operation_id: 'plan-time-window', goal: 'Verify a time-triggered strategy', design: { strategyId } });
  const built = await call('strategy-development#strategy_development_build', { operation_id: 'build-time-window', project_ref: research.projectRef, manifest_path: 'manifest.json', python_path: python });
  const environment = await call('backtrader#backtrader_environment', { action: 'inspect', python_path: python });
  assert.ok(environment.ready);
  await writeFile(join(workspace, 'timer.py'), 'raise AssertionError("mutable workspace copy was used")');
  const at = minutes => new Date(Date.UTC(2026, 0, 5, 9, 30 + minutes)).toISOString();
  const bars = data('candles', [0, 5, 10].map((i, index) => ({ datetime: at(i), open: String(100 + index), high: String(100 + index),
    low: String(100 + index), close: String(100 + index), volume: '5' })));
  const event = { id: 'opening-0932', kind: 'timer', asOf: at(2), payload: { scheduledAt: at(2) } };
  const tape = data('time-window-events', [event]);
  const program = built.implementation.program, pinned = { program_ref: program.ref, adapter_digest: program.adapterDigest };
  const step = await call('backtrader#backtrader_program_step', { ...pinned, instance_id: 'run01', event, data: bars });
  const warmArgs={...pinned,instance_id:'resident01',event,data:bars,worker_mode:'resident'};
  const started=performance.now();
  const warm=await call('backtrader#backtrader_program_step',warmArgs);
  const coldMs=performance.now()-started, samples=[];
  assert.equal(warm.intents.length,step.intents.length);
  for(let i=0;i<3;i++){const before=performance.now();
    const replay=await call('backtrader#backtrader_program_step',{...warmArgs,checkpoint:warm.checkpoint});
    assert.equal(replay.deduplicated,true);assert.deepEqual(replay.checkpoint,warm.checkpoint);samples.push(Math.round(performance.now()-before));
  }
  t.diagnostic('resident host cold ms '+Math.round(coldMs)+' | warm ms '+samples.join(','));
  if (soakMs) {
    const start = performance.now(), elapsed = [], ledger = runtime.runs;
    let checkpoint = warm.checkpoint;
    while (performance.now() - start < soakMs) {
      const i = elapsed.length + 1, mark = performance.now(), asOf = new Date(Date.parse(event.asOf) + i * 1000).toISOString();
      const observation = { ...event, id: 'soak-timer-' + i, asOf, payload: { scheduledAt: asOf } };
      const advanced = await call('backtrader#backtrader_program_step', { ...warmArgs, checkpoint, event: observation });
      elapsed.push(Math.round(performance.now() - mark));
      assert.equal(advanced.eventId, observation.id);
      assert.equal(advanced.deduplicated, false);
      assert.deepEqual(advanced.intents, []);
      assert.deepEqual(advanced.modelRequests, []);
      checkpoint = advanced.checkpoint;
      await delay(750);
    }
    const workers = ledger.list({ capabilityId: 'host.process.exec', limit: 1000 }).filter(run =>
      runtime.store.get('run_invocation', run.id, true)?.input?.argv?.some(arg => arg.endsWith('resident_step.py')));
    t.diagnostic('resident soak '+Math.round(performance.now()-start)+' ms, '+elapsed.length+' checkpointed steps, '+
      workers.length+' supervised workers, slowest step '+Math.max(...elapsed)+' ms');
    if (soakMs > 245000) assert.ok(workers.length >= 2, 'the native worker must roll over at its lifetime limit');
    assert.ok(workers.every(run => run.status !== 'unknown'), 'every supervised resident process must remain healthy');
  }
  assert.equal(step.programDigest, program.digest);
  assert.equal(step.intents.length, 1);
  assert.ok(!Object.hasOwn(step.intents[0], 'brokerOrderId'));
  const duplicate = await call('backtrader#backtrader_program_step', { ...pinned, instance_id: 'run01', event, checkpoint: step.checkpoint });
  assert.ok(duplicate.deduplicated); assert.deepEqual(duplicate.intents, []);
  const simulated = await call('backtrader#backtrader_backtest', { ...pinned, title: 'Intrabar timer', operation_id: 'replay-same-window',
    data: bars, event_stream: tape, config: { capital: '5000', commission: '0', slippage: '0', feed: { timeframe: 'minutes', compression: 5 } } });
  assert.equal(simulated.status, 'completed', JSON.stringify(simulated.diagnostics));
  const result = runtime.contractArtifacts.read(simulated.ref).manifest;
  assert.deepEqual(result.content.eventStream, tape);
  assert.ok(result.dependencies.some(ref => ref.digest === tape.digest));
  const intentTable = result.content.data.find(table => table.id === 'intents').ref;
  const payload = await actor.resources.read(intentTable, { part: 'content', entry: 'rows.json', encoding: 'base64', offset: 0, length: 8192 });
  const [intent] = JSON.parse(Buffer.from(payload.content, 'base64'));
  for (const field of ['asOf', 'eventId', 'module', 'slot', 'symbol', 'side', 'quantity']) assert.equal(intent[field], step.intents[0][field]);
});

