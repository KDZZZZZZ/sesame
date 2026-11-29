import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToProvider, setTimeout as wait } from 'node:timers/promises';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { openOnlineState } from './online-state.js';

const ranks = new Map([['data_update', 0], ['semantic_event', 0], ['order_update', 0], ['bar_closed', 1],
  ['quote', 2], ['model_result', 3], ['timer', 4]]);
const eligible = new Set(['waiting', 'active', 'blocked', 'dispatching', 'unknown']);
const confirmed = new Set(['validated', 'submitted', 'execution_reported', 'partially_filled', 'order_observed', 'execution_observed', 'order_cancelled', 'order_expired']);
const epoch = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const nonempty = value => typeof value === 'string' && value.length > 0;
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (condition, code, message) => { if (!condition) throw Object.assign(new Error(message), { code }); };
const diagnostic = error => ({ code: String(error?.code ?? 'SOURCE_UNAVAILABLE'), message: String(error?.message ?? error).slice(0, 1200) });
const retryBackoff = [1000, 3000];
const stepCode = error => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'STEP_FAILED';
const deterministic = new Set(['INVALID_ARGUMENT', 'SOURCE_DATA_INVALID', 'FORBIDDEN', 'IDEMPOTENCY_CONFLICT',
  'STRATEGY_STEP_FAILED', 'UNSUPPORTED_CAPABILITY', 'ACCOUNT_MISMATCH', 'INSTRUMENT_MISMATCH', 'MODEL_CHANGED']);
function eventDeadline(plan, event) {
  const { kind, payload, at } = event;
  const origin = kind === 'timer' && epoch(payload.scheduledAt) ? Math.min(at, payload.scheduledAt) : at;
  let deadline = Math.min(plan.spec.expiresAt, origin + (plan.spec.maxDecisionAgeMs ?? 60000));
  if (kind === 'quote' && epoch(payload.observation?.snapshot?.quote?.sourceTimeMs))
    deadline = Math.min(deadline, payload.observation.snapshot.quote.sourceTimeMs + 5000);
  if (kind === 'bar_closed' && epoch(payload.observation?.bars?.end)) deadline = Math.min(deadline, payload.observation.bars.end + 60000);
  if (kind === 'model_result' && payload.expiresAt) {
    const expiry = Date.parse(payload.expiresAt);
    if (epoch(expiry)) deadline = Math.min(deadline, expiry);
  }
  return deadline;
}
export const onlinePlanId = (owner, operationId) => 'online_plan_' + digest([owner, operationId]).slice(7);
const ownerOf = host => {
  fail(host?.context?.kind === 'main' && nonempty(host.context.sessionId), 'FORBIDDEN', 'An online strategy belongs to a main conversation');
  return host.context.sessionId;
};
function normalizedEvent(input) {
  fail(input && ranks.has(input.kind) && nonempty(input.id) && input.id.length <= 512 && epoch(input.at),
    'INVALID_ARGUMENT', 'Expected a supported event, a stable id and its UTC observation time in milliseconds');
  const payload = input.payload ?? {};
  fail(typeof payload === 'object' && !Array.isArray(payload), 'INVALID_ARGUMENT', 'Invalid event payload');
  return { id: input.id, kind: input.kind, at: input.at, payload: clone(payload) };
}
function addRequests(existing, requests) {
  const pending = new Map(existing.map(row => [row.requestKey, row]));
  for (const request of requests ?? []) {
    fail(request && nonempty(request.requestKey), 'INVALID_ARGUMENT', 'A model request needs a stable requestKey');
    const old = pending.get(request.requestKey);
    fail(!old || canonical(old) === canonical(request), 'IDEMPOTENCY_CONFLICT', 'Model request identity changed');
    pending.set(request.requestKey, clone(request));
  }
  return [...pending.values()];
}

export class OnlineScheduler {
  constructor(host, driver = {}, { now = Date.now, intervalMs = 1000, leaseMs = 30000, pollTimeoutMs = 8000 } = {}) {
    this.store = openOnlineState(host.context.storageRoot);
    this.driver = driver;
    this.now = now;
    this.intervalMs = intervalMs;
    this.leaseMs = leaseMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.active = new Map();
    this.closed = false;
  }

