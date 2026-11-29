import { check } from '@sesame/plugin-sdk/protocol';

export const defaultRequestsPerMinute = 10;
const minute = 60_000;
const after = (at, delay) => Math.min(Number.MAX_SAFE_INTEGER, at + delay);
const spacing = record => Math.ceil(minute / record.effectiveRequestsPerMinute);

function providerId(value) {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= 20000, 'Invalid model provider');
  return value;
}

function current(record, now) {
  // Keep future entries if the wall clock moved backwards. They still consumed a request.
  return { paced: false, effectiveRequestsPerMinute: record.requestsPerMinute, nextDispatchAt: 0,
    lastPressureAt: null, lastPressureReason: null, recoveryAt: 0, ...record,
    starts: record.starts.filter(start => start > now - minute) };
}

function snapshot(record, now) {
  const { id: provider, requestsPerMinute, effectiveRequestsPerMinute, paced, starts, cooldownUntil } = record;
  const used = starts.length;
  // A lowered limit may require several old starts to leave the window.
  const capacityAt = used < requestsPerMinute ? now : after(starts[used - requestsPerMinute], minute);
  const nextDispatchAt = paced ? record.nextDispatchAt : 0, nextAt = Math.max(now, cooldownUntil, capacityAt, nextDispatchAt);
  let reason = null;
  if (cooldownUntil > now) reason = 'cooldown';
  else if (used >= requestsPerMinute) reason = 'rpm';
  else if (nextDispatchAt > now) reason = 'pacing';
  return { provider, requestsPerMinute, effectiveRequestsPerMinute, paced, used, remaining: Math.max(0, requestsPerMinute - used),
    minIntervalMs: paced ? spacing(record) : 0, lastPressureAt: record.lastPressureAt, lastPressureReason: record.lastPressureReason,
    recoveryAt: paced && effectiveRequestsPerMinute < requestsPerMinute ? record.recoveryAt : null,
    cooldownUntil: cooldownUntil > now ? cooldownUntil : null, allowed: reason === null, nextAt, reason };
}

function atCeiling(record, now) {
  return record.starts.length >= record.requestsPerMinute && (!record.paced ||
    (record.effectiveRequestsPerMinute === record.requestsPerMinute && now >= record.recoveryAt));
}

function pressure(record, now, reason) {
  if (reason === 'rpm' || now >= record.cooldownUntil) {
    const factor = reason === 'rpm' ? 0.8 : 0.5;
    record.effectiveRequestsPerMinute = Math.max(1, Math.floor(record.effectiveRequestsPerMinute * factor));
  }
  record.paced = true;
  record.lastPressureAt = now;
  record.lastPressureReason = reason;
  const lastStart = record.starts.at(-1);
  if (lastStart !== undefined) record.nextDispatchAt = Math.max(record.nextDispatchAt, after(lastStart, spacing(record)));
}

export class DecisionRateLimits {
  constructor(records) { this.records = records; }

  read(provider, now) {
    const id = providerId(provider);
    const record = this.records.get('decision_rate', id, true) ?? { id, requestsPerMinute: defaultRequestsPerMinute, starts: [], cooldownUntil: 0 };
    return current(record, now);
  }

  inspect(provider, now = Date.now()) { return snapshot(this.read(provider, now), now); }

  list(now = Date.now()) {
    return this.records.list('decision_rate').map(record => snapshot(current(record, now), now))
      .sort((a, b) => a.provider.localeCompare(b.provider));
  }

  configure(provider, rpm, now = Date.now()) {
    check(Number.isSafeInteger(rpm) && rpm >= 1 && rpm <= 6000, 'requests_per_minute must be an integer from 1 to 6000');
    return this.records.transaction(() => {
      const record = this.read(provider, now);
      record.requestsPerMinute = rpm;
      record.effectiveRequestsPerMinute = record.paced ? Math.min(rpm, record.effectiveRequestsPerMinute) : rpm;
      if (atCeiling(record, now)) {
        pressure(record, now, 'rpm');
        record.recoveryAt = after(now, minute);
      } else if (record.paced && record.starts.length) {
        record.nextDispatchAt = Math.max(record.nextDispatchAt, after(record.starts.at(-1), spacing(record)));
      }
      this.records.put('decision_rate', record);
      return snapshot(record, now);
    });
  }

  admit(provider, now = Date.now()) {
    return this.records.transaction(() => {
      const record = this.read(provider, now);
      const admission = snapshot(record, now);
      if (!admission.allowed) return admission;
      const last = record.starts.at(-1);
      record.starts.push(now);
      if (last > now) record.starts.sort((a, b) => a - b);
      if (atCeiling(record, now)) {
        pressure(record, now, 'rpm');
        record.recoveryAt = after(now, minute);
      }
      if (record.paced) record.nextDispatchAt = after(record.starts.at(-1), spacing(record));
      this.records.put('decision_rate', record);
      return { ...snapshot(record, now), allowed: true, reason: null, nextAt: now };
    });
  }

  throttle(provider, now = Date.now(), retryAfterMs) {
    const delay = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? Math.max(1000, Math.ceil(retryAfterMs)) : minute;
    return this.records.transaction(() => {
      const record = this.read(provider, now);
      pressure(record, now, 'cooldown');
      record.cooldownUntil = Math.max(record.cooldownUntil, after(now, delay));
      record.recoveryAt = after(record.cooldownUntil, minute);
      this.records.put('decision_rate', record);
      return snapshot(record, now);
    });
  }

  succeeded(provider, now = Date.now()) {
    const canRecover = record => record.paced && record.effectiveRequestsPerMinute < record.requestsPerMinute && now >= record.recoveryAt;
    if (!canRecover(this.read(provider, now))) return;
    this.records.transaction(() => {
      const record = this.read(provider, now);
      if (!canRecover(record)) return;
      record.effectiveRequestsPerMinute++;
      record.recoveryAt = after(now, minute);
      this.records.put('decision_rate', record);
    });
  }
}
