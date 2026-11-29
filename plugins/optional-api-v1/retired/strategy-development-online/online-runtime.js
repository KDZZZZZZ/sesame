import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { check, digest } from '@sesame/plugin-sdk/protocol';
import { OnlineScheduler, onlinePlanId } from './online-scheduler.js';
import { onlineDriver } from './online-driver.js';
import { configureOnline, sideInput } from './online-inputs.js';

const pluginId = 'sesame/strategy-development', workflowId = pluginId + '#online_strategy_run';
const services = new Map();
function modelStatus(plan) {
  const now = Date.now(), checkpoint = plan.checkpoint ?? {}, observed = plan.cursor?.modelJobs ?? {};
  const recent = new Map(Object.entries(observed)), blockedNodes = [];
  for (const request of plan.pendingModelRequests) {
    if (!recent.has(request.requestKey)) recent.set(request.requestKey, { node: request.node, status: 'pending', deadline: request.deadline });
  }
  for (const [node, gate] of Object.entries(checkpoint.modelGates ?? {})) {
    const last = recent.get(gate.requestKey);
    if (!last) recent.set(gate.requestKey, { ...gate, node });
    if (gate.status !== 'completed' || !(gate.expiresAt > now)) {
      let reason = gate.status === 'completed' ? 'expired' : gate.status;
      if (reason === 'pending' && last?.status) reason = last.status === 'completed' ? 'awaiting_result' : last.status;
      blockedNodes.push({ node, reason });
    }
  }
  const integer = value => Number.isSafeInteger(value) ? value : null;
  const rows = [...recent].sort((a, b) => (b[1].checkedAt ?? 0) - (a[1].checkedAt ?? 0)).slice(0, 16);
  return { used: checkpoint.usedModelRequests ?? 0, pending: plan.pendingModelRequests.length, limit: plan.spec.modelBudget,
    blockedIntents: checkpoint.modelBlockedIntents ?? 0, blockedNodes: blockedNodes.slice(0, 16),
    recent: rows.map(([requestKey, job]) => ({ requestKey, node: job.node ?? null, jobId: job.jobId ?? null, status: job.status,
      code: job.code ?? null, queueReason: job.queueReason ?? null, deadlineAt: integer(job.deadline), nextCheckAt: integer(job.nextCheckAt),
      nextAttemptAt: integer(job.nextAttemptAt), checkedAt: integer(job.checkedAt), availableAt: integer(job.availableAt), expiresAt: integer(job.expiresAt) })) };
}
function view(plan) {
  const op = plan.operation;
  const errors = Object.fromEntries(Object.entries(plan.cursor?.errors ?? {}).map(([name, error]) =>
    [name, name.startsWith('model:') ? { code: String(error?.code ?? 'MODEL_UNAVAILABLE').slice(0, 64) } : error]));
  return { id: plan.id, status: plan.status, mode: plan.spec.mode, strategyRef: plan.spec.strategyRef, resultRef: plan.spec.resultRef,
    programDigest: plan.spec.programDigest, instrument: plan.spec.instrument, startAt: plan.spec.startAt, expiresAt: plan.spec.expiresAt,
    nextWakeAt: plan.nextWakeAt, counts: plan.counts, lastEvent: plan.lastEvent, lastError: plan.lastError ?? plan.lastPollError ?? null,
    sourceErrors: errors, modelRequests: modelStatus(plan), eventFailure: plan.eventFailure ?? null,
    operation: op ? { id: op.id, event: { id: op.event.id, kind: op.event.kind, at: op.event.at },
      intent: op.intent, evidence: op.evidence ?? null, receipt: op.receipt } : null };
}

