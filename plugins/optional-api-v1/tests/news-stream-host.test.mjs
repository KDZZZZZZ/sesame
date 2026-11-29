import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { buildSurfaceLock, readSurfaceFiles } from '@sesame/plugin-sdk/surface';

const hostRoot = process.env.SESAME_HOST_ROOT;
const sourceRef = { id: 'fixture.source', revision: 1 };
const channelRef = { id: 'fixture.channel', revision: 1 };
const grants = Object.fromEntries(['collect', 'readStored', 'freeze', 'useInModel'].map(op => [op, { status: 'allowed', basis: 'Local fixture grant' }]));
const descriptor = { id: 'local.fixture', version: '1', implementationState: 'implemented', transports: ['poll'],
  historyCapability: { supported: false, timeBases: [] }, revisionCapability: { supported: true }, contentKinds: ['news'],
  sourceInputSchema: { type: 'object' }, channelInputSchema: { type: 'object' }, configurationProfiles: [], access: grants };

test('installed news plugin discovers, pages, resumes and releases news through the real host manager', {
  skip: !hostRoot, timeout: 90000,
}, async t => {
  const hostImport = file => import(pathToFileURL(join(hostRoot, file)));
  const { Runtime } = await hostImport('modules/agent/runtime.js');
  const { Store } = await hostImport('modules/agent/store.js');
  const { createHostContextV2 } = await hostImport('modules/plugins/host-v2/context.js');
  const dir = await mkdtemp(join(tmpdir(), 'sesame-news-host-'));
  const state = new Store(join(dir, 'state'));
  const runtime = await new Runtime(state, { piDir: join(dir, 'pi'), officialPluginsDirectory: join(dir, 'empty') }).init();
  let newsStore;
  t.after(async () => { try { await runtime.close(); } finally { newsStore?.close(); state.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8 }); } });
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const [profile, name] of [['api-v1', 'workspace'], ['api-v1', 'data-access'], ['optional-api-v1', 'news-stream'], ['api-v1', 'strategy-authoring']]) {
    if (!runtime.plugins.entries.has('sesame/' + name)) {
      const draft = join(workspace, 'draft-' + name);
      await cp(new URL('../../' + profile + '/packages/' + name + '/', import.meta.url), draft, { recursive: true });
      const checked = await runtime.plugins.manager.test(session, { path: draft });
      assert.equal(checked.passed, true, JSON.stringify(checked));
      const result = await runtime.plugins.manager.install(session, { path: draft, digest: checked.digest });
      assert.equal(result.runtime_status, 'ready', JSON.stringify(result.diagnostics));
    }
    runtime.plugins.activate(session, 'sesame/' + name);
  }
  const host = createHostContextV2(runtime, runtime.capabilities.hostEntry, session);
  const entry = runtime.plugins.entry('sesame/news-stream');
  const installed = file => import(pathToFileURL(join(entry.root, file)));
  const filter = { contract: 'sesame.news/1' };
  const discovery = await invokeValue(host, 'sesame/data-access#data_sources', filter);
  assert.deepEqual(discovery.items, (await host.data.sources(filter)).items);
  assert.equal(discovery.items.length, 1);
  const declared = discovery.items[0];
  assert.equal(declared.ref.providerId, 'sesame/news-stream#feed');
  assert.equal(declared.ref.revision, entry.digest);
  assert.deepEqual(Object.keys(declared.operations).sort(), ['bind', 'queryNews', 'subscribeNews', 'unbind']);

  const call = (name, input) => invokeValue(host, 'sesame/news-stream#' + name, input);
  const publicCatalog = await call('news_channels', { view: 'connectors', access_profile: 'anonymous_no_fee', include_schemas: true });
  assert.equal(publicCatalog.status, 'ok', JSON.stringify(publicCatalog.errors));
  assert.ok(publicCatalog.data.items.some(item => item.id === 'rss' && item.evidence.endpointReachability === 'reachable'));
  const { registerConnector } = await installed('src/connectors/registry.js');
  let reads = 0;
  const unregister = registerConnector({ describe: () => descriptor, checkAccess: () => grants,
    poll: async () => { reads++; return { envelopes: [], checkpoint: null }; } });
  t.after(unregister);
  const setup = await call('news_collect', { action: 'setup', operation_id: 'local-fixture-setup',
    source_id: sourceRef.id, source_spec: { connectorId: descriptor.id, label: 'Local fixture', configurationProfileId: null },
    channel_id: channelRef.id, channel_spec: { label: 'Fixture channel', selector: { kind: 'local' }, state: 'active' },
    collector_id: 'fixture.collector', auto_start: false });
  assert.equal(setup.status, 'ok', JSON.stringify(setup));
  const pluginHost = createHostContextV2(runtime, entry, session);
  const { openNewsStore } = await installed('src/storage.js');
  newsStore = openNewsStore(pluginHost.context.storageRoot);
  const bindingCount = () => newsStore.db.prepare('SELECT COUNT(*) AS count FROM news_feed_bindings').get().count;
  const append = async (...entries) => {
    const result = await newsStore.ingestBatch({ collectorId: 'test-writer', sourceRef, channelRefs: [channelRef],
      fence: () => true, ingestMode: 'live', envelopes: entries.map(([id, topic]) =>
        ({ event: { providerEventId: id, title: id, kind: 'news', topics: [topic] } })) });
    assert.equal(result.insertedVersionCount, entries.length);
  };
  const startAt = Date.now() - 30_000;
  await append(['one', 'macro'], ['two', 'macro'], ['three', 'macro']);
  const source = { ...declared.ref, binding: { channelRefs: [channelRef], requiredLookbackMs: 60_000 } };
  const request = { source, operation: 'queryNews', input: { request: { window: { startAt, endAt: Date.now() } } }, limit: 1 };
  const firstPage = await host.data.query(request);
  assert.equal(firstPage.items.length, 1); assert.equal(firstPage.metadata.manifest.materialization.materializedCount, 3);
  assert.equal(bindingCount(), 1);
  let result = firstPage, paged = [];
  for (;;) {
    paged.push(...result.items.map(item => item.event.eventId));
    if (!result.nextCursor) break;
    result = await host.data.query({ ...request, cursor: result.nextCursor });
  }
  assert.deepEqual(paged.sort(), ['one', 'three', 'two']); assert.equal(bindingCount(), 0);
  assert.equal((await host.data.query({ ...request, cursor: firstPage.nextCursor })).items.length, 1);
  assert.equal(bindingCount(), 0);
  const frozen = await call('news_query', { action: 'freeze', operation_id: 'fixture-frozen-window',
    request: { channelRefs: [channelRef], window: request.input.request.window } });
  assert.equal(frozen.status, 'ok', JSON.stringify(frozen.errors));
  assert.equal(frozen.data.windowRef.kind, 'news.window');
  assert.equal(frozen.data.windowRef.schemaVersion, 'sesame.news.window/1');
  const artifact = await host.resources.read(frozen.data.windowRef, { part: 'content', entry: 'rows.json', encoding: 'base64' });
  const rows = JSON.parse(Buffer.from(artifact.content, 'base64').toString('utf8'));
  assert.deepEqual(rows.map(row => row.ref.eventId).sort(), paged);
  const grant = rights => newsStore.db.prepare('INSERT OR REPLACE INTO news_source_access VALUES (?,?,?)')
    .run(sourceRef.id, JSON.stringify(rights), Date.now());
  const strategy = createHostContextV2(runtime, runtime.plugins.entry('sesame/strategy-authoring'), session);
  grant({ ...grants, useInModel: { status: 'denied', basis: 'Research-only fixture grant' } });
  const selection = { request: { channelRefs: [channelRef], window: request.input.request.window } };
  const lookup = { action: 'query', ...selection, page_size: 1 };
  assert.equal((await call('news_query', lookup)).status, 'ok');
  for (const input of [lookup, { action: 'freeze', ...selection, operation_id: 'fixture-model-window' }]) {
    const denied = await invokeValue(strategy, 'sesame/news-stream#news_query', input);
    assert.equal(denied.status, 'blocked'); assert.equal(denied.errors[0].code, 'PERMISSION_DENIED');
  }
  grant(grants);
  assert.equal((await invokeValue(strategy, 'sesame/news-stream#news_query', lookup)).status, 'ok');
  await assert.rejects(host.data.watch({ source: { ...declared.ref, binding: { ...source.binding, consumerId: 'another' } },
    operation: 'subscribeNews', input: { lookbackMs: 0 } }), { code: 'INVALID_BINDING' });

  const watch = (input = {}, options = {}) => host.data.watch({ source, operation: 'subscribeNews',
    input: { lookbackMs: 60_000, initialPageSize: 1, filter: { topics: ['macro'] }, ...input } }, options);
  const live = await watch(), iterator = live.events[Symbol.asyncIterator]();
  const c0 = (await iterator.next()).value;
  assert.equal(c0.isLastChunk, false); assert.equal(c0.chunkIndex, 0);
  await append(['filtered', 'other'], ['four', 'macro']);
  const c1 = (await iterator.next()).value, c2 = (await iterator.next()).value;
  assert.equal(c1.chunkIndex, 1); assert.equal(c2.chunkIndex, 2); assert.equal(c2.isLastChunk, true);
  assert.equal(c2.manifest.materialization.materializedCount, 3); assert.equal(c2.manifest.barriers[0].seq, '3');
  const delta = (await iterator.next()).value;
  assert.equal(delta.type, 'event'); assert.equal(delta.payload.eventId, 'four'); assert.equal(delta.seq, '1');
  assert.equal(delta.payload.logPosition.seq, '5');
  await live.close(); assert.equal(bindingCount(), 0); assert.equal((await iterator.next()).done, true);
  const other = createHostContextV2(runtime, runtime.plugins.entry('sesame/data-access'), session);
  const restricted = createHostContextV2(runtime, runtime.plugins.entry('sesame/workspace'), session);
  const otherWatch = { source, operation: 'subscribeNews', input: { lookbackMs: 60_000, filter: { topics: ['macro'] } } };
  await assert.rejects(restricted.data.watch(otherWatch), { code: 'CAPABILITY_FORBIDDEN' });
  await assert.rejects(other.data.watch({ ...otherWatch, input: { ...otherWatch.input, resumeToken: delta.resumeToken } }), { code: 'CURSOR_MISMATCH' });
  const permitted = await other.data.watch(otherWatch);
  assert.equal((await permitted.events[Symbol.asyncIterator]().next()).value.isLastChunk, true);
  await permitted.close(); assert.equal(bindingCount(), 0);

  const partial = await watch({ resumeToken: c0.recovery.resumeToken });
  const full = partial.events[Symbol.asyncIterator]();
  assert.equal((await full.next()).value.chunkIndex, 0);
  await full.return(); assert.equal(bindingCount(), 0);
  await assert.rejects(watch({ filter: { topics: ['different'] }, resumeToken: delta.resumeToken }), { code: 'CURSOR_MISMATCH' });
  assert.equal(bindingCount(), 0);
  await append(['five', 'macro']);
  const resumed = await watch({ resumeToken: delta.resumeToken });
  const events = resumed.events[Symbol.asyncIterator]();
  const next = (await events.next()).value;
  assert.equal(next.type, 'event'); assert.equal(next.payload.eventId, 'five'); assert.equal(next.seq, '2');

  // On the next pull the provider must re-evaluate current rights even if data is already committed.
  await append(['forbidden', 'macro']);
  grant({ ...grants, readStored: { status: 'denied', basis: 'Revoked fixture grant' } });
  const invalidated = (await events.next()).value;
  assert.equal(invalidated.type, 'binding_invalidated'); assert.equal(invalidated.payload.reason, 'PERMISSION_DENIED');
  assert.equal((await events.next()).done, true);
  assert.equal(bindingCount(), 0);
  await assert.rejects(host.data.query(request), { code: 'PERMISSION_DENIED' });
  await assert.rejects(host.data.query({ ...request, cursor: firstPage.nextCursor }), { code: 'PERMISSION_DENIED' });
  grant(grants);

  const abort = new AbortController(), cancelled = await watch({ lookbackMs: 0 }, { signal: abort.signal });
  const waiting = cancelled.events[Symbol.asyncIterator]();
  const zero = (await waiting.next()).value;
  assert.deepEqual(zero.items, []); assert.equal(zero.isLastChunk, true);
  const pending = waiting.next(); abort.abort(); await cancelled.close(); await pending.catch(() => {});
  assert.equal(bindingCount(), 0); assert.equal(reads, 0);
  const active = await watch();
  await runtime.plugins.configure(entry.id, 'disabled', runtime.plugins.policy().version, session);
  assert.equal((await host.data.sources(filter)).items[0].available, false);
  await active.close(); assert.equal(bindingCount(), 0);
  await runtime.plugins.configure(entry.id, 'mounted', runtime.plugins.policy().version, session);
  runtime.plugins.activate(session, entry.id);
  const afterRestart = await watch({ resumeToken: next.resumeToken });
  const restored = (await afterRestart.events[Symbol.asyncIterator]().next()).value;
  assert.equal(restored.payload.eventId, 'forbidden'); assert.equal(restored.seq, '3');
  await afterRestart.close();
  assert.equal(bindingCount(), 0); assert.equal(reads, 0);

  // The test draft changes only its package version. The manager must release the old subscription and reject its obsolete SourceRef.
  const draft = join(workspace, 'news-update');
  await cp(new URL('../packages/news-stream/', import.meta.url), draft, { recursive: true });
  const [major, minor, patch] = entry.version.split('.').map(Number);
  for (const file of ['plugin.yaml', 'package.json']) {
    const path = join(draft, file), descriptor = JSON.parse(await readFile(path, 'utf8'));
    descriptor.version = [major, minor, patch + 1].join('.');
    await writeFile(path, JSON.stringify(descriptor, null, 2) + '\n');
  }
  await writeFile(join(draft, 'surface.lock.json'), JSON.stringify(buildSurfaceLock(readSurfaceFiles(draft)), null, 2) + '\n');
  const upgraded = await runtime.plugins.manager.test(session, { path: draft });
  assert.equal(upgraded.passed, true);
  const prior = await watch();
  const replacement = await runtime.plugins.manager.install(session, { path: draft, digest: upgraded.digest, expected_digest: entry.digest }, true);
  assert.equal(replacement.runtime_status, 'ready'); assert.notEqual(replacement.digest, entry.digest);
  await prior.close(); assert.equal(bindingCount(), 0);
  await assert.rejects(watch(), { code: 'STALE_REVISION' });
  const latest = (await host.data.sources(filter)).items[0].ref;
  const newSource = { ...latest, binding: source.binding };
  const updated = await host.data.watch({ source: newSource, operation: 'subscribeNews', input: {
    lookbackMs: 60_000, filter: { topics: ['macro'] }, resumeToken: next.resumeToken } });
  assert.equal((await updated.events[Symbol.asyncIterator]().next()).value.payload.eventId, 'forbidden');
  await updated.close(); assert.equal(bindingCount(), 0);
});
