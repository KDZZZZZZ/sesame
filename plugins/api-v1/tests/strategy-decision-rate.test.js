import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { DecisionRateLimits } from '../packages/strategy-authoring/lib/decision-rate.js';
import { DecisionRecords } from '../packages/strategy-authoring/lib/decision-records.js';
import { activateDecisions, disposeDecisions } from '../packages/strategy-authoring/lib/decision-service.js';
import { createDecisionCapabilities } from '../packages/strategy-authoring/lib/agent-decision-tools.js';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'sesame-strategy-rate-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('rolling admissions survive restart, a backwards clock and a lower or higher configured limit', t => {
  const path = directory(t);
  let records = new DecisionRecords(path);
  try {
    let limits = new DecisionRateLimits(records);
    assert.equal(limits.inspect('a', 0).requestsPerMinute, 10);
    limits.configure('a', 3, 1000);
    for (const now of [1000, 2000, 1500]) assert.equal(limits.admit('a', now).allowed, true);
    assert.equal(limits.admit('a', 1000).nextAt, 61000);
    records.close();
    records = new DecisionRecords(path);
    limits = new DecisionRateLimits(records);
    const lowered = limits.configure('a', 1, 2500);
    assert.equal(lowered.used, 3);
    assert.equal(lowered.nextAt, 62000);
    assert.equal(limits.admit('a', 61999).allowed, false);
    assert.equal(limits.admit('b', 61999).allowed, true);
    assert.equal(limits.admit('a', 62000).allowed, true);
    assert.equal(limits.configure('a', 2, 62000).remaining, 1);
    assert.equal(limits.admit('a', 62000).reason, 'pacing');
    assert.equal(limits.admit('a', 121999).allowed, false);
    assert.equal(limits.admit('a', 122000).allowed, true);
    for (const invalid of [undefined, 0, 1.5, 6001, '10']) assert.throws(() => limits.configure('a', invalid, 62000), /requests_per_minute/);
    assert.throws(() => limits.configure(' ', 1, 62000), /provider/);
  } finally { records.close(); }
});

