import test from 'node:test';
import assert from 'node:assert/strict';
import { datasetSnapshot } from '../packages/judgment-evolution/evidence.js';
import { createCapabilities as judgmentTools } from '../packages/judgment-evolution/tools.js';
import { createCapabilities as webTools } from '../packages/web-sources/index.js';
import { closeEvidenceStore } from '../packages/web-sources/evidence-store.js';
import { closeRecords as closeLegacy } from '../packages/financial-research/records.js';
import { legacySnapshot } from './financial-research-legacy-fixture.mjs';
import { hostRoot, nativeHost } from './host-v2-fixture.mjs';

const id = 'financial-research-51b7eda7-6af1-40e8-9974-e713348d6b94', rawId = id + '-raw';
const legacy = { providerId: 'sesame/financial-research#evidence', revision: 'sha256:' + '1'.repeat(64) };
const current = { providerId: 'sesame/web-sources#evidence', revision: 'sha256:' + '2'.repeat(64) };
const reference = { datasetId: id, source: legacy, query: { dataset_id: id } };

function fixture({ legacyInstalled = false, producer = 'sesame/financial-research' } = {}) {
  const calls = [], data = {
    sources({ providerId }) {
      const refs = legacyInstalled ? [legacy, current] : [current];
      return { items: refs.filter(ref => ref.providerId === providerId).map(ref => ({ ref, available: true })) };
    },
    query({ source, input: { dataset_id }, cursor }) {
      calls.push(source);
      assert.deepEqual(source, legacyInstalled ? legacy : current);
      const parent = dataset_id === id, index = cursor ? 1 : 0;
      return { items: [{ index }], metadata: { id: dataset_id, producer_plugin_id: producer,
        input_ids: parent ? [rawId] : [], inputs: parent ? [{ datasetId: rawId, query: { dataset_id: rawId } }] : [] },
        ...(parent && !cursor ? { nextCursor: 'next' } : {}) };
    },
  };
  return { data, calls };
}

test('judgment follows historical evidence references and all pages and ancestors after the producer retires', async () => {
  for (const legacyInstalled of [true, false]) {
    const host = fixture({ legacyInstalled });
    const saved = await datasetSnapshot(host, [reference]);
    assert.deepEqual(saved.get(id).rows, [{ index: 0 }, { index: 1 }]);
    assert.deepEqual(saved.get(rawId).rows, [{ index: 0 }]);
    assert.deepEqual(saved.get(rawId).source, legacy);
    assert.equal(saved.get(id).producer_plugin_id, 'sesame/financial-research');
    assert.equal(host.calls.length, 3);
  }
});

test('legacy replay rejects mismatched dataset identity, producer, or source shape', async () => {
  await assert.rejects(datasetSnapshot(fixture({ producer: 'other/plugin' }), [reference]), { code: 'INVALID_EVIDENCE' });
  for (const change of [
    { datasetId: 'not-a-research-dataset' }, { query: { dataset_id: rawId } }, { query: { ...reference.query, url: 'https://example.org' } },
    { source: { ...legacy, binding: { other: true } } }, { source: { ...legacy, revision: '' } },
  ]) {
    const host = fixture();
    await assert.rejects(datasetSnapshot(host, [{ ...reference, ...change }]), { code: 'INVALID_EVIDENCE' });
    assert.deepEqual(host.calls, []);
  }
});

test('host judgment reopens the old SQLite evidence through the current source and keeps the original DataRefs', { skip: !hostRoot }, async t => {
  const fixture = await nativeHost(t);
  const old = fixture.attach('financial-research', () => []);
  const frozen = await legacySnapshot(old, 'macro');
  const savedSource = { providerId: legacy.providerId, revision: old.context.pluginRevision };
  closeLegacy(old);
  fixture.runtime.plugins.entries.delete('sesame/financial-research');
  const web = fixture.attach('web-sources', webTools);
  fixture.onDispose(() => closeEvidenceStore(web));
  const judgment = fixture.attach('judgment-evolution', judgmentTools);
  const evidence = await datasetSnapshot(judgment, [{ datasetId: frozen.dataset_id, source: savedSource, query: { dataset_id: frozen.dataset_id } }]);
  const normalized = evidence.get(frozen.dataset_id), raw = evidence.get(frozen.raw_dataset_id);
  assert.deepEqual(normalized.ref, frozen.ref);
  assert.deepEqual(raw.ref, frozen.raw_ref);
  assert.deepEqual(raw.source, savedSource);
  assert.equal(raw.producer_plugin_id, 'sesame/financial-research');
  assert.equal(normalized.rows[0].data.amount, '1.0000000000000001');
  assert.equal(normalized.provenance.series.id, 'DGS10');
  const publicSource = (await judgment.data.sources({ providerId: current.providerId })).items[0].ref;
  const viaCurrent = await datasetSnapshot(judgment, [{ datasetId: frozen.dataset_id, source: publicSource, query: { dataset_id: frozen.dataset_id } }]);
  assert.equal(viaCurrent.get(frozen.raw_dataset_id).producer_plugin_id, 'sesame/financial-research');
  assert.deepEqual(viaCurrent.get(frozen.dataset_id).ref, frozen.ref);
});
