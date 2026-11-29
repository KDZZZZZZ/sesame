import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { legacySnapshot } from './financial-research-legacy-fixture.mjs';
import { closeRecords as closeLegacy } from '../packages/financial-research/records.js';

const root = process.env.SESAME_HOST_ROOT;
const pluginId = 'sesame/web-sources';

test('installed web-sources queries SEC and FMP, then reopens current and retired evidence after restart without credentials or requests', { skip: !root, timeout: 90000 }, async t => {
  const { Store } = await import(pathToFileURL(join(root, 'modules/agent/store.js')));
  const { Runtime } = await import(pathToFileURL(join(root, 'modules/agent/runtime.js')));
  const { createHostContextV2 } = await import(pathToFileURL(join(root, 'modules/plugins/host-v2/context.js')));
  const directory = await mkdtemp(join(tmpdir(), 'web-sources-host-restart-'));
  let store, runtime;
  const open = async () => {
    store = new Store(join(directory, 'app'));
    runtime = new Runtime(store, { piDir: join(directory, 'pi'), officialPluginsDirectory: join(directory, 'empty') });
    await runtime.init();
  };
  const close = async () => {
    await runtime?.close(); runtime = null;
    store?.close(); store = null;
  };
  const context = name => createHostContextV2(runtime, runtime.plugins.entry(name), 'conv_main');
  const install = async name => {
    const path = join(runtime.workspaces.root('conv_main'), name + '-draft');
    await cp(fileURLToPath(new URL('../packages/' + name + '/', import.meta.url)), path, { recursive: true });
    const checked = await runtime.plugins.manager.test('conv_main', { path });
    assert.equal(checked.passed, true, JSON.stringify(checked));
    const installed = await runtime.plugins.manager.install('conv_main', { path, digest: checked.digest });
    assert.equal(installed.runtime_status, 'ready', JSON.stringify(installed.diagnostics));
    runtime.plugins.activate('conv_main', installed.id);
    return context(installed.id);
  };
  const call = async (host, args) => {
    const started = await host.capabilities.invoke(pluginId + '#sources_query', args);
    assert.equal(started.type, 'run');
    const { run } = await host.runs.wait(started.run, { timeoutMs: 10000 });
    assert.equal(run.status, 'completed', JSON.stringify(run.error));
    return run.output;
  };
  const configure = async (command_id, values) => {
    const actor = runtime.authority.bind({ sessionId: 'conv_main', kind: 'main', consumer: 'host' }, runtime.capabilities.hostEntry);
    const result = await runtime.capabilities.invoke('host.configuration.apply', { plugin_id: pluginId, command_id, values }, { consumer: 'host' }, actor);
    assert.equal(result.value.status, 'applied', JSON.stringify(result.value.status));
  };
  const environment = ['SESAME_FINANCIAL_SEC_USER_AGENT', 'SESAME_FINANCIAL_FMP_API_KEY', 'FMP_API_KEY', 'SEC_USER_AGENT'];
  const previous = Object.fromEntries(environment.map(name => [name, process.env[name]]));
  for (const name of environment) delete process.env[name];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    calls.push(url.hostname + url.pathname);
    let data;
    if (url.hostname === 'data.sec.gov' && url.pathname === '/api/xbrl/companyfacts/CIK0000000042.json') {
      assert.equal(options.headers['User-Agent'], 'Boundary fixture fixture@example.invalid');
      data = { facts: { 'us-gaap': { Assets: { units: { USD: [{ val: 42, end: '2025-12-31', filed: '2026-01-30', accn: '0000000042-26-123456' }] } } } } };
    } else if (url.hostname === 'financialmodelingprep.com' && url.pathname === '/stable/grades') {
      assert.equal(url.searchParams.get('apikey'), 'fixture-boundary-secret');
      data = [{ date: '2026-01-02', title: 'Earlier', api_key: 'fixture-boundary-secret' }, { date: '2026-01-31', title: 'Later' }];
    } else throw Error('Unexpected remote request in frozen-evidence test');
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  });
  try {
    await open();
    const retired = await install('financial-research');
    let legacy;
    try { legacy = await legacySnapshot(retired, 'macro'); } finally { closeLegacy(retired); }
    const storage = retired.context.storageRoot;
    const metadata = await retired.resources.read(legacy.ref, { part: 'metadata' });
    await runtime.plugins.manager.uninstall({ plugin_id: retired.context.pluginId, expected_digest: retired.context.pluginRevision });
    const originalFiles = await readdir(storage);
    const originalBytes = await readFile(join(storage, 'execution.sqlite'));
    let host = await install('web-sources');
    await configure('web-sources-fixture-config-save', { fmp_api_key: 'fixture-boundary-secret', sec_user_agent: 'Boundary fixture fixture@example.invalid' });
    const fmp = await call(host, { action: 'query', provider: 'fmp', kind: 'analyst', symbol: 'FIX' });
    assert.equal(fmp.rows[0].data.title, 'Later');
    const sec = await call(host, { action: 'query', provider: 'sec', kind: 'fundamentals', cik: '42', metric: 'Assets' });
    assert.equal(sec.rows[0].data.val, 42);
    assert.equal(sec.rows[0].availability, 'filing_day_upper_bound');
    assert.equal(sec.rows[0].source_url, 'https://www.sec.gov/Archives/edgar/data/42/000000004226123456/0000000042-26-123456-index.html');
    await configure('web-sources-fixture-config-clear', { fmp_api_key: null, sec_user_agent: null });
    await close();
    await open();
    host = context(pluginId);
    const status = await host.capabilities.invoke(pluginId + '#sources_channels', {});
    assert.equal(status.value.channels.find(channel => channel.id === 'sec').configured, false);
    const frozen = await call(host, { action: 'read', dataset_id: fmp.dataset_id, offset: 1, limit: 1 });
    assert.equal(frozen.rows[0].data.title, 'Earlier');
    assert.deepEqual(frozen.ref, fmp.ref);
    const original = await call(host, { action: 'read', dataset_id: legacy.dataset_id });
    assert.deepEqual(original.ref, legacy.ref);
    assert.deepEqual(original.series, legacy.provenance.series);
    assert.deepEqual(await host.resources.read(original.ref, { part: 'metadata' }), metadata);
    assert.deepEqual((await host.resources.read(original.ref, { part: 'manifest' })).dependencies, [legacy.raw_ref]);
    const source = (await host.data.sources({ providerId: pluginId + '#evidence' })).items[0].ref;
    const page = await host.data.query({ source, input: { dataset_id: fmp.dataset_id }, limit: 1 });
    assert.ok(page.nextCursor);
    const last = await host.data.query({ source, input: { dataset_id: fmp.dataset_id }, cursor: page.nextCursor, limit: 1 });
    assert.equal(last.items[0].data.api_key, '[redacted]');
    const oldPage = await host.data.query({ source, input: { dataset_id: legacy.dataset_id }, limit: 1 });
    assert.equal(oldPage.metadata.producer_plugin_id, 'sesame/financial-research');
    assert.deepEqual(oldPage.metadata.inputs, [{ datasetId: legacy.raw_dataset_id, query: { dataset_id: legacy.raw_dataset_id } }]);
    const raw = await host.data.query({ source, input: oldPage.metadata.inputs[0].query, limit: 1 });
    assert.equal(raw.items[0].raw.amount, '1.0000000000000001');
    assert.deepEqual(raw.metadata.ref, legacy.raw_ref);
    assert.equal(calls.length, 2);
    assert.deepEqual(await readdir(storage), originalFiles);
    assert.deepEqual(await readFile(join(storage, 'execution.sqlite')), originalBytes);
    assert.doesNotMatch(JSON.stringify([fmp, sec, frozen, status, oldPage, store.list('run_invocation')]), /fixture-boundary-secret/);
  } finally {
    try { await close(); } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      assert.ok(resolve(directory).startsWith(resolve(join(tmpdir(), 'web-sources-host-restart-'))));
      await rm(directory, { recursive: true, force: true });
    }
  }
});

