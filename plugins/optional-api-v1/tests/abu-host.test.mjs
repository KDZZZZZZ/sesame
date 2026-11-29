import {readPackageDirectory} from '../../protocol/directory.mjs';
// Real matching host, isolated temporary state; no vendor, model or broker calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildLock } from '../../api-v1/scripts/plugin-lock.mjs';
import { abuPackages } from './abu-test-cases.mjs';

const hostRoot = process.env.SESAME_HOST_ROOT;
test('four ABU domains install, isolate skills and persist results from all 18 tools across restart', { skip: !hostRoot, timeout: 600000 }, async t => {
  const load = path => import(pathToFileURL(join(hostRoot, path)));
  const { Store } = await load('modules/agent/store.js'), { Runtime } = await load('modules/agent/runtime.js');
  const { ModelRuntime } = await load('node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sesame-abu-host-'))), bundle = join(root, 'bundle');
  const source = new URL('../', import.meta.url), core = fileURLToPath(new URL('../../api-v1/', import.meta.url));
  const names = abuPackages.map(p => p.directory), frozen = [], outputs = [], requests = [];
  assert.equal(abuPackages.length, 4);
  const originalFetch = globalThis.fetch; let store, runtime;
  const close = async () => { await runtime?.close(); runtime = null; store?.close(); store = null; };
  try {
    await mkdir(bundle); const lock = buildLock(core);
    assert.ok(lock.packages.some(pkg => pkg.id === 'sesame/plugin-manager'), 'Use the actual current core bundle with its plugin manager');
    for (const pkg of lock.packages) await cp(join(core, 'packages', pkg.directory), join(bundle, pkg.directory), { recursive: true });
    await writeFile(join(bundle, 'official-plugins.lock.json'), JSON.stringify(lock, null, 2) + '\n');
    const models = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, modelsStorePath: join(root, 'models.json'), refreshOnCreate: false });
    models.registerProvider('fixture', { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'fixture', name: 'Not invoked', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
    globalThis.fetch = async url => { requests.push(String(url)); throw new Error('Offline baseline verification prohibits network'); };
    const open = async () => { store = new Store(join(root, 'state')); runtime = await new Runtime(store, { piDir: join(root, 'pi'), officialPluginsDirectory: bundle, modelRuntime: models, model: models.getModel('fixture', 'fixture') }).init(); };
    await open(); await runtime.session('conv_main');
    const call = async (conversation, name, args) => {
      const tool = runtime.plugins.definitions({ conversationId: conversation }).find(item => item.name === name); assert.ok(tool, name);
      const result = await tool.execute(crypto.randomUUID(), args); assert.notEqual(result.isError, true, JSON.stringify(result)); return result.details;
    };
    const readResource = async (conversation, pluginId, path) => {
      let request = { pluginId, part: 'resource', path }, content = '';
      for (;;) {
        const page = await call(conversation, 'plugin_read', request);
        assert.equal(page.offset, content.length);
        content += page.content;
        if (page.complete) {
          assert.equal(content.length, page.total_chars);
          return content;
        }
        assert.ok(page.content.length && page.next, 'a partial page must advance the resource read');
        request = page.next;
      }
    };
    for (const item of abuPackages) {
      const sourcePath = fileURLToPath(new URL(`packages/${item.directory}/`, source)), draft = join(runtime.workspaces.root('conv_main'), `draft-${item.directory}`);
      await cp(sourcePath, draft, { recursive: true });
      const { plugin: installed } = await call('conv_main', 'plugin_install', { operationId: crypto.randomUUID(), path: draft });
      assert.equal(installed.runtime_status, 'ready'); assert.equal(installed.state, 'discoverable');
      const checked = store.get('plugin_test', installed.digest); assert.equal(checked.passed, true, 'single install includes actual package checks');
      t.diagnostic(`installed ${item.id}`);
    }
    assert.equal((await runtime.session('conv_main')).resourceLoader.getSkills().skills.some(skill => names.includes(skill.name)), false);
    for (const [i, item] of abuPackages.entries()) {
      const conversation = `conv_abu_${i}`; runtime.createConversation('orchestrator', item.title, null, conversation);
      const session = await runtime.session(conversation);
      await call(conversation, 'plugin_load', { pluginId: item.id });
      assert.deepEqual(session.resourceLoader.getSkills().skills.filter(skill => names.includes(skill.name)).map(skill => skill.name), [item.directory]);
      const manifest = readPackageDirectory(new URL(`packages/${item.directory}/`, source)).manifest;
      for (const path of [`skills/${item.directory}/SKILL.md`, ...manifest.resources]) {
        const content = await readResource(conversation, item.id, path);
        assert.equal(content, await readFile(new URL(`packages/${item.directory}/${path}`, source), 'utf8'));
      }
      const other = abuPackages[(i + 1) % abuPackages.length];
      for (const domain of abuPackages.filter(domain => domain.id !== item.id)) {
        for (const tool of domain.tools) {
          assert.throws(() => runtime.plugins.assertTool(conversation, tool.id), /未挂载|不可使用/);
        }
      }
      assert.ok(await readResource(conversation, other.id, 'README.md'), 'declared reference text is readable without enabling executable capabilities');
      for (const method of item.tools) {
        const input = JSON.parse(await readResource(conversation, item.id, method.example));
        const result = await call(conversation, method.id, { input });
        assert.equal(result.baseline, true);
        const { input_artifact, result_artifact, ...calculated } = result;
        outputs.push(calculated); frozen.push(result_artifact);
        assert.deepEqual(runtime.contractArtifacts.data(input_artifact).rows, [{ input }]);
        assert.deepEqual(runtime.contractArtifacts.data(result_artifact).rows, [calculated]);
        const artifactManifest = runtime.contractArtifacts.read(result_artifact).manifest;
        assert.equal(artifactManifest.content.provenance.kind, 'demo');
        assert.deepEqual(artifactManifest.dependencies, [input_artifact]);
        assert.match(runtime.contractArtifacts.read(input_artifact).manifest.content.title, / \/ 固定输入$/, 'display titles retain separators while actual resources use a valid basename');
      }
    }
    await close(); await open();
    for (const [i, item] of abuPackages.entries()) {
      assert.deepEqual((await runtime.session(`conv_abu_${i}`)).resourceLoader.getSkills().skills.filter(skill => names.includes(skill.name)).map(skill => skill.name), [item.directory]);
    }
    assert.equal(frozen.length, 18);
    for (const [i, ref] of frozen.entries()) assert.deepEqual(runtime.contractArtifacts.data(ref).rows, [outputs[i]]);
    assert.deepEqual(requests, []);
    t.diagnostic(JSON.stringify({ installed: abuPackages.length, isolatedSkills: abuPackages.length, nativeComputations: outputs.length, frozenResults: frozen.length, reopened: true, modelCalls: 0, vendorCalls: 0, brokerCalls: 0 }));
  } finally { await close(); globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); }
});