test('cooldown survives restart, cannot be shortened by new settings, and only holds the throttled provider', t => {
  const path = directory(t);
  let records = new DecisionRecords(path);
  try {
    let limits = new DecisionRateLimits(records);
    assert.equal(limits.throttle('agy', 1000).nextAt, 61000);
    assert.equal(limits.throttle('agy', 2000, 180000).cooldownUntil, 182000);
    assert.equal(limits.throttle('agy', 2100, 10).nextAt, 182000);
    assert.equal(limits.configure('agy', 50, 2200).reason, 'cooldown');
    assert.equal(limits.admit('alternate', 3000).allowed, true);
    assert.equal(limits.admit('agy', 181999).used, 0);
    records.close();
    records = new DecisionRecords(path);
    limits = new DecisionRateLimits(records);
    assert.equal(limits.inspect('agy', 181999).reason, 'cooldown');
    assert.equal(limits.admit('agy', 182000).allowed, true);
    assert.equal(limits.throttle('agy', 183000, 0).cooldownUntil, 184000);
    assert.equal(limits.throttle('agy', 183001, Number.MAX_SAFE_INTEGER).nextAt, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(limits.list(183002).map(row => row.provider), ['agy', 'alternate']);
  } finally { records.close(); }
});

test('hitting the local ceiling spaces subsequent starts; success raises the learned rate one RPM per quiet minute', t => {
  const path = directory(t);
  let records = new DecisionRecords(path);
  try {
    let limits = new DecisionRateLimits(records);
    for (let i = 0; i < 10; i++) assert.equal(limits.admit('agy', 1000).allowed, true);
    const pressured = limits.inspect('agy', 1000);
    assert.equal(pressured.effectiveRequestsPerMinute, 8);
    assert.equal(pressured.minIntervalMs, 7500);
    assert.equal(pressured.nextAt, 61000);
    assert.equal(pressured.lastPressureReason, 'rpm');
    limits.succeeded('agy', 1500);
    assert.equal(limits.inspect('agy', 61000).effectiveRequestsPerMinute, 8);
    assert.equal(limits.admit('agy', 61000).allowed, true);
    for (let i = 0; i < 40; i++) assert.equal(limits.admit('agy', 61000).reason, 'pacing');
    for (let i = 0; i < 10; i++) limits.succeeded('agy', 61001);
    assert.equal(limits.inspect('agy', 61001).effectiveRequestsPerMinute, 9);
    records.close();
    records = new DecisionRecords(path);
    limits = new DecisionRateLimits(records);
    assert.equal(limits.inspect('agy', 68499).nextAt, 68500);
    assert.equal(limits.admit('agy', 68500).allowed, true);
    assert.equal(limits.inspect('agy', 68500).nextAt, 75167);
    limits.succeeded('agy', 121000);
    assert.equal(limits.inspect('agy', 121000).effectiveRequestsPerMinute, 9);
    limits.succeeded('agy', 121001);
    assert.equal(limits.inspect('agy', 121001).minIntervalMs, 6000);
    assert.equal(limits.admit('agy', 121001).allowed, true);
    assert.equal(limits.admit('agy', 121001).reason, 'pacing');
    assert.equal(limits.inspect('other', 121001).paced, false);
  } finally { records.close(); }
});

test('upstream pressure halves the pace once per cooldown; a long idle interval alone never releases a burst', t => {
  const db = new DecisionRecords(directory(t)), limits = new DecisionRateLimits(db);
  try {
    assert.equal(limits.admit('provider', 1000).allowed, true);
    assert.equal(limits.throttle('provider', 1050, 20_000).effectiveRequestsPerMinute, 5);
    const longer = limits.throttle('provider', 1060, 30_000);
    assert.equal(longer.effectiveRequestsPerMinute, 5);
    assert.equal(longer.cooldownUntil, 31060);
    limits.succeeded('provider', 2000);
    assert.equal(limits.admit('provider', 31059).reason, 'cooldown');
    assert.equal(limits.admit('provider', 31060).allowed, true);
    assert.equal(limits.admit('provider', 31060).nextAt, 43060);
    assert.equal(limits.throttle('provider', 31061, 1000).effectiveRequestsPerMinute, 2);
    assert.equal(limits.inspect('provider', 32061).reason, 'pacing');
    assert.equal(limits.inspect('provider', 1_000_000).effectiveRequestsPerMinute, 2);
    limits.succeeded('provider', 1_000_000);
    assert.equal(limits.inspect('provider', 1_000_000).effectiveRequestsPerMinute, 3);
  } finally { db.close(); }
});

test('a recovered provider backs off again when a later rolling window fills', t => {
  const db = new DecisionRecords(directory(t)), limits = new DecisionRateLimits(db);
  try {
    limits.configure('p', 5, 1000);
    for (let i = 0; i < 5; i++) assert.ok(limits.admit('p', 1000).allowed);
    assert.equal(limits.inspect('p', 1000).effectiveRequestsPerMinute, 4);
    assert.ok(limits.admit('p', 61000).allowed);
    limits.succeeded('p', 61001);
    assert.equal(limits.inspect('p', 61001).effectiveRequestsPerMinute, 5);
    for (let i = 0; i < 5; i++) assert.ok(limits.admit('p', 121001 + i * 12000).allowed);
    const later = limits.inspect('p', 169001);
    assert.equal(later.effectiveRequestsPerMinute, 4);
    assert.equal(later.lastPressureAt, 169001);
  } finally { db.close(); }
});

test('200 competing admissions across four SQLite connections share ten starts', async t => {
  const path = directory(t);
  const initial = new DecisionRecords(path);
  initial.close();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const script = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { DecisionRateLimits } from '${new URL('../packages/strategy-authoring/lib/decision-rate.js', import.meta.url).href}';
    import { DecisionRecords } from '${new URL('../packages/strategy-authoring/lib/decision-records.js', import.meta.url).href}';
    const db = new DecisionRecords(workerData.path);
    const limits = new DecisionRateLimits(db);
    parentPort.postMessage('ready');
    Atomics.wait(workerData.signal, 0, 0);
    let admitted = 0;
    for (let i = 0; i < 50; i++) if (limits.admit('shared', 15000).allowed) admitted++;
    db.close();
    parentPort.postMessage(admitted);
  `;
  const workers = Array.from({ length: 4 }, () => new Worker(new URL('data:text/javascript,' + encodeURIComponent(script)), { workerData: { path, signal } }));
  let ready = 0;
  try {
    const counts = await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', value => {
        if (value !== 'ready') return resolve(value);
        if (++ready === workers.length) { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }
      });
    })));
    assert.equal(counts.reduce((sum, n) => sum + n, 0), 10);
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  const db = new DecisionRecords(path);
  try {
    const limits = new DecisionRateLimits(db);
    assert.equal(limits.inspect('shared', 74999).remaining, 0);
    assert.equal(limits.inspect('shared', 75000).remaining, 10);
  } finally { db.close(); }
});

test('main strategy_decision tool configures and reads the persisted shared provider budget', async t => {
  const host = { context: { kind: 'main', storageRoot: directory(t) } };
  const call = (args, execution) => createDecisionCapabilities(host)[0].execute(args, undefined, execution);
  activateDecisions(host);
  try {
    assert.deepEqual(await call({ action: 'limits' }), { windowMs: 60000, defaultRequestsPerMinute: 10, providers: [] });
    assert.equal((await call({ action: 'limits', provider: 'fixture' })).providers[0].requestsPerMinute, 10);
    assert.equal((await call({ action: 'set_limits', provider: 'fixture', requests_per_minute: 3 })).requestsPerMinute, 3);
    await assert.rejects(call({ action: 'set_limits', provider: 'fixture', requests_per_minute: 5 }, { provenance: { caller: { capabilityId: 'other#cap' } } }), { code: 'FORBIDDEN' });
    host.context.kind = 'subagent';
    await assert.rejects(call({ action: 'set_limits', provider: 'fixture', requests_per_minute: 5 }), { code: 'FORBIDDEN' });
    await disposeDecisions(host);
    activateDecisions(host);
    assert.equal((await call({ action: 'limits' })).providers[0].requestsPerMinute, 3);
  } finally { await disposeDecisions(host); }
});