  read(id) {
    const plan = this.store.read(id);
    fail(plan, 'NOT_FOUND', 'Unknown online strategy instance');
    return plan;
  }

  get(host, id, { recentFailures = false } = {}) {
    const owner = ownerOf(host);
    let plan = this.read(id);
    fail(plan.ownerSessionId === owner, 'FORBIDDEN', 'The strategy belongs to another main conversation');
    if (!plan.operation && ['waiting', 'active', 'paused', 'blocked'].includes(plan.status) && this.now() >= plan.spec.expiresAt) {
      plan = this.store.transaction(() => {
        const latest = this.read(id);
        return latest.operation || !['waiting', 'active', 'paused', 'blocked'].includes(latest.status) ? latest : this.expire(latest);
      });
    }
    return recentFailures ? { ...plan, recentEventFailures: this.store.recentFailures(id) } : plan;
  }

  list(host) { return this.store.list(ownerOf(host)).map(plan => this.get(host, plan.id)); }

  eventStatus(host, id, eventId) {
    const plan = this.get(host, id);
    const record = this.store.audit(id, eventId);
    fail(record, 'NOT_FOUND', 'Unknown event in this strategy instance');
    if (plan.processingEvent?.id === eventId && ['failed', 'retrying'].includes(record.status) && this.now() >= record.deadlineAt)
      return this.store.transaction(() => {
        const latest = this.read(id), audit = this.store.audit(id, eventId);
        return latest.processingEvent?.id === eventId && ['failed', 'retrying'].includes(audit.status)
          ? this.failStep(latest, audit, 'EVENT_EXPIRED').eventFailure : audit;
      });
    return record;
  }

  retryEvent(host, id, eventId, operationId) {
    fail(nonempty(operationId) && operationId.length <= 128, 'INVALID_ARGUMENT', 'An owner recovery operation ID is required');
    return this.store.transaction(() => {
      const plan = this.get(host, id), previous = this.store.retryRequest(id, operationId);
      if (previous) {
        fail(previous === eventId, 'IDEMPOTENCY_CONFLICT', 'Recovery ID already identifies a different event');
        return plan;
      }
      const audit = this.eventStatus(host, id, eventId), now = this.now();
      fail(plan.status !== 'expired' && now < (audit.deadlineAt ?? plan.spec.expiresAt), 'EVENT_EXPIRED', 'The original decision deadline has passed');
      fail(plan.status === 'blocked' && !plan.operation && plan.processingEvent?.id === eventId && audit.status === 'failed',
        'INVALID_STATE', 'Only a blocked, uncommitted event can be retried');
      this.store.saveRetry(id, operationId, eventId);
      plan.eventFailure = this.store.saveAudit(id, { ...audit, status: 'retrying', cycleAttempts: 0,
        manualRetries: (audit.manualRetries ?? 0) + 1, nextAttemptAt: now });
      plan.status = 'active'; plan.nextWakeAt = now; plan.updatedAt = now;
      return this.store.write(plan);
    });
  }