class OnlineRuntime {
  constructor(host) {
    this.host = host;
    this.scheduler = new OnlineScheduler(host);
    this.scope = new AsyncResource('sesame.strategy-development.online');
    this.running = new Map();
    this.creating = new Map();
    this.shutdown = new AbortController();
  }
  start() { this.scheduler.start(plan => this.wake(plan)); }
  wake(plan) {
    if (this.shutdown.signal.aborted || this.running.has(plan.id)) return;
    const work = this.scope.runInAsyncScope(async () => {
      const signal = this.shutdown.signal;
      const admitted = await this.host.capabilities.invoke(workflowId, { plan_id: plan.id }, {
        operationId: 'observe-' + randomUUID(), signal, task: { sessionId: plan.ownerSessionId,
          title: '策略条件监测 · ' + plan.spec.instrument.instrumentId, output: { type: 'none' } } });
      check(admitted.type === 'run', 'The observation window requires a host workflow', 'SOURCE_DATA_INVALID');
      let settled;
      do { settled = await this.host.runs.wait(admitted.run, { until: 'settled', timeoutMs: 30000, signal }); }
      while (settled.reason === 'timeout' && !signal.aborted);
      if (settled.run.status !== 'completed' && !signal.aborted) throw Object.assign(
        new Error(settled.run.error?.message ?? 'Strategy workflow ended before settlement'), { code: settled.run.error?.code ?? 'WORKFLOW_INTERRUPTED' });
    });
    this.running.set(plan.id, work);
    return work.finally(() => this.running.delete(plan.id));
  }
  async run(host, id, signal, execution) {
    const { caller, workflow, agent } = execution?.provenance ?? {};
    const plan = this.scheduler.read(id), ctx = host.context;
    check(ctx.kind === 'subagent' && !agent && caller?.pluginId === pluginId && workflow?.runId === ctx.runId
      && workflow?.sessionId === ctx.sessionId && workflow?.ownerSessionId === ctx.ownerSessionId && plan.ownerSessionId === ctx.ownerSessionId,
      'Only the admitted workflow for this conversation can advance its strategy', 'FORBIDDEN');
    const stop = AbortSignal.any([signal, this.shutdown.signal]), driver = onlineDriver(host);
    try {
      for (;;) {
        stop.throwIfAborted();
        const state = await this.scheduler.tick(id, driver, stop);
        if (!state || !['waiting', 'active', 'blocked', 'dispatching'].includes(state.status)) return { id, status: state?.status ?? 'closed' };
        await delay(Math.min(1000, Math.max(25, (state.nextWakeAt ?? Date.now() + 1000) - Date.now())), undefined, { signal: stop });
      }
    } finally { await driver.close(); }
  }
  async arm(host, input, signal) {
    const id = onlinePlanId(host.context.sessionId, input.operation_id), requestDigest = digest(input);
    let prior;
    try { prior = this.scheduler.get(host, id); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    if (prior) {
      check(prior.spec.requestDigest === requestDigest, 'Operation ID already identifies a different strategy window', 'IDEMPOTENCY_CONFLICT');
      return view(prior);
    }
    const current = this.creating.get(id);
    if (current) {
      check(current.digest === requestDigest, 'Conflicting concurrent create', 'IDEMPOTENCY_CONFLICT');
      return view(await current.promise);
    }
    const work = configureOnline(host, input, signal).then(spec => {
      signal?.throwIfAborted();
      return this.scheduler.create(host, { ...spec, operationId: input.operation_id, requestDigest });
    });
    this.creating.set(id, { digest: requestDigest, promise: work });
    try { return view(await work); } finally { this.creating.delete(id); }
  }
  async command(host, input, signal) {
    check(host.context.kind === 'main', 'Manage the strategy in its owning main conversation', 'FORBIDDEN');
    const s = this.scheduler;
    if (input.action === 'create') return this.arm(host, input, signal);
    if (input.action === 'list') return { items: s.list(host).map(view) };
    const plan = s.get(host, input.plan_id, { recentFailures: input.action === 'get' });
    if (input.action === 'get') return { ...view(plan), recentEventFailures: plan.recentEventFailures };
    if (input.action === 'event_status') return s.eventStatus(host, plan.id, input.event_id);
    if (input.action === 'retry_event') return view(s.retryEvent(host, plan.id, input.event_id, input.operation_id));
    if (input.action === 'pause' || input.action === 'resume') return view(s[input.action](host, plan.id));
    check(input.action === 'publish' && Object.hasOwn(plan.spec.sides, input.alias), 'Choose a side input declared in this program', 'INVALID_ARGUMENT');
    const base = plan.spec.sides[input.alias], side = { ...await sideInput(host, input.data_ref, plan.spec.mode, base.source, base.ref), kind: base.kind };
    const eventId = 'publish:' + digest([plan.id, input.operation_id]);
    const accepted = s.enqueueObserved(host, plan.id, { id: eventId, kind: side.kind === 'semantic_events' ? 'semantic_event' : 'data_update',
      payload: { source: input.alias, observation: { alias: input.alias, side } } });
    return { ...view(accepted), publishedEvent: s.eventStatus(host, plan.id, eventId) };
  }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.running.values());
    await this.scheduler.close();
    this.scope.emitDestroy();
  }
}
const instance = host => {
  const service = services.get(host.context.storageRoot);
  check(service, 'Strategy-development scheduler is not active', 'PREREQUISITE_REQUIRED');
  return service;
};
export const onlineCapabilities = host => [
  { name: 'online_strategy_activate', execute: async () => {
    if (!services.has(host.context.storageRoot)) {
      const rt = new OnlineRuntime(host); services.set(host.context.storageRoot, rt); rt.start();
    }
    return { ready: true };
  } },
  { name: 'online_strategy_dispose', execute: async () => {
    const service = services.get(host.context.storageRoot);
    if (service) { await service.close(); services.delete(host.context.storageRoot); }
    return {};
  } },
  { name: 'online_strategy_run', execute: ({ plan_id }, signal, execution) => instance(host).run(host, plan_id, signal, execution) },
  { name: 'strategy_development_live', execute: (input, signal) => instance(host).command(host, input, signal) },
];
