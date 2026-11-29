import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

test('an aliased web-sources package reads its bundled samples and rejects external files and links', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sesame-source-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, 'installed'), alias = join(root, 'alias'), outside = join(root, 'outside');
  const dirLink = process.platform === 'win32' ? 'junction' : 'dir';
  await cp(new URL('../../optional-api-v1/packages/web-sources/', import.meta.url), installed, { recursive: true });
  await symlink(installed, alias, dirLink);
  await mkdir(outside);
  const external = join(outside, 'external.html');
  await writeFile(external, '<p>outside</p>');
  await symlink(outside, join(installed, 'linked-directory'), dirLink);
  const { extractSource } = await import(pathToFileURL(join(alias, 'extract.js')));
  const samples = JSON.parse(await readFile(join(installed, 'samples.json'), 'utf8'));
  for (const sample of samples.filter(item => item.arguments.file_path)) {
    assert.deepEqual(await extractSource({}, sample.arguments), sample.expected);
  }
  const denied = path => assert.rejects(extractSource({}, { file_path: path }), { code: 'PARSER_INPUT_INVALID' });
  for (const path of [external, '../outside/external.html', 'linked-directory/external.html']) await denied(path);
  // Creating a file symlink requires an optional privilege on Windows. Directory junctions above work without it.
  try { await symlink(external, join(installed, 'linked-file'), 'file'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return;
    throw error;
  }
  await denied('linked-file');
});
