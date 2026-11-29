import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Check } from '@sesame/plugin-sdk/schema/value';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { createCapabilities } from '../packages/workspace/index.js';
import { digest } from '../packages/workspace/file-access.js';
import { resourceHost } from './core-v2-fixture.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesame-host-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'workspace'), external = join(root, 'external'), privateRoot = join(root, 'private');
  await Promise.all([work, external, privateRoot].map(path => mkdir(path)));
  const { host } = resourceHost({ kind: 'main', workspaceRoot: work, filePolicy: { protectedRoots: [privateRoot], readRoots: [work], writeRoots: [work] } });
  const tools = Object.fromEntries(createCapabilities(host).map(({ name, execute }) => [name, execute]));
  return { host, tools, work, external, privateRoot };
}

test('workspace declares exactly six registered tools and action-specific browse and manage schemas', async t => {
  const { tools, external } = await fixture(t);
  const wanted = ['read', 'write', 'edit', 'bash', 'host_files_browse', 'host_files_manage'];
  const declarations = readPackageDirectory(new URL('../packages/workspace/', import.meta.url)).capabilities.capabilities;
  assert.deepEqual(Object.keys(tools).sort(), [...wanted].sort());
  assert.deepEqual(declarations.map(c => c.id).sort(), [...wanted].sort());
  const schema = id => declarations.find(c => c.id === id).inputSchema;
  assert.equal(schema('host_files_browse').oneOf.length, 3);
  assert.equal(schema('host_files_manage').oneOf.length, 5);
  assert.equal(Check(schema('host_files_browse'), { action: 'search', path: external }), false);
  assert.equal(Check(schema('host_files_manage'), { action: 'move', path: external }), false);
  assert.equal(Check(schema('host_files_manage'), { action: 'remove', path: external, recursive: true }), false);
});

test('read preserves line and image results and also pages bytes, including binary and EOF', async t => {
  const { tools: { read }, work, external, privateRoot } = await fixture(t);
  const text = 'alpha\nbeta\ngamma', binary = Buffer.from([0, 255, 254, 97]), png = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(join(work, 'text'), text);
  await writeFile(join(work, 'image'), png);
  const path = join(external, 'input');
  await writeFile(path, binary);
  assert.deepEqual(await read({ path: 'text', offset: 2, limit: 1 }), {
    path: await realpath(join(work, 'text')), text: 'beta', offset: 2, lines: 1, next_offset: 3, digest: digest(text),
  });
  assert.equal((await read({ path: join(work, 'text'), mode: 'lines' })).text, text);
  assert.deepEqual(await read({ path: 'image' }), {
    path: await realpath(join(work, 'image')), mediaType: 'image/png', encoding: 'base64', data: png.toString('base64'), bytes: png.length, digest: digest(png),
  });
  const first = await read({ path, mode: 'bytes', byte_offset: 1, byte_limit: 2 });
  assert.equal(first.encoding, 'base64');
  assert.equal(first.content, binary.subarray(1, 3).toString('base64'));
  assert.equal(first.chunk_sha256, digest(binary.subarray(1, 3)));
  assert.equal(first.bytes_returned, 2);
  assert.equal(first.next_offset, 3);
  assert.equal(first.read_only, true);
  assert.equal((await read({ path, mode: 'bytes', byte_offset: first.next_offset })).content, 'a');
  const eof = await read({ path, mode: 'bytes', byte_offset: binary.length });
  assert.equal(eof.bytes_returned, 0);
  assert.equal(eof.next_offset, null);
  const encoded = await read({ path: 'text', mode: 'bytes', byte_limit: 5, encoding: 'base64' });
  assert.equal(encoded.content, Buffer.from('alpha').toString('base64'));
  await writeFile(join(privateRoot, 'secret'), 'private');
  for (const mode of ['lines', 'bytes']) {
    await assert.rejects(read({ path: join(privateRoot, 'secret'), mode }), { code: 'external_file_forbidden' });
  }
});

