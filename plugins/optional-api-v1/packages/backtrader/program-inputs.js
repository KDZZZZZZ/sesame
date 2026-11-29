import { readFile } from 'node:fs/promises';
import { check, digest, canonical } from '@sesame/plugin-sdk/protocol';
import { readEntry } from './resource-files.js';

export const runtimeVersion = 'strategy-ctx-v1';
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true });

export async function programRuntime() {
  const files = ['runner.py', 'strategy_adapter.py', 'strategy_context.py', 'program_step.py', 'program-step.js', 'resident-step.js', 'resident_step.py', 'program-inputs.js', 'fixed-input.js', 'backtest.js', 'results.js', 'environment.js'];
  const contents = await Promise.all(files.map(async name => [name, digest(await readFile(new URL(name, import.meta.url)))]));
  return { runtimeVersion, adapterDigest: digest(contents) };
}

function requireRef(ref, kind) {
  check(ref?.kind === kind && ref.schemaVersion === '1.0.0' && typeof ref.id === 'string' && ref.id &&
    typeof ref.revision === 'string' && ref.revision && digestPattern.test(ref.digest), 'Expected fixed ' + kind + ' reference');
}

function utcMilliseconds(value) {
  if (value?.basis === 'utc' && Number.isSafeInteger(value.unixMs)) return value.unixMs;
  if (typeof value === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(value)) return Date.parse(value);
  return NaN;
}

// data_snapshot retains the first page's registration on the DataRef and all
// pages in its immutable evidence. A complete first page alone proves no range.
async function retainedCoverage(host, ref, manifest, signal) {
  const { content, dependencies } = manifest, p = content.provenance;
  if (content.coverage ?? p.coverage) return content.coverage ?? p.coverage;
  const initial = p.registration?.coverage ?? p.registration?.provenance?.coverage;
  if (!initial || initial.complete !== true || p.paginationComplete !== true) return initial ? { complete: false } : null;
  const evidence = p.references?.[0];
  if (evidence?.kind !== 'resource' || !dependencies?.some(item => canonical(item) === canonical(evidence))) return { complete: false };
  const [dataMeta, evidenceMeta, archive] = await Promise.all([host.resources.read(ref, { part: 'metadata' }),
    host.resources.read(evidence, { part: 'metadata' }), host.resources.read(evidence, { part: 'manifest' })]);
  if (dataMeta.producer?.id !== 'sesame/data-access' || evidenceMeta.producer?.id !== 'sesame/data-access'
    || canonical(dataMeta.ref) !== canonical(ref) || canonical(evidenceMeta.ref) !== canonical(evidence)
    || archive.content?.type !== 'captured-data-evidence') return { complete: false };
  signal?.throwIfAborted();
  const { pages } = JSON.parse(decoder.decode(await readEntry(host, evidence, archive.content.path, 16 * 1024 * 1024)));
  const bounds = initial.requested ?? initial, from = utcMilliseconds(bounds.from);
  let through = utcMilliseconds(bounds.to);
  if (!Array.isArray(pages) || !pages.length || !Number.isFinite(from) || !Number.isFinite(through)) return { complete: false };
  const gaps = new Map(), snapshot = pages[0]?.metadata?.snapshotId;
  for (const page of pages) {
    const meta = page.metadata, coverage = meta?.coverage ?? meta?.provenance?.coverage, range = coverage?.requested ?? coverage;
    if (coverage?.complete !== true || meta.truncated === true || meta.consistency === 'best_effort' || meta.meta?.freshness === 'stale'
      || utcMilliseconds(range.from) !== from || utcMilliseconds(range.to) !== utcMilliseconds(bounds.to)) return { complete: false };
    if (pages.length > 1 && (typeof snapshot !== 'string' || !snapshot || meta.snapshotId !== snapshot || meta.consistency !== 'snapshot'))
      return { complete: false };
    // Publication is an upper bound even when a provider does not return an observation clock.
    const observed = meta.meta?.observedAt ?? evidenceMeta.createdAt;
    if (!Number.isSafeInteger(observed) || !Number.isSafeInteger(evidenceMeta.createdAt)) return { complete: false };
    through = Math.min(through, observed, evidenceMeta.createdAt);
    if (coverage.gaps != null && !Array.isArray(coverage.gaps)) return { complete: false };
    for (const gap of coverage.gaps ?? []) {
      const interval = gap?.range ?? gap, start = utcMilliseconds(interval?.from), end = utcMilliseconds(interval?.to);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return { complete: false };
      gaps.set(start + '/' + end, { from: new Date(start).toISOString(), to: new Date(end).toISOString() });
    }
  }
  if (from > through) return { complete: false };
  return { complete: true, from: new Date(from).toISOString(), to: new Date(through).toISOString(), gaps: [...gaps.values()] };
}