  create(host, definition) {
    const owner = ownerOf(host);
    fail(definition && nonempty(definition.operationId) && epoch(definition.startAt)
      && epoch(definition.expiresAt) && definition.startAt < definition.expiresAt,
    'INVALID_ARGUMENT', 'Supply a stable operationId and an increasing UTC time window');
    if (definition.maxDecisionAgeMs !== undefined) {
      fail(Number.isSafeInteger(definition.maxDecisionAgeMs) && definition.maxDecisionAgeMs > 0 && definition.maxDecisionAgeMs <= 60000,
        'INVALID_ARGUMENT', 'maxDecisionAgeMs must be between 1 and 60000');
    }
    if (definition.timerIntervalMs !== undefined && definition.timerIntervalMs !== null) {
      fail(Number.isSafeInteger(definition.timerIntervalMs) && definition.timerIntervalMs > 0,
        'INVALID_ARGUMENT', 'timerIntervalMs must be a positive integer');
    }
    const spec = clone(definition);
    // The public creation facade hashes the user's validated input before obtaining mutable warm-up observations.
    const fingerprint = typeof spec.requestDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(spec.requestDigest) ? spec.requestDigest : digest(spec);
    const now = this.now(), id = onlinePlanId(owner, spec.operationId);
    return this.store.transaction(() => {
      const prior = this.store.read(id);
      if (prior) {
        fail(prior.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'The existing instance uses different bindings or schedule');
        return prior;
      }
      const expired = now >= spec.expiresAt;
      return this.store.write({ id, ownerSessionId: owner, spec, fingerprint, status: expired ? 'expired' : 'waiting',
        createdAt: now, updatedAt: now, nextWakeAt: expired ? null : spec.startAt, nextTimerAt: spec.startAt, lastTimerId: null,
        checkpoint: null, cursor: null, pendingModelRequests: [], operation: null, lastEvent: null, lastError: null,
        counts: { received: 0, processed: 0, skipped: 0, dispatches: 0, recoveries: 0 } });
    });
  }

  updateArmed(host, id, pause) {
    return this.store.transaction(() => {
      const plan = this.get(host, id), now = this.now();
      if (plan.operation || (pause ? !['waiting', 'active', 'blocked'].includes(plan.status) : plan.status !== 'paused')) return plan;
      this.store.revoke(id);
      if (now >= plan.spec.expiresAt) return this.expire(plan);
      if (pause && plan.processingEvent) {
        const audit = this.store.audit(id, plan.processingEvent.id);
        if (audit?.status === 'processing') {
          const paused = this.store.saveAudit(id, { ...audit, status: 'paused', code: 'PAUSED_BY_OWNER',
            pauses: (audit.pauses ?? 0) + 1, cycleAttempts: Math.max(0, audit.cycleAttempts - 1), nextAttemptAt: null });
          if (plan.eventFailure) plan.eventFailure = paused;
        }
      }
      plan.status = pause ? 'paused' : ['failed', 'expired'].includes(plan.eventFailure?.status) ? 'blocked' : 'waiting';
      plan.nextWakeAt = pause ? null : Math.max(now, plan.spec.startAt);
      plan.updatedAt = now;
      return this.store.write(plan);
    });
  }

  pause(host, id) {
    const plan = this.updateArmed(host, id, true);
    if (plan.status === 'paused') this.active.get(id)?.controller.abort();
    return plan;
  }

  resume(host, id) { return this.updateArmed(host, id, false); }

  // Agent-facing ingress resolves provider/immutable evidence before handing a normalized event to this controller.
  enqueueObserved(host, id, { id: eventId, kind, payload }) {
    return this.store.transaction(() => {
      const plan = this.get(host, id), previous = this.store.observedAt(id, eventId);
      const at = previous ?? this.now(), input = payload?.observation;
      if (previous == null) fail(!plan.operation && ['waiting', 'active', 'blocked'].includes(plan.status),
        'EVENT_NOT_ACCEPTED', 'This observation was not recorded because the strategy is ' + plan.status);
      // Before opening, the latest evidence for each binding becomes the initial condition.
      // Intermediate pre-window revisions cannot individually trigger orders at opening.
      if (previous == null && at < plan.spec.startAt && plan.status === 'waiting'
        && ['data_update', 'semantic_event'].includes(kind) && input?.side && Object.hasOwn(plan.spec.sides ?? {}, input.alias)) {
        const event = normalizedEvent({ id: eventId, kind, at, payload });
        this.store.event(id, event, ranks.get(kind), digest(event), true, 'preloaded');
        plan.preloadedSides = { ...plan.preloadedSides, [input.alias]: input.side };
        plan.counts.received++;
        plan.updatedAt = at;
        return this.store.write(plan);
      }
      return this.enqueue(host, id, { id: eventId, kind, at, payload });
    });
  }