test('browse lists, searches and imports workspace-relative and allowed absolute paths with frozen provenance', async t => {
  const { tools: { host_files_browse: browse }, host, work, external, privateRoot } = await fixture(t);
  const data = 'actual imported bytes';
  for (const [root, directory] of [[work, '.'], [external, external]]) {
    const source = join(root, 'source.txt');
    await writeFile(source, data);
    const listing = await browse({ action: 'list', path: directory });
    assert.equal(listing.read_only, true);
    assert.equal(listing.items[0].name, 'source.txt');
    const search = await browse({ action: 'search', path: directory, query: 'SOURCE' });
    assert.equal(search.items.length, 1);
    assert.equal(search.items[0].path, await realpath(source));
    const result = await browse({ action: 'import', path: directory === '.' ? 'source.txt' : source });
    assert.deepEqual(Object.keys(result).sort(), ['path', 'provenance', 'ref']);
    assert.deepEqual(result.provenance, { sourcePath: await realpath(source), modifiedAt: listing.items[0].modified_at, sha256: digest(data), bytes: 21 });
    await writeFile(source, 'changed later');
    assert.equal((await host.resources.read(result.ref, { part: 'content' })).content, data);
  }
  await writeFile(join(privateRoot, 'secret'), 'private');
  for (const [action, path] of [['list', privateRoot], ['search', privateRoot], ['import', join(privateRoot, 'secret')]]) {
    await assert.rejects(browse({ action, path, ...(action === 'search' ? { query: 'secret' } : {}) }), { code: 'external_file_forbidden' });
  }
});