export async function sideData(host, ref, signal) {
  signal?.throwIfAborted();
  requireRef(ref, 'data');
  const manifest = await host.resources.read(ref, { part: 'manifest' }), { content, blobs } = manifest;
  check(content?.format === 'json-rows' && blobs?.some(item => item.path === content.path && item.size <= 8 * 1024 * 1024),
    'Strategy side inputs require frozen json-rows data <=8MiB');
  const bytes = await readEntry(host, ref, content.path, 8 * 1024 * 1024);
  const rows = JSON.parse(decoder.decode(bytes));
  check(Array.isArray(rows) && rows.length === content.rowCount && rows.length <= 100000 && rows.every(x => x && typeof x === 'object' && !Array.isArray(x)),
    'Invalid side input rows or count');
  check(['demo', 'observed', 'derived', 'user_input'].includes(content.provenance?.kind), 'Missing side input provenance');
  return { ref, rows, size: bytes.length, coverage: await retainedCoverage(host, ref, manifest, signal), origin: content.provenance.kind };
}

export async function loadProgram(host, args, signal, { online = false } = {}) {
  requireRef(args.program_ref, 'resource');
  const ref = args.program_ref;
  const [manifest, metadata, adapter] = await Promise.all([
    host.resources.read(ref, { part: 'manifest' }), host.resources.read(ref, { part: 'metadata' }), programRuntime(),
  ]);
  check(metadata.producer?.id === 'sesame/strategy-development' && canonical(metadata.ref) === canonical(ref) &&
    manifest.content?.type === 'strategy-development.program' && manifest.content.path === 'record.json', 'Use the fixed program published by strategy-development');
  const bytes = await readEntry(host, ref, manifest.content.path, 4 * 1024 * 1024);
  const encoded = decoder.decode(bytes);
  check(digest(encoded) === manifest.content.digest, 'Frozen strategy program digest mismatch');
  const record = JSON.parse(encoded);
  check(record.version === 1 && record.runtimeVersion === runtimeVersion && record.manifest && record.files && typeof record.files === 'object',
    'Unsupported frozen strategy runtime');
  check((!args.adapter_digest || args.adapter_digest === adapter.adapterDigest) &&
    (!record.adapterDigest || record.adapterDigest === adapter.adapterDigest), 'Pinned strategy adapter differs from the installed adapter');
  const declared = record.manifest.inputs ?? {};
  const bars = Object.entries(declared).filter(([, spec]) => spec.kind === 'bars');
  const marked = bars.filter(([, spec]) => spec.primary === true || spec.binding === 'primary');
  const primaries = marked.length ? marked : bars;
  check(primaries.length === 1 || (online && bars.length === 0), 'Bind the execution feed to one declared primary bars alias');
  const primary = primaries[0]?.[0] ?? null;
  const side = Object.create(null);
  let sideBytes = 0;
  for (const [name, source] of Object.entries(args.program_inputs ?? {})) {
    check(Object.hasOwn(declared, name) && name !== primary, 'Unknown or primary strategy side input ' + name);
    const data = await sideData(host, source, signal);
    sideBytes += data.size;
    check(sideBytes <= 24 * 1024 * 1024, 'Strategy side inputs together exceed 24MiB');
    side[name] = data;
  }
  for (const name of Object.keys(declared)) {
    if (name === primary || Object.hasOwn(side, name)) continue;
    check(online, 'Every declared side input needs a fixed program_inputs DataRef');
    side[name] = { ref: null, rows: [], coverage: null };
  }
  const timeline = args.model_timeline ? await sideData(host, args.model_timeline, signal) : null;
  const events = args.event_stream ? await sideData(host, args.event_stream, signal) : null;
  const programDigest = digest(record);
  const receipt = { programRef: ref, programDigest, adapterDigest: adapter.adapterDigest, programInputs: args.program_inputs ?? {},
    ...(args.model_timeline ? { modelTimeline: args.model_timeline } : {}), ...(events ? { eventStream: args.event_stream } : {}) };
  return { record, primary, side, timeline, events, receipt,
    demo: [manifest.provenance, ...Object.values(side), timeline, events].some(x => x?.kind === 'demo' || x?.origin === 'demo') };
}
