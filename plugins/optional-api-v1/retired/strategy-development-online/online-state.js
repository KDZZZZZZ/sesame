import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** A worker can be replaced between an event and its broker receipt. Keep both in one local WAL. */
export function openOnlineState(root) {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, 'online-strategies.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS plans(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, wake INTEGER,
      body TEXT NOT NULL, lease TEXT, lease_until INTEGER
    );
    CREATE INDEX IF NOT EXISTS plans_wake ON plans(status,wake);
    CREATE INDEX IF NOT EXISTS plans_owner ON plans(owner);
    CREATE TABLE IF NOT EXISTS events(
      plan TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, rank INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, body TEXT, handled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(plan,id)
    );
    CREATE INDEX IF NOT EXISTS events_ready ON events(plan,handled,at,rank);
    CREATE TABLE IF NOT EXISTS event_audits(plan TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(plan,id));
    CREATE INDEX IF NOT EXISTS events_failed ON event_audits(plan,json_extract(body,'$.lastFailureAt') DESC)
      WHERE json_extract(body,'$.lastFailureAt') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS event_retries(plan TEXT NOT NULL,operation TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(plan,operation));`);
  const sql = text => db.prepare(text);
  const findPlan = sql('SELECT body FROM plans WHERE id=?');
  const ownerPlans = sql('SELECT body FROM plans WHERE owner=? ORDER BY id');
  const due = sql(`SELECT body FROM plans WHERE status IN ('waiting','active','blocked','dispatching','unknown')
    AND wake <= ? AND (lease IS NULL OR lease_until<=?) ORDER BY wake, id LIMIT ?`);
  const writePlan = sql(`INSERT INTO plans(id,owner,status,wake,body) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,wake=excluded.wake,body=excluded.body`);
  const claim = sql('UPDATE plans SET lease=?, lease_until=? WHERE id=? AND (lease IS NULL OR lease_until<=?)');
  const renew = sql('UPDATE plans SET lease_until=? WHERE id=? AND lease=?');
  const release = sql('UPDATE plans SET lease=NULL,lease_until=NULL WHERE id=? AND lease=?');
  const revoke = sql('UPDATE plans SET lease=NULL,lease_until=NULL WHERE id=?');
  const fenced = sql('SELECT 1 AS held FROM plans WHERE id=? AND lease=?');
  const findEvent = sql('SELECT fingerprint,at FROM events WHERE plan=? AND id=?');
  const findBody = sql('SELECT body FROM events WHERE plan=? AND id=? AND handled=0');
  const readAudit = sql('SELECT body FROM event_audits WHERE plan=? AND id=?');
  const failed = sql(`SELECT body FROM event_audits WHERE plan=? AND json_extract(body,'$.lastFailureAt') IS NOT NULL
    ORDER BY json_extract(body,'$.lastFailureAt') DESC,rowid DESC LIMIT 16`);
  const legacy = sql("SELECT id,at,handled,json_extract(body,'$.kind') AS kind FROM events WHERE plan=? AND id=?");
  const writeAudit = sql('INSERT INTO event_audits VALUES(?,?,?) ON CONFLICT(plan,id) DO UPDATE SET body=excluded.body');
  const readRetry = sql('SELECT event FROM event_retries WHERE plan=? AND operation=?');
  const putRetry = sql('INSERT INTO event_retries VALUES(?,?,?)');
  const putEvent = sql('INSERT INTO events(plan,id,at,rank,fingerprint,body,handled) VALUES(?,?,?,?,?,?,?)');
  const take = sql('SELECT body FROM events WHERE plan=? AND handled=0 AND at<=? ORDER BY at,rank,rowid LIMIT 1');
  const nextAt = sql('SELECT MIN(at) AS at FROM events WHERE plan=? AND handled=0');
  const queuedAt = sql('SELECT at FROM events WHERE plan=? AND id=? AND handled=0');
  const mark = sql('UPDATE events SET handled=1,body=NULL WHERE plan=? AND id=? AND handled=0');
  const rememberLegacy = sql(`INSERT OR IGNORE INTO event_audits SELECT plan,id,json_object('id',id,'at',at,
    'kind',json_extract(body,'$.kind'),'attempts',0) FROM events WHERE plan=? AND handled=0
    AND NOT EXISTS (SELECT 1 FROM event_audits a WHERE a.plan=events.plan AND a.id=events.id)`);
  const finishAudits = sql(`UPDATE event_audits SET body=json_set(body,'$.status',?,'$.code',?,
    '$.nextAttemptAt',NULL,'$.finishedAt',?,'$.blockedBy',?) WHERE plan=? AND id IN (SELECT id FROM events WHERE plan=? AND handled=0)`);
  const finishPending = sql('UPDATE events SET handled=1,body=NULL WHERE plan=? AND handled=0');
  const decode = row => row ? JSON.parse(row.body) : undefined;
  function audit(plan, id) {
    const recorded = decode(readAudit.get(plan, id));
    if (recorded) return recorded;
    const row = legacy.get(plan, id);
    return row ? { id, at: row.at, kind: row.kind, status: row.handled ? 'handled_legacy' : 'queued',
      attempts: row.handled ? null : 0, code: row.handled ? 'LEGACY_OUTCOME_UNRECORDED' : null } : null;
  }
  function saveAudit(plan, record) {
    writeAudit.run(plan, record.id, JSON.stringify(record));
    return record;
  }
  let inTransaction = false;
  return {
    transaction(fn) {
      if (inTransaction) return fn();
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally { inTransaction = false; }
    },
    read: id => decode(findPlan.get(id)),
    list: owner => ownerPlans.all(owner).map(decode),
    due: (now, limit) => due.all(now, now, limit).map(decode),
    write(plan) { writePlan.run(plan.id, plan.ownerSessionId, plan.status, plan.nextWakeAt, JSON.stringify(plan)); return plan; },
    claim: (id, token, now, lifetime) => claim.run(token, now + lifetime, id, now).changes === 1,
    renew: (id, token, until) => renew.run(until, id, token).changes === 1,
    release: (id, token) => release.run(id, token),
    revoke: id => revoke.run(id),
    held: (id, token) => Boolean(fenced.get(id, token)),
    fingerprint: (id, eventId) => findEvent.get(id, eventId)?.fingerprint,
    observedAt: (id, eventId) => findEvent.get(id, eventId)?.at ?? null,
    audit, saveAudit,
    recentFailures: id => failed.all(id).map(decode),
    retryRequest: (id, op) => readRetry.get(id, op)?.event,
    saveRetry: (id, op, event) => putRetry.run(id, op, event),
    event(id, event, rank, fingerprint, handled, status = handled ? 'skipped' : 'queued', code = null) {
      putEvent.run(id, event.id, event.at, rank, fingerprint, handled ? null : JSON.stringify(event), handled ? 1 : 0);
      saveAudit(id, { id: event.id, kind: event.kind, at: event.at, status, code, attempts: 0 });
    },
    pending: (id, eventId) => decode(findBody.get(id, eventId)),
    next: (id, now) => decode(take.get(id, now)),
    nextAt: id => nextAt.get(id).at,
    queuedAt: (id, eventId) => queuedAt.get(id, eventId)?.at ?? null,
    done(id, eventId, status = 'processed', code = null, at = null) {
      const current = audit(id, eventId);
      if (!current || mark.run(id, eventId).changes !== 1) return false;
      saveAudit(id, { ...current, status, code, finishedAt: at, nextAttemptAt: null });
      return true;
    },
    closePending(id, status, code, at, blockedBy = null) {
      rememberLegacy.run(id);
      finishAudits.run(status, code, at, blockedBy, id, id);
      return finishPending.run(id).changes;
    },
    close: () => db.close(),
  };
}