  enqueue(host, id, event) {
    return this.store.transaction(() => {
      const plan = this.get(host, id);
      if (this.store.fingerprint(id, event.id)) { this.queue(plan, event); return plan; }
      if (plan.operation || !['waiting', 'active', 'blocked'].includes(plan.status)) return plan;
      if (this.now() >= plan.spec.expiresAt) return this.expire(plan);
      this.queue(plan, event);
      return this.store.write(plan);
    });
  }

  queue(plan, input) {
    const event = normalizedEvent(input), fingerprint = digest(event);
    const old = this.store.fingerprint(plan.id, event.id);
    if (old) {
      fail(old === fingerprint, 'IDEMPOTENCY_CONFLICT', 'A strategy event id already has different evidence');
      return;
    }
    const skipped = event.at < plan.spec.startAt || event.at >= plan.spec.expiresAt || (plan.lastEvent && event.at < plan.lastEvent.at);
    this.store.event(plan.id, event, ranks.get(event.kind), fingerprint, skipped, skipped ? 'skipped' : 'queued',
      skipped ? (event.at < plan.spec.startAt || event.at >= plan.spec.expiresAt ? 'OUTSIDE_WINDOW' : 'OUT_OF_ORDER') : null);
    plan.counts.received++;
    if (skipped) plan.counts.skipped++;
    else if (!plan.eventFailure) plan.nextWakeAt = Math.min(plan.nextWakeAt ?? event.at, event.at);
    plan.updatedAt = this.now();
  }

  plansForWake(limit = 64) {
    fail(Number.isSafeInteger(limit) && limit > 0, 'INVALID_ARGUMENT', 'Supply a positive scan limit');
    const now = this.now();
    return this.store.transaction(() => this.store.due(now, limit).filter(plan => {
      if (plan.operation || now < plan.spec.expiresAt) return true;
      this.expire(plan);
      return false;
    }));
  }

  expire(plan) {
    plan.status = 'expired';
    plan.updatedAt = this.now();
    plan.nextWakeAt = null;
    this.sealPending(plan, 'expired', 'WINDOW_EXPIRED', plan.eventFailure?.id);
    if (plan.processingEvent) {
      plan.eventFailure = this.store.audit(plan.id, plan.processingEvent.id);
      plan.processingEvent = null;
    }
    return this.store.write(plan);
  }

  sealPending(plan, status, code, blockedBy) {
    plan.counts.skipped += this.store.closePending(plan.id, status, code, this.now(), blockedBy ?? null);
    if (plan.pendingModelRequests.length) {
      plan.cursor ??= {};
      plan.cursor.modelJobs ??= {};
      for (const row of plan.pendingModelRequests) {
        const prior = plan.cursor.modelJobs[row.requestKey];
        plan.cursor.modelJobs[row.requestKey] = { ...prior, requestKey: row.requestKey, node: row.node ?? prior?.node ?? null,
          status, code, deadline: Math.min(row.deadline ?? plan.spec.expiresAt, plan.spec.expiresAt),
          checkedAt: this.now(), nextCheckAt: null, nextAttemptAt: null };
      }
    }
    plan.pendingModelRequests = [];
  }

  timerDue(plan, now) {
    if (plan.nextTimerAt === null || now < (plan.nextTimerAt ?? plan.spec.startAt)) return;
    const { startAt, expiresAt, timerIntervalMs: interval } = plan.spec;
    // A delayed wake observes the current instant. Missed periodic slots do not become a queue of executable decisions.
    const slot = interval ? Math.floor((now - startAt) / interval) : 0;
    const scheduledAt = interval ? startAt + slot * interval : startAt;
    const id = 'timer:' + new Date(scheduledAt).toISOString();
    const next = interval ? startAt + (slot + 1) * interval : null;
    plan.nextTimerAt = next !== null && next < expiresAt ? next : null;
    if (plan.lastTimerId && plan.lastTimerId !== id) {
      const queued = this.store.queuedAt(plan.id, plan.lastTimerId);
      // Keep one timely timer ahead of later arrivals when a program is slower than its cadence.
      if (queued != null && now - queued < (plan.spec.maxDecisionAgeMs ?? 60000)) return;
      if (plan.processingEvent?.id !== plan.lastTimerId && this.store.done(plan.id, plan.lastTimerId, 'skipped', 'SUPERSEDED_TIMER', now)) plan.counts.skipped++;
    }
    if (!this.store.fingerprint(plan.id, id)) this.queue(plan, { id, kind: 'timer', at: now, payload: { scheduledAt } });
    plan.lastTimerId = id;
  }

