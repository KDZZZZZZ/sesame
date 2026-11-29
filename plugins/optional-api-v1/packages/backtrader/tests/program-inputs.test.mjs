import assert from 'node:assert/strict';
import test from 'node:test';
import { fixedRows } from '../fixed-input.js';
import { sideData } from '../program-inputs.js';

const instant = unixMs => ({ basis: 'utc', unixMs });
const ref = { kind: 'data' };
const first = Date.parse('2026-03-20T12:00:00Z');
function rows() {
  return [0, 1].map(i => ({ datetime: instant(first + 60000 * i), end_time: instant(first + 60000 * (i + 1)),
    is_closed: true, open: '101', high: '102', low: '99', close: '100', volume: '55' }));
}
const coverage = { requested: { from: instant(first), to: instant(first + 120000) }, complete: true };
function input(rows) {
  const bytes = Buffer.from(JSON.stringify(rows));
  return { resources: { read: (_ref, query) => query.part === 'manifest' ? {
    blobs: [{ path: 'rows.json', size: bytes.length }],
    content: { format: 'json-rows', path: 'rows.json', rowCount: rows.length, provenance: { kind: 'observed', coverage } },
  } : { total: bytes.length, content: bytes.toString('base64') } } };
}
test('program data uses published market closure and preserves later knowledge time and provider coverage', async () => {
  const values = rows();
  values[1].available_at = instant(first + 125000);
  const result = await fixedRows(input(values), ref, {}, true);
  assert.equal(result.rows[0].openTime, '2026-03-20T12:00:00.000Z');
  assert.equal(result.rows[0].datetime, '2026-03-20T12:01:00.000Z');
  assert.equal(result.rows[1].availableAt, '2026-03-20T12:02:05.000Z');
  assert.deepEqual(result.coverage, coverage);
});
test('program data rejects a forming candle, availability preceding closure, and an unresolved broker clock', async () => {
  for (const mutation of [
    row => { row.is_closed = false; },
    row => { row.availableAt = instant(first); },
    row => { row.end_time = { basis: 'wall', value: '2026-03-20T12:01:00', authority: 'server', zone: 'broker' }; },
  ]) {
    const values = rows();
    mutation(values[0]);
    await assert.rejects(fixedRows(input(values), ref, {}, true));
  }
});

test('data_snapshot side windows use every retained coverage page and its observation cutoff', async () => {
  const data = { id: 'news', revision: '1', kind: 'data', schemaVersion: '1.0.0', digest: 'sha256:' + '3'.repeat(64) };
  const evidence = { ...data, id: 'evidence', kind: 'resource', digest: 'sha256:' + '4'.repeat(64) };
  const gap = { from: instant(first + 500), to: instant(first + 1000) };
  const page = () => ({ metadata: { snapshotId: 'the-snapshot', consistency: 'snapshot', coverage: { ...coverage, gaps: [] },
    meta: { observedAt: first + 90000, freshness: 'live' } } });
  const pages = [page(), page()];
  const archive = { content: { type: 'captured-data-evidence', path: 'evidence.json' } };
  const table = { dependencies: [evidence], blobs: [{ path: 'rows.json', size: 2 }], content: {
    format: 'json-rows', path: 'rows.json', rowCount: 0, provenance: { kind: 'derived', references: [evidence],
      paginationComplete: true, registration: pages[0].metadata },
  } };
  const host = { resources: { read(ref, q) {
    if (q.part === 'metadata') return { ref, producer: { id: 'sesame/data-access' }, createdAt: first + 100000 };
    if (q.part === 'manifest') return ref.id === data.id ? table : archive;
    const value = Buffer.from(JSON.stringify(ref.id === data.id ? [] : { pages }));
    return { total: value.length, content: value.toString('base64') };
  } } };
  const read = async () => (await sideData(host, data)).coverage;
  pages[1].metadata.coverage.gaps.push({ range: gap, reason: 'not_available' });
  pages[1].metadata.meta.observedAt = first + 80000;
  assert.deepEqual(await read(), { complete: true, from: new Date(first).toISOString(), to: new Date(first + 80000).toISOString(),
    gaps: [{ from: new Date(first + 500).toISOString(), to: new Date(first + 1000).toISOString() }] });
  pages[1].metadata.coverage.complete = false;
  assert.equal((await read()).complete, false);
  pages[1].metadata.coverage.complete = true;
  pages[1].metadata.meta.freshness = 'stale';
  assert.equal((await read()).complete, false);
  pages[1].metadata.meta.freshness = 'live';
  pages[1].metadata.snapshotId = 'changed';
  assert.equal((await read()).complete, false);
  pages[1].metadata.snapshotId = 'the-snapshot';
  delete pages[1].metadata.coverage;
  assert.equal((await read()).complete, false);
});
