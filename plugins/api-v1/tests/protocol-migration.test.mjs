import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { contractParts, verifyCurrentContract } from '../scripts/verify-protocol-migration.mjs';

test('the exact reviewed QMT read contract still rejects schema, permission, consumer and version drift', () => {
  const current = readPackageDirectory(new URL('../../optional-api-v1/packages/qmt/', import.meta.url));
  const review = JSON.parse(readFileSync(new URL('./fixtures/protocol-migration-reviewed-changes.json', import.meta.url), 'utf8'));
  const readTool = pkg => pkg.capabilities.capabilities.find(cap => cap.id === 'qmt_read');
  const earlier = structuredClone(current);
  readTool(earlier).description = 'Previous description';
  const historical = contractParts(earlier), { id, version } = current.manifest;
  const entry = {
    reason: review.updates.qmt.reason,
    changes: { 'tool/qmt_read': review.updates.qmt.changes['tool/qmt_read'] },
  };
  const verify = pkg => verifyCurrentContract(id, historical, version, entry, contractParts(pkg));
  verify(current);

  for (const [mutate, expectedError] of [
    [pkg => { readTool(pkg).inputSchema.type = 'array'; }, /tool\/qmt_read/],
    [pkg => { pkg.manifest.permissions = { scopes: [], calls: ['fixture/extra#write'] }; }, /manifest\/permissions|reviewed contract components/],
    [pkg => { readTool(pkg).consumers = ['host']; }, /reviewed contract components/],
    [pkg => { pkg.manifest.version = '9.9.9'; }, /manifest\/version/],
  ]) {
    const changed = structuredClone(current);
    mutate(changed);
    assert.throws(() => verify(changed), expectedError);
  }
});