test('workspace-relative paths keep reads, edits, writes and browsing within the canonical root', async t => {
  const { tools, external, work } = await fixture(t);
  const file = join(external, 'value.txt');
  await writeFile(file, 'unchanged');
  await symlink(external, join(work, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of ['../external/value.txt', 'alias/value.txt']) {
    await assert.rejects(async () => tools.read({ path }), /workspace/i);
    await assert.rejects(async () => tools.host_files_browse({ action: 'import', path }), /workspace/i);
  }
  for (const path of ['../external/value.txt', 'alias/value.txt', file]) {
    await assert.rejects(async () => tools.write({ path, content: 'rejected' }), /workspace/i);
    await assert.rejects(async () => tools.edit({ path, edits: [{ oldText: 'unchanged', newText: 'rejected' }] }), /workspace/i);
  }
  await assert.rejects(async () => tools.write({ path: 'alias/missing/new.txt', content: 'rejected' }), /workspace/i);
  await assert.rejects(async () => tools.host_files_browse({ action: 'list', path: 'alias' }), /workspace/i);
  const local = await tools.host_files_browse({ action: 'list', path: '.' });
  assert.ok(!local.items.some(item => item.name === 'alias'));
  assert.equal(await readFile(file, 'utf8'), 'unchanged');
  await assert.rejects(readFile(join(external, 'missing', 'new.txt')), { code: 'ENOENT' });
});

test('edit preserves the BOM and CRLF in the actual file, and write verifies the prior digest', async t => {
  const { tools, work } = await fixture(t);
  const path = 'nested/data.txt', original = '\uFEFFone\r\ntwo\r\n';
  const before = await tools.write({ path, content: original });
  await tools.edit({ path, edits: [{ oldText: 'one\ntwo', newText: 'three\nfour' }] });
  await assert.rejects(tools.write({ path, content: 'stale', expected_sha256: before.sha256 }), { code: 'external_file_changed' });
  assert.equal(await readFile(join(work, path), 'utf8'), '\uFEFFthree\r\nfour\r\n');
});

test('a linked workspace root cannot redirect workspace writes or authorize protected absolute reads', async t => {
  const { host, work, privateRoot } = await fixture(t);
  const root = join(work, '..', 'linked-workspace'), target = join(privateRoot, 'nested');
  await mkdir(target);
  await writeFile(join(target, 'value'), 'unchanged');
  await symlink(target, root, process.platform === 'win32' ? 'junction' : 'dir');
  const context = { ...host.context, workspaceRoot: root, filePolicy: { protectedRoots: [privateRoot], readRoots: [root], writeRoots: [root] } };
  const tools = Object.fromEntries(createCapabilities({ ...host, context }).map(({ name, execute }) => [name, execute]));
  await assert.rejects(tools.write({ path: 'value', content: 'rejected' }), { status: 403 });
  await assert.rejects(tools.read({ path: join(target, 'value') }), { code: 'external_file_forbidden' });
  assert.equal(await readFile(join(target, 'value'), 'utf8'), 'unchanged');
});

test('manage requires absolute paths, file policy, single-link files, safe removal and guarded overwrite', async t => {
  const { tools: { host_files_manage: manage }, external, privateRoot } = await fixture(t);
  const path = join(external, 'input'), destination = join(external, 'moved'), directory = join(external, 'dir');
  for (const input of [
    { action: 'write', path: 'relative', content: 'no' }, { action: 'mkdir', path: '~' },
    { action: 'remove', path: 'relative' }, { action: 'move', path, destination: 'relative' },
    { action: 'run', argv: ['echo'], cwd: '.' },
  ]) {
    if (input.action === 'move') await writeFile(path, 'existing');
    await assert.rejects(async () => manage(input), /absolute/i);
  }
  await assert.rejects(manage({ action: 'mkdir', path: join(privateRoot, 'dir') }), { code: 'external_file_forbidden' });
  await assert.rejects(manage({ action: 'write', path, content: 'new' }), { code: 'external_file_exists' });
  await assert.rejects(manage({ action: 'write', path, content: 'new', overwrite: true, expected_sha256: digest('stale') }), { code: 'external_file_changed' });
  await manage({ action: 'write', path, content: 'new', overwrite: true, expected_sha256: digest('existing') });
  await link(path, destination);
  await assert.rejects(manage({ action: 'write', path, content: 'new', overwrite: true }), /普通文件/);
  await assert.rejects(manage({ action: 'move', path, destination: join(external, 'other') }), /普通文件/);
  await assert.rejects(manage({ action: 'remove', path }), /普通文件/);
  await rm(destination);
  await manage({ action: 'mkdir', path: directory });
  const moved = join(directory, 'moved');
  await manage({ action: 'move', path, destination: moved });
  assert.equal(await readFile(moved, 'utf8'), 'new');
  await assert.rejects(manage({ action: 'remove', path: directory }), error => ['EEXIST', 'ENOTEMPTY'].includes(error.code));
  await manage({ action: 'remove', path: moved, expected_sha256: digest('new') });
  await manage({ action: 'remove', path: directory });
});

test('manage rejects devices and concurrent writes using one prior digest can only commit once', async t => {
  const { tools: { read, host_files_manage: manage }, external } = await fixture(t);
  const device = process.platform === 'win32' ? join(external, 'NUL.txt') : '/dev/null';
  await assert.rejects(read({ mode: 'bytes', path: device }), /device/i);
  const path = join(external, 'record.txt');
  const { sha256 } = await manage({ action: 'write', path, content: 'initial' });
  const updates = await Promise.allSettled(['first', 'second'].map(content =>
    manage({ action: 'write', path, content, expected_sha256: sha256, overwrite: true })
  ));
  assert.equal(updates.filter(update => update.status === 'fulfilled').length, 1);
  assert.equal(updates.find(update => update.status === 'rejected').reason.code, 'external_file_changed');
});

test('manage run passes argv including empty arguments, cwd, environment and cancellation to the process Run', async () => {
  const calls = [], signal = new AbortController().signal;
  const host = {
    context: { filePolicy: { protectedRoots: [], readRoots: [], writeRoots: [tmpdir()] } },
    capabilities: { async invoke(...args) { calls.push(args); return { type: 'run', run: { id: 'run-1' } }; } },
    runs: { async wait() { return { reason: 'settled', run: { id: 'run-1', status: 'completed', output: { exitCode: 0, output: 'actual' } } }; } },
  };
  const argv = ['python', '-c', 'print("literal $value")', ''], env = { FIXTURE: 'value' };
  const manage = createCapabilities(host).find(t => t.name === 'host_files_manage');
  const result = await manage.execute({ action: 'run', argv, cwd: tmpdir(), timeout: 3, env }, signal);
  assert.deepEqual(calls[0], ['host.process.exec', { argv, cwd: await realpath(tmpdir()), timeoutMs: 3000, env }, { signal }]);
  assert.equal(result.run.id, 'run-1');
});
