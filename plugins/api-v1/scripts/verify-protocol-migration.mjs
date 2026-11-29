import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { readProfile } from './plugin-lock.mjs';
import { contractDigest } from './verify-analysis-retirements.mjs';

const baseline = 'e652bed561a83deb7649ba1be8fb165bbfec686c';
// Independent digest of the original YAML projections at f855f9f4206345579ea88ec36903f871d4c39d2e.
const migrationDigest = 'sha256:40be8aca859a90a483f253de0428601ceec7e0e00054c8062458b61147434841';
const versionBaseline = 'b14ac615ca8e3e0e6dcc5f0777cd2372035b2c2b';
const profiles = ['api-v1', 'optional-api-v1'];
const workflows = new Set(['sesame/auto-factor-mining', 'sesame/strategy-development']);
const reviewFile = 'plugins/api-v1/tests/fixtures/protocol-migration-reviewed-changes.json';
const repository = fileURLToPath(new URL('../../../', import.meta.url));

function legacyProjection(manifest, declaration) {
  const rename = path => path === 'prompt.md' ? 'instructions.md' : path;
  const prompts = [...new Set([...manifest.prompts ?? [], ...declaration.knowledge
    .filter(item => item.kind === 'prompt').map(item => item.path)].map(rename))];
  const knowledge = declaration.knowledge
    .filter(item => !(workflows.has(manifest.id) && item.path === 'references/workflow.yaml'))
    .map(item => ({ ...item, path: rename(item.path) }));
  return { manifest: { ...manifest, prompts }, capabilities: { ...declaration, knowledge } };
}

// Hash complete contract components, including each capability's input, output,
// binding, effects and consumers. Keep the declared order as a separate contract.
export function contractParts({ manifest, capabilities }) {
  const parts = {};
  for (const [key, value] of Object.entries(manifest)) {
    parts['manifest/' + key] = key === 'version' ? value : contractDigest(value);
  }
  for (const [key, value] of Object.entries(capabilities)) {
    if (key !== 'capabilities') parts['declaration/' + key] = contractDigest(value);
  }
  const ids = capabilities.capabilities.map(capability => capability.id);
  assert.equal(new Set(ids).size, ids.length, manifest.id + ' duplicate capability');
  parts['declaration/capabilityOrder'] = contractDigest(ids);
  for (const capability of capabilities.capabilities) {
    const role = capability.consumers.includes('agent') ? 'tool/' : 'host/';
    parts[role + capability.id] = contractDigest(capability);
  }
  return parts;
}

function reviewedParts(previous, entry, id) {
  const parts = { ...previous };
  if (!entry) return parts;
  assert.ok(entry.reason.trim().length >= 20 && Object.keys(entry.changes).length, id + ' needs a review reason and exact changes');
  for (const [key, value] of Object.entries(entry.changes)) {
    assert.notEqual(parts[key], value, id + ' stale review for ' + key);
    if (value === null) {
      assert.ok(Object.hasOwn(parts, key), id + ' missing component to retire: ' + key);
      delete parts[key];
    } else {
      assert.match(value, key === 'manifest/version' ? /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/ : /^sha256:[a-f0-9]{64}$/);
      parts[key] = value;
    }
  }
  return parts;
}

export function verifyCurrentContract(id, historical, committedVersion, entry, actual) {
  const expected = reviewedParts({ ...historical, 'manifest/version': committedVersion }, entry, id);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), id + ' reviewed contract components');
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, id + ' ' + key);
}

function totals(packages) {
  const keys = Object.values(packages).flatMap(Object.keys);
  return {
    packages: Object.keys(packages).length,
    publicTools: keys.filter(key => key.startsWith('tool/')).length,
    hostOnly: keys.filter(key => key.startsWith('host/')).length,
  };
}

export function verifyProtocolMigration(root = repository) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  const readGit = (ref, path) => JSON.parse(git('show', ref + ':' + path));
  const review = JSON.parse(readFileSync(join(root, reviewFile), 'utf8'));
  assert.equal(review.schemaVersion, 1);
  assert.equal(review.status, 'approved', 'Protocol changes require exact engineering review');
  assert.equal(review.candidate.contractDigest, migrationDigest, 'Review must name the original November 22 projection');
  const historical = {}, sources = {}, active = {};
  for (const profile of profiles) {
    const distribution = 'plugins/' + profile, packagesDir = distribution + '/packages';
    const originals = git('ls-tree', '--name-only', baseline + ':' + packagesDir).trim().split('\n');
    const additions = Object.entries(review.additions).filter(([, item]) => item.profile === profile).map(([name]) => name);
    const names = readdirSync(join(root, packagesDir)).sort();
    assert.deepEqual(names, [...originals, ...additions].sort(), profile + ' migrated package set');
    const profileData = readProfile(join(root, distribution));
    assert.equal(profileData.discover, true, profile + ' package discovery');
    const exclusions = profileData.exclude ?? [];
    assert.deepEqual([...exclusions].sort(), profile === 'api-v1' ? [] : ['portfolio-execution', 'rss-collect', 'trading-decision']);
    const versions = new Map(readGit(versionBaseline, distribution + '/official-plugins.lock.json').packages.map(item => [item.id, item.version]));
    for (const name of names) {
      const dir = packagesDir + '/' + name;
      const current = readPackageDirectory(join(root, dir)), id = current.manifest.id;
      assert.equal(id, 'sesame/' + name);
      assert.ok(!Object.hasOwn(sources, id), 'Duplicate ' + id);
      sources[id] = contractParts(current);
      if (!exclusions.includes(name)) active[id] = sources[id];
      if (workflows.has(id)) assert.ok(current.workflows.length, id + ' requires a workflow definition');
      if (additions.includes(name)) {
        const addition = review.additions[name];
        assert.ok(addition.reason.trim().length >= 20, id + ' requires an addition review');
        assert.equal(contractDigest(sources[id]), addition.digest, id + ' reviewed addition');
        continue;
      }
      const before = legacyProjection(readGit(baseline, dir + '/plugin.json'), readGit(baseline, dir + '/capabilities.json'));
      assert.equal(before.manifest.id, id);
      historical[id] = reviewedParts(contractParts(before), review.migration[name], id);
      assert.ok(versions.has(id), id + ' missing from the committed official lock');
      verifyCurrentContract(id, historical[id], versions.get(id), review.updates[name], sources[id]);
    }
  }
  for (const name of [...Object.keys(review.migration), ...Object.keys(review.updates)]) {
    assert.ok(Object.hasOwn(historical, 'sesame/' + name), 'Review names an unknown original package: ' + name);
  }
  for (const name of Object.keys(review.additions)) assert.ok(Object.hasOwn(sources, 'sesame/' + name), 'Unknown addition: ' + name);
  // The independent candidate digest is for the original 59 migrated packages.
  // Its local Git object was never published. The reviewed exceptions make the
  // comparison reproducible from the committed JSON baseline in a fresh clone.
  assert.equal(contractDigest(historical), migrationDigest, 'November 22 migrated contracts');
  const migrated = totals(historical), retained = totals(sources), distributed = totals(active);
  assert.deepEqual(migrated, { packages: 59, publicTools: 293, hostOnly: 127 });
  assert.deepEqual(retained, { packages: 62, publicTools: 316, hostOnly: 168 });
  assert.deepEqual(distributed, { packages: 59, publicTools: 293, hostOnly: 162 });
  return { baseline, migrated, retained, distributed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(verifyProtocolMigration(process.argv[2] ? resolve(process.argv[2]) : repository)));
}