  nextWake(plan, now) {
    if (plan.eventFailure) return Math.min(plan.spec.expiresAt, now + this.intervalMs, plan.eventFailure.nextAttemptAt ?? Infinity);
    return Math.min(plan.spec.expiresAt, now + this.intervalMs, plan.nextTimerAt ?? Infinity, this.store.nextAt(plan.id) ?? Infinity);
  }

  start(wake) {
    if (this.timer || this.closed) return this;
    const visit = () => {
      try {
        for (const plan of this.plansForWake()) {
          const work = wake ? wake(plan) : this.tick(plan.id);
          Promise.resolve(work).catch(error => this.note(plan.id, error));
        }
      } catch (error) { if (!this.closed) this.lastError = diagnostic(error); }
    };
    this.timer = setInterval(visit, this.intervalMs);
    this.timer.unref?.();
    visit();
    return this;
  }

  note(id, error) {
    if (this.closed) return;
    this.store.transaction(() => {
      const plan = this.read(id);
      if (!eligible.has(plan.status)) return;
      plan.lastError = diagnostic(error);
      if (plan.operation) this.unknown(plan);
      else plan.nextWakeAt = Math.min(plan.spec.expiresAt, this.now() + this.intervalMs);
      this.store.write(plan);
    });
  }

  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.timer);
    this.closing = (async () => {
      const workers = [...this.active.values()];
      for (const worker of workers) worker.controller.abort();
      await Promise.allSettled(workers.map(worker => worker.work));
      this.store.close();
    })();
    return this.closing;
  }

  claim(id, token) {
    return this.store.transaction(() => {
      const plan = this.read(id), now = this.now();
      if (!eligible.has(plan.status)) return;
      if (!plan.operation && now >= plan.spec.expiresAt) { this.expire(plan); return; }
      if (plan.nextWakeAt > now || !this.store.claim(id, token, now, this.leaseMs)) return;
      if (!plan.operation) {
        if (plan.status !== 'blocked') plan.status = 'active';
        this.timerDue(plan, now);
      }
      plan.updatedAt = now;
      return this.store.write(plan);
    });
  }

  async tick(id, driver = this.driver, callerSignal) {
    if (this.closed) return;
    if (id === undefined) return Promise.all(this.plansForWake().map(plan => this.tick(plan.id, driver, callerSignal)));
    const prior = this.active.get(id);
    if (prior) return prior.work;
    const token = randomUUID();
    const plan = this.claim(id, token);
    if (!plan) return this.read(id);
    const controller = new AbortController(), signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    const heartbeat = setInterval(() => {
      try {
        if (!this.store.renew(id, token, this.now() + this.leaseMs)) controller.abort();
      } catch { controller.abort(); }
    }, Math.max(10, Math.floor(this.leaseMs / 3)));
    heartbeat.unref?.();
    const work = Promise.resolve().then(() => this.run(plan, token, driver, signal)).catch(error => {
      this.change(id, token, current => {
        current.lastError = diagnostic(error);
        if (current.operation) this.unknown(current);
        else if (this.now() >= current.spec.expiresAt) return this.expire(current);
        else current.nextWakeAt = Math.min(current.spec.expiresAt, this.now() + this.intervalMs);
        return this.store.write(current);
      });
    }).finally(() => {
      clearInterval(heartbeat);
      this.store.release(id, token);
      this.active.delete(id);
    }).then(() => this.read(id));
    this.active.set(id, { controller, work });
    return work;
  }

  change(id, token, fn) {
    return this.store.transaction(() => this.store.held(id, token) ? fn(this.read(id)) : undefined);
  }

  unknown(plan) {
    plan.status = 'unknown';
    plan.updatedAt = this.now();
    plan.nextWakeAt = this.now() + Math.min(60000, 5000 * 2 ** Math.min(4, plan.counts.recoveries));
  }

  failStep(plan, audit, code) {
    const now = this.now(), expired = now >= audit.deadlineAt, cycle = audit.cycleAttempts ?? 1;
    const retry = !expired && !deterministic.has(code) && cycle <= retryBackoff.length;
    const nextAttemptAt = retry ? Math.min(now + retryBackoff[cycle - 1], audit.deadlineAt) : null;
    plan.eventFailure = this.store.saveAudit(plan.id, { ...audit, status: expired ? 'expired' : retry ? 'retrying' : 'failed',
      code: expired ? 'EVENT_EXPIRED' : code, lastErrorCode: code === 'EVENT_EXPIRED' ? audit.lastErrorCode ?? code : code,
      failures: (audit.failures ?? 0) + (code === 'EVENT_EXPIRED' ? 0 : 1), lastFailureAt: code === 'EVENT_EXPIRED' ? audit.lastFailureAt ?? now : now,
      nextAttemptAt });
    if (code !== 'EVENT_EXPIRED') plan.counts.processingFailures = (plan.counts.processingFailures ?? 0) + 1;
    plan.lastError = { code: plan.eventFailure.code, message: 'Strategy event could not advance its checkpoint' };
    plan.updatedAt = now;
    if (plan.status !== 'paused') { plan.status = retry ? 'active' : 'blocked'; plan.nextWakeAt = this.nextWake(plan, now); }
    return this.store.write(plan);
  }

  async run(plan, token, driver, signal) {
    const id = plan.id;
    signal.throwIfAborted();
    if (plan.operation) {
      const current = this.change(id, token, p => {
        p.counts.recoveries++; p.updatedAt = this.now(); return this.store.write(p);
      });
      if (current) await this.receipt(current, token, driver.recover, driver, signal, true);
      return;
    }
    if (plan.status === 'blocked' || plan.eventFailure?.nextAttemptAt > this.now()) {
      if (driver.poll) await this.poll(plan, token, driver, signal);
      this.change(id, token, current => {
        const now = this.now();
        if (now >= current.spec.expiresAt) return this.expire(current);
        if (current.eventFailure?.status === 'failed' && now >= current.eventFailure.deadlineAt)
          return this.failStep(current, current.eventFailure, 'EVENT_EXPIRED');
        current.nextWakeAt = this.nextWake(current, now);
        return this.store.write(current);
      });
      return;
    }
    const stopReads = new AbortController();
    const pollAgainAt = this.now() + this.intervalMs;
    let polling, settled = !driver.poll;
    try {
      if (driver.poll) {
        const readSignal = AbortSignal.any([signal, stopReads.signal]);
        polling = this.poll(plan, token, driver, readSignal).catch(error => {
          if (!readSignal.aborted) throw error;
        }).finally(() => { settled = true; });
        // Synchronous/cached observations at the same instant precede the timer. An unavailable live feed cannot delay a timer.
        await Promise.race([polling, yieldToProvider()]);
      }
      await this.drain(id, token, driver, signal, () => settled ? null : polling,
        () => Boolean(driver.poll) && settled && this.now() >= pollAgainAt);
    } finally {
      stopReads.abort();
      await polling;
    }
  }

  async drain(id, token, driver, signal, pendingPoll, shouldRepoll) {
    // Bound each turn so a burst of market updates yields to other runs, while all unprocessed events remain durable.
    for (let n = 0; n < 64; n++) {
      signal.throwIfAborted();
      const task = this.change(id, token, current => {
        const now = this.now();
        if (now >= current.spec.expiresAt) { this.expire(current); return; }
        this.timerDue(current, now);
        const pinned = current.processingEvent;
        const event = pinned ? this.store.pending(id, pinned.id) : this.store.next(id, now);
        if (event && current.lastEvent && event.at < current.lastEvent.at) {
          this.store.done(id, event.id, 'skipped', 'OUT_OF_ORDER', now);
          current.counts.skipped++;
          this.store.write(current);
          return { skipped: true };
        }
        if (event) {
          const audit = this.store.audit(id, event.id);
          const deadlineAt = audit.deadlineAt ?? eventDeadline(current, event);
          if (pinned && (now >= deadlineAt || audit.status === 'processing')) {
            this.failStep(current, { ...audit, deadlineAt }, now >= deadlineAt ? 'EVENT_EXPIRED' : 'WORKER_INTERRUPTED');
            return;
          }
          current.processingEvent ??= { id: event.id, cursor: current.cursor, pendingModelRequests: current.pendingModelRequests };
          const attempt = this.store.saveAudit(id, { ...audit, kind: event.kind, status: 'processing', deadlineAt, attempts: (audit.attempts ?? 0) + 1,
            cycleAttempts: (audit.cycleAttempts ?? 0) + 1, lastAttemptAt: now, nextAttemptAt: null });
          if (current.eventFailure) current.eventFailure = attempt;
          this.store.write(current);
          return { current: { ...current, cursor: current.processingEvent.cursor, pendingModelRequests: current.processingEvent.pendingModelRequests }, event };
        }
        current.nextWakeAt = this.nextWake(current, now);
        this.store.write(current);
        return { wakeAt: current.nextWakeAt };
      });
      if (!task) return;
      if (task.skipped) continue;
      if (task.wakeAt !== undefined) {
        const reading = pendingPoll();
        if (!reading) return;
        const wake = new AbortController();
        try {
          await Promise.race([reading, wait(Math.max(1, task.wakeAt - this.now()), undefined,
            { signal: AbortSignal.any([signal, wake.signal]) })]);
        } finally { wake.abort(); }
        continue;
      }
      let result;
      try {
        const output = await driver.step(task.current, task.event, signal);
        signal.throwIfAborted();
        result = this.commit(id, token, task.event, output, driver);
      } catch (error) {
        signal.throwIfAborted();
        this.change(id, token, current => {
          const failed = this.failStep(current, this.store.audit(id, task.event.id), stepCode(error));
          return this.now() >= current.spec.expiresAt ? this.expire(failed) : failed;
        });
        return;
      }
      if (!result || result.status !== 'active') {
        if (result?.status === 'dispatching') {
          if (this.now() >= result.operation.expiresAt) {
            this.change(id, token, p => {
              p.operation.receipt = { status: 'expired', submissionAttempted: false };
              p.counts.dispatches--;
              return this.expire(p);
            });
          } else await this.receipt(result, token, driver.dispatch, driver, signal);
        }
        return;
      }
      // A Python step can outlast the timer interval. Yield the lease so a new tick
      // reads current quotes and completed model jobs even under continuous timer traffic.
      if (shouldRepoll()) return;
    }
  }

  async poll(plan, token, driver, signal) {
    const budget = Math.max(1, Math.min(this.pollTimeoutMs, plan.spec.expiresAt - this.now()));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
    // A provider that ignores a timeout cannot hold the timer or commit a late cursor.
    let stop;
    const interrupted = new Promise((_, reject) => {
      stop = () => reject(deadline.reason);
      if (deadline.aborted) stop();
      else deadline.addEventListener('abort', stop, { once: true });
    });
    const deliver = batch => {
      if (!batch || deadline.aborted) return;
      this.change(plan.id, token, current => {
        if (!['active', 'blocked'].includes(current.status) || current.operation) return;
        if (this.now() >= current.spec.expiresAt) return this.expire(current);
        for (const event of batch?.events ?? []) this.queue(current, event);
        if (batch?.resolvedRequests?.length) {
          const done = new Set(batch.resolvedRequests);
          current.pendingModelRequests = current.pendingModelRequests.filter(row => !done.has(row.requestKey));
        }
        if (batch && Object.hasOwn(batch, 'cursor')) current.cursor = batch.cursor;
        current.lastPollError = null;
        return this.store.write(current);
      });
    };
    try {
      const batch = await Promise.race([interrupted, Promise.resolve().then(() => driver.poll(plan, this.now(), deadline, deliver))]);
      signal.throwIfAborted();
      deliver(batch);
    } catch (error) {
      signal.throwIfAborted();
      this.change(plan.id, token, current => { current.lastPollError = diagnostic(error); return this.store.write(current); });
    } finally { deadline.removeEventListener('abort', stop); }
  }

  commit(id, token, event, output, driver) {
    return this.change(id, token, plan => {
      if (this.now() >= plan.spec.expiresAt) return this.expire(plan);
      const audit = this.store.audit(id, event.id);
      if (audit.attempts > 1 && this.now() >= audit.deadlineAt) return this.failStep(plan, audit, 'EVENT_EXPIRED');
      fail(output && Object.hasOwn(output, 'checkpoint'), 'SOURCE_DATA_INVALID', 'Strategy step omitted its checkpoint');
      const intents = output.intents ?? [];
      fail(Array.isArray(intents), 'SOURCE_DATA_INVALID', 'Strategy step must return a list of intents');
      plan.checkpoint = output.checkpoint;
      plan.pendingModelRequests = addRequests(plan.pendingModelRequests, output.requests);
      plan.counts.processed++;
      plan.lastEvent = { id: event.id, kind: event.kind, at: event.at };
      plan.updatedAt = this.now();
      plan.lastError = null;
      this.store.done(id, event.id, 'processed', null, plan.updatedAt);
      plan.processingEvent = null; plan.eventFailure = null;
      for (const next of output.events ?? []) this.queue(plan, next);
      if (intents.length > 1 || (intents.length && intents[0]?.kind !== 'order_intent')) {
        plan.status = 'rejected'; plan.nextWakeAt = null;
        plan.lastError = { code: 'UNSUPPORTED_INTENT', message: 'A single-order plan requires exactly one order intent per decision' };
        this.sealPending(plan, 'skipped', 'PLAN_REJECTED', event.id);
        return this.store.write(plan);
      }
      if (!intents.length) return this.store.write(plan);
      const until = output.expiresAt ?? plan.spec.expiresAt;
      fail(epoch(until), 'SOURCE_DATA_INVALID', 'Invalid strategy decision expiry');
      const origin = event.kind === 'timer' && epoch(event.payload.scheduledAt) ? Math.min(event.at, event.payload.scheduledAt) : event.at;
      const expiresAt = Math.min(plan.spec.expiresAt, until, audit.deadlineAt, origin + (plan.spec.maxDecisionAgeMs ?? 60000));
      if (this.now() >= expiresAt) {
        plan.counts.skipped++;
        return this.store.write(plan);
      }
      const opId = driver.operationId?.(plan) ?? 'online-' + digest([plan.ownerSessionId, id]).slice(7);
      fail(nonempty(opId) && opId.length <= 100, 'INVALID_ARGUMENT', 'A stable native operation id is required');
      plan.operation = { id: opId, event, intent: intents[0], evidence: output.evidence ?? null, expiresAt, reservedAt: this.now(), receipt: null };
      plan.status = 'dispatching'; plan.nextWakeAt = this.now(); plan.counts.dispatches++;
      this.sealPending(plan, 'skipped', 'SINGLE_OPERATION_RESERVED', event.id);
      return this.store.write(plan);
    });
  }

  async receipt(plan, token, send, driver, signal, recovering = false) {
    let result;
    try {
      signal.throwIfAborted();
      result = await send.call(driver, plan, plan.operation, signal);
    } catch (error) {
      result = { status: !recovering && error?.details?.submission_attempted === false ? 'rejected' : 'outcome_unknown', error: diagnostic(error) };
    }
    this.change(plan.id, token, current => {
      current.operation.receipt = result ?? { status: 'outcome_unknown' };
      current.updatedAt = this.now();
      current.lastError = result?.error ?? null;
      if (result?.status === 'rejected') current.status = 'rejected';
      else if (confirmed.has(result?.status)) current.status = 'completed';
      else this.unknown(current);
      if (current.status !== 'unknown') { current.nextWakeAt = null; current.pendingModelRequests = []; }
      return this.store.write(current);
    });
  }
}

