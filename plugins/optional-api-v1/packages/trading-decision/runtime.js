import { records } from './records.js';
import { canonical, digest } from '@sesame/plugin-sdk/protocol';
import { AsyncResource, AsyncLocalStorage } from 'node:async_hooks';
import { datasetSnapshot } from './data.js';
import { check } from './shared.js';
import { bindExecution, executionCall, verifyComposition, declaredCalls, requirePlugins } from './composition.js';
import { createTradingMemory } from './memory.js';
import { accountKey, cleanError, clone, makePlan, selectModel, TERMINAL, validateDecision } from './plans.js';
import { SYSTEM, rolePrompt, TRADING_MEMORY, FIXED_RESEARCH, usesTradingMemory, stages, collaboration, taskTools, taskPlugins } from './team.js';
import { writeDailyReport } from './reports.js';
import * as scheduler from './scheduler.js';
import { tradingPlan } from './workflow.js';
import { SETTLED_RUN_STATUSES, assertRunNotInterrupted } from './workflow-mechanics.js';
import { validateResearchRefs, validateSnapshot, historyCoverage, requireExecutionEvidence } from './evidence.js';
const TASK_TERMINAL = SETTLED_RUN_STATUSES;
const interruption = (error, signal) => ['RUN_INTERRUPTED', 'DEPENDENCY_UNAVAILABLE'].includes(error?.code) ? error
  : ['RUN_INTERRUPTED', 'DEPENDENCY_UNAVAILABLE'].includes(signal?.reason?.code) ? signal.reason : null;
const dependencyCodes = new Set(['DEPENDENCY_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'MODEL_CHANGED', 'PLUGIN_CHANGED', 'PREREQUISITE_REQUIRED', 'TOOL_NOT_DELEGATABLE', 'MT5_PYTHON_UNAVAILABLE', 'SOURCE_UNAVAILABLE', 'PROVIDER_UNAVAILABLE']);
const requirement = id => ({ id: 'trading-dependencies', capability: 'sesame/trading-decision#trading_decision_workflow_dependencies', input: { runId: id }, reason: 'Check frozen declarations and local state; live native evidence is validated by the resumed workflow, not this read-only probe.' });
const dependencyError = (id, error) => Object.assign(new Error(error.message), { code: 'DEPENDENCY_UNAVAILABLE', details: { requirements: [requirement(id)], cause: cleanError(error), ...error.details } });
const schedulingKey = accountKey;

// Older executors overwrote a completed decision-only run when publishing its
// report failed. The report snapshot was persisted before publication started.
function completedReadOnlySnapshot(run) {
  const frozen = run.reportSnapshot;
  return run.status === 'interrupted' && run.reportError && !run.report && run.error &&
    canonical(run.error) === canonical(run.reportError) &&
    frozen?.status === 'completed' && frozen.id === run.id && frozen.planId === run.planId &&
    Number.isSafeInteger(frozen.completedAt) && frozen.completedAt >= run.createdAt &&
    run.plan.workflow?.execute === false && frozen.plan?.workflow?.execute === false &&
    run.executionDisposition === 'decision_only' && frozen.executionDisposition === 'decision_only' &&
    run.executionStartedAt == null && frozen.executionStartedAt == null && !run.execution && !frozen.execution &&
    run.decision && frozen.decision && canonical(run.decision) === canonical(frozen.decision) &&
    run.tasks?.some(task => task.role === 'manager') && run.tasks.every(task => task.status === 'completed' && task.role !== 'executor');
}

export class TradingRuntime {
  constructor(host, { now = Date.now, timer = true, mockModelResponses = false } = {}) {
    this.host = host; this.invocation = new AsyncLocalStorage(); this.now = now; this.timerEnabled = timer; this.running = new Map(); this.contextReads = new Map(); this.applying = new Map(); this.subscriptions = new Map(); this.closed = false;
    this.memories = new Map();
    this.mockModelResponses = mockModelResponses === true;
    this.archiving = new Map(); this.cancelling = new Set(); this.executions = new Map(); this.workHosts = new Map();
    this.executionScope = new AsyncResource('sesame.trading-decision.scheduler', { requireManualDestroy: true });
  }
  currentAgent() { const call = this.invocation.getStore(); call?.signal?.throwIfAborted(); return call?.provenance?.agent; }
  notify(topic, payload) { try { Promise.resolve(this.host.events.emit({ topic: `workspace.trading-decision.${topic}`, payload })).catch(() => {}); } catch { /* Diagnostics do not change execution receipts. */ } }
  taskView(run) { return { id: run.id, status: run.status, conversationId: run.executionSessionId ?? run.output?.sessionId ?? run.progress?.sessionId ?? null,
    createdAt: run.createdAt, completedAt: run.completedAt, model: run.output?.model, result: run.output ?? null, error: run.error,
    ...(Array.isArray(run.output?.toolCalls) ? { toolCalls: run.output.toolCalls } : {}) }; }
  async waitTask(id, signal, observe = () => {}, host = this.host) {
    let run = (await host.runs.read({ id })).run;
    for (;;) {
      const view = this.taskView(run); observe(view);
      assertRunNotInterrupted(run);
      if (TASK_TERMINAL.has(run.status)) return view;
      run = (await host.runs.wait({ id }, { until: 'changed', afterVersion: run.revision, timeoutMs: 60000, signal })).run;
    }
  }
  memoryFor(plan) { if (!this.memories.has(plan.ownerConversationId)) this.memories.set(plan.ownerConversationId, createTradingMemory(this.host, { now: this.now, ownerConversationId: plan.ownerConversationId })); return this.memories.get(plan.ownerConversationId); }
  plans() { return records(this.host).list('plans'); }
  plan(id) { const plan = records(this.host).get('plans', id, true); check(plan, 'NOT_FOUND', 'Trading plan not found'); return plan; }
  run(id) { const run = records(this.host).get('runs', id, true); check(run, 'NOT_FOUND', 'Trading run not found'); return run; }
  save(run, events = []) {
    run = JSON.parse(JSON.stringify(run));
    const previous = records(this.host).get('runs', run.id, true);
    if (canonical(previous ?? null) === canonical(run) && !events.length) return previous;
    const saved = records(this.host).put('runs', { ...run, events: [...(run.events ?? []), ...events].slice(-2000) });
    if (previous?.status !== saved.status) this.executions.get(run.id)?.progress({ phase: saved.status, summary: saved.status });
    return saved;
  }
  update(id, changes) { return this.save({ ...this.run(id), ...changes }); }
  async checkpoint(id) {
    const execution = this.executions.get(id), run = this.run(id);
    if (execution) await execution.checkpoint({ runId: id, stageIndex: run.stageIndex ?? 0 });
  }
  async dependencies(host, id, signal) {
    const run = this.run(id), plan = run.plan;
    try {
      if (plan.workflowDigest) check(plan.workflowDigest === digest(plan.workflow), 'FROZEN_WORKFLOW_CHANGED', 'Restore the frozen trading workflow or start a new run.');
      if (run.status === 'completed') return { available: true, details: { runId: id, readinessScope: 'report-only', liveObservation: 'not-probed' } };
      check(this.plan(run.planId).enabled, 'PLAN_PAUSED', 'The frozen trading plan is paused; resume the plan before its workflow.');
      check(!run.executionStartedAt || run.execution, 'EXECUTION_OUTCOME_UNKNOWN', 'An execution was already sent without a saved receipt. Reconcile that original run; no action will be resent.');
      const manager = run.tasks.find(task => task.role === 'manager' && task.status === 'completed');
      if (manager) check(run.decision, 'NO_DECISION', 'The completed manager did not save its target. The main Agent can read trading_decision_context, verify the retained analysis and existing trading authorization, and use trading_decision_decide before resuming this workflow.');
      if (run.tasks.some(task => task.role === 'executor' && task.status === 'completed')) check(run.execution, 'NOT_EXECUTED', 'The completed executor did not save an execution receipt. Reconcile the original operation IDs before resuming; the workflow cannot infer a trade from its text or repeat the completed Agent.');
      if (!run.execution) {
        await verifyComposition(host, plan.execution);
        const pending = stages(plan).slice(run.stageIndex ?? 0).flat();
        const canExecute = tradingPlan(plan.workflow).execute && !Object.values(run.reviewChecks ?? {}).some(value => value.verdict === 'block');
        const roles = [...new Set([...pending, ...(canExecute && run.decision ? ['executor'] : [])])];
        for (const role of roles) selectModel(host, plan.agentModels[role] ?? plan.model);
        if (roles.includes('manager')) {
          await requirePlugins(host, [TRADING_MEMORY.pluginId, FIXED_RESEARCH.pluginId]);
          await validateResearchRefs(host, plan.researchRefs ?? [], signal);
        }
        await declaredCalls(host, [...new Set(roles.flatMap(role => taskTools(plan, role)))], ['sesame/trading-decision', ...new Set(roles.flatMap(role => taskPlugins(plan, role)))]);
        // Readiness is a pure declaration/local-state probe. Even a financially
        // read-only native snapshot may perform network/process operations;
        // those belong to the actual workflow execution, never its requires.
      }
      return { available: true, details: { runId: id, stageIndex: run.stageIndex ?? 0, executionRetained: Boolean(run.execution), readinessScope: 'frozen-declarations-and-local-state', liveObservation: 'not-probed' } };
    } catch (error) {
      signal?.throwIfAborted();
      return { available: false, reason: error.message, details: { runId: id, readinessScope: 'frozen-declarations-and-local-state', liveObservation: 'not-probed', cause: cleanError(error), ...(error.details ? { causeDetails: clone(error.details) } : {}) } };
    }
  }
  async executionSnapshot(host, run, signal, { controller = false } = {}) {
    const execution = run.plan.execution;
    const args = { action: 'snapshot', history_days: 30 };
    if (controller) {
      const id = execution.pluginId + '#' + execution.contextTool;
      const { items } = await host.capabilities.list({ ids: [id], limit: 1 });
      if (items.find(tool => tool.id === id)?.inputSchema?.properties?.frozen_context) {
        check(run.plan.ownerConversationId === host.context.ownerSessionId && execution.context?.account
          && canonical(execution.context.account) === canonical(run.plan.account)
          && canonical(execution.account) === canonical(run.plan.account),
        'ACCOUNT_MISMATCH', 'Workflow snapshot account differs from the saved plan');
        args.frozen_context = execution.context;
      }
    }
    const snapshot = await executionCall(host, execution, 'context', args, signal);
    return validateSnapshot(snapshot, run.plan.account);
  }
  activity(id, type, data) { return this.save(this.run(id), [{ type, at: this.now(), ...data }]); }
  executor(host, run, execution) {
    const proof = execution?.provenance?.workflow;
    check(host.context.kind === 'subagent' && proof?.runId === host.context.runId && proof.sessionId === host.context.sessionId && proof.ownerSessionId === run.plan.ownerConversationId && execution.provenance.caller.pluginId === 'sesame/trading-decision',
      'FORBIDDEN', 'Requires the trusted workflow execution for this plan owner');
  }
  observeTaskView(runId, taskId, observed) {
    if (!observed || observed.id !== taskId) return;
    const run = this.run(runId), before = run.tasks.find(task => task.id === taskId);
    if (!before || TASK_TERMINAL.has(before.status) && !TASK_TERMINAL.has(observed.status)) return;
    const task = { ...before, status: observed.status, conversationId: observed.conversationId ?? before.conversationId ?? null };
    if (observed.model) task.model = clone(observed.model);
    if (observed.status === 'running' && task.startedAt === undefined) {
      // The public host port has no start timestamp; this is when running was first observed.
      task.startedAt = this.now(); task.startedAtSource = 'observed';
    }
    if (TASK_TERMINAL.has(observed.status) && task.completedAt === undefined) task.completedAt = observed.completedAt ?? this.now();
    if (Array.isArray(observed.toolCalls)) task.toolCalls = observed.toolCalls.slice(0, 256).map(call => ({ id: call.id, name: call.name, status: call.status,
      ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }), ...(call.completedAt === undefined ? {} : { completedAt: call.completedAt }) }));
    this.update(runId, { tasks: run.tasks.map(value => value.id === taskId ? task : value) });
  }
  main(host) { check(host.context.kind === 'main', 'FORBIDDEN', 'Configure trading plans in the main conversation'); }
  ownedPlan(host, id) { this.main(host); const plan = this.plan(id); check(plan.ownerConversationId === host.context.sessionId, 'FORBIDDEN', 'Trading plan belongs to another conversation'); return plan; }
  authorize(host, runId, roles) {
    const run = this.run(runId);
    if (host.context.kind === 'main') { check(host.context.sessionId === run.plan.ownerConversationId, 'FORBIDDEN', 'Trading plan belongs to another conversation'); return run; }
    const current = this.currentAgent();
    check(current?.pluginId === 'sesame/trading-decision' && current.sessionId === host.context.sessionId && current.input?.runId === run.id &&
      current.input.tradingPlan?.id === run.planId && canonical(current.input.tradingPlan.account) === canonical(run.plan.account) &&
      run.tasks.some(task => task.id === current.runId && task.role === current.input.role) && (!roles || roles.includes(current.input.role)), 'FORBIDDEN', 'Tool requires its current registered trading-plan task');
    return run;
  }
  async recoverTask(runId, task) {
    try {
      let run = (await this.host.runs.read({ id: task.id })).run;
      if (!TASK_TERMINAL.has(run.status)) { await this.host.runs.cancel({ id: task.id }, { reason: 'Trading runtime restarted; do not replay execution' }); run = (await this.host.runs.wait({ id: task.id }, { until: 'settled', timeoutMs: 60000 })).run; }
      const receipt = this.taskView(run); this.observeTaskView(runId, task.id, receipt);
      const current = this.run(runId);
      if (TASK_TERMINAL.has(receipt.status) && typeof receipt.result?.text === 'string' && !current.reports.some(report => report.taskId === task.id)) this.update(runId, { reports: [...current.reports, { taskId: task.id, role: task.role, round: task.round, model: receipt.model ?? task.model, status: receipt.status, createdAt: receipt.completedAt ?? this.now(), text: receipt.result.text.slice(0, 16000) }] });
    } catch (error) {
      const current = this.run(runId), at = this.now();
      this.update(runId, { tasks: current.tasks.map(value => value.id === task.id ? { ...value, observationError: cleanError(error),
        ...(['not_found', 'NOT_FOUND'].includes(error.code) ? { status: 'interrupted', completedAt: at, recovery: { kind: 'host_run_missing', at } } : {}) } : value) });
    }
  }
  async start() {
    check(this.host.capabilities && this.host.runs, 'PREREQUISITE_REQUIRED', 'Trading decisions require declared Agent capabilities and Runs');
    for (const run of records(this.host).list('runs')) {
      if (completedReadOnlySnapshot(run)) {
        records(this.host).transaction(() => {
          const current = this.run(run.id);
          if (completedReadOnlySnapshot(current)) this.update(run.id, { status: 'completed', completedAt: current.reportSnapshot.completedAt, reportPending: true, error: null });
        });
        continue;
      }
      // A paused host workflow already owns its checkpoint and the reason for resumption.
      if (run.workflow && run.status === 'interrupted') continue;
      if (run.workflow && !TERMINAL.has(run.status)) {
        // The host owns recovery of accepted Runs. Keep their identities and
        // receipts; never cancel/recreate them during plugin activation.
        this.update(run.id, { status: 'interrupted', reportPending: Boolean(run.reportPending), error: { code: 'RUN_INTERRUPTED', message: 'Saved workflow retained; resume its host Run after checking dependencies.' } });
        continue;
      }
      const unfinished = (run.tasks ?? []).filter(task => !TASK_TERMINAL.has(task.status));
      if (TERMINAL.has(run.status) && !unfinished.length) continue;
      // Recover observed child executions without replaying uncertain external effects.
      for (const task of unfinished) await this.recoverTask(run.id, task);
      const current = this.run(run.id), recovered = this.update(run.id, { reportPending: !current.report,
        ...(!TERMINAL.has(run.status) ? { status: 'interrupted', completedAt: this.now(), error: { code: 'RESTART_INTERRUPTED', message: 'App restarted; inspect durable receipts before a new decision. This run is not replayed.' } } : {}) });
      if ((recovered.tasks ?? []).every(task => TASK_TERMINAL.has(task.status))) {
        this.activity(run.id, 'run.finished', { status: recovered.status, message: '宿主重启，已核验或中断遗留任务；未重放执行。' });
      }
    }
    for (const plan of this.plans()) {
      if (plan.enabled && plan.accountEvents) await this.subscribe(plan);
    }
    if (this.timerEnabled) { this.timer = setInterval(() => { this.tick().catch(error => this.notify('scheduler.failed', cleanError(error))); }, 1000); this.timer.unref?.(); }
    return this;
  }
  async configure(host, input, signal) {
    this.main(host);
    check(input && typeof input === 'object', 'INVALID_ARGUMENT', 'A workflow plan is required');
    const previous = input.id ? records(this.host).get('plans', input.id, true) : null;
    if (previous) this.ownedPlan(host, previous.id);
    check(!previous || !records(this.host).list('runs').some(run => run.planId === previous.id && !TERMINAL.has(run.status)), 'PLAN_BUSY', 'Stop the active run before changing its frozen plan');
    const execution = await bindExecution(host, input.execution, signal);
    const plan = await makePlan(host, input, execution, previous, this.now());
    plan.researchArtifacts = await validateResearchRefs(host, plan.researchRefs, signal);
    for (const role of ['manager', 'executor']) {
      check(taskTools(plan, role).length <= 64, 'TOOL_BUDGET_EXCEEDED', 'The execution binding exceeds the 64-tool task contract');
      check(taskPlugins(plan, role).length <= 32, 'PLUGIN_BUDGET_EXCEEDED', 'The execution binding exceeds the 32-plugin task contract');
    }
    records(this.host).put('plans', plan);
    await this.unsubscribe(plan.id);
    if (plan.enabled && plan.accountEvents) await this.subscribe(plan);
    return this.plan(plan.id);
  }
  async setEnabled(host, id, enabled) {
    const plan = this.ownedPlan(host, id);
    check(!enabled || plan.execution, 'EXECUTION_REQUIRED', 'Select an execution capability before enabling this plan');
    if (enabled) await verifyComposition(host, plan.execution);
    records(this.host).put('plans', { ...plan, enabled, updatedAt: this.now(), nextDueAt: enabled && plan.intervalMinutes ? this.now() + plan.intervalMinutes * 60000 : plan.nextDueAt });
    if (!enabled) {
      await this.unsubscribe(id);
      for (const run of records(this.host).list('runs').filter(value => value.planId === id && !TERMINAL.has(value.status))) this.cancel(run.id, 'Trading plan paused');
    } else if (plan.accountEvents) await this.subscribe(this.plan(id));
    return this.plan(id);
  }
  trigger(planId, trigger, host) { return scheduler.trigger(this, planId, trigger, host); }
  event(key, eventId, data = {}, at, ownerConversationId, host) { return scheduler.event(this, key, eventId, data, at, ownerConversationId, host); }
  async tick() { return scheduler.tick(this); }
  pump() { return scheduler.pump(this, interruption); }
  async task(runId, role, round, signal) {
    signal?.throwIfAborted(); const run = this.run(runId), plan = run.plan, host = this.workHosts.get(runId);
    check(host, 'NO_ACTIVE_WORKFLOW', 'Agent dispatch requires its active workflow Run');
    const key = `${role}:${round}`, previous = run.tasks.find(task => task.role === role && task.round === round);
    const savedReport = previous && run.reports.find(report => report.taskId === previous.id && report.status === 'completed');
    if (previous?.status === 'completed' && savedReport) return { id: previous.id, status: 'completed', result: { text: savedReport.text }, conversationId: previous.conversationId };
    const model = plan.agentModels[role] ?? plan.model;
    const tools = taskTools(plan, role), plugins = taskPlugins(plan, role);
    check(tools.length <= 64, 'TOOL_BUDGET_EXCEEDED', 'The execution binding exceeds the 64-tool task contract');
    check(plugins.length <= 32, 'PLUGIN_BUDGET_EXCEEDED', 'The execution binding exceeds the 32-plugin task contract');
    let allowedCalls;
    try {
      await verifyComposition(host, plan.execution);
      if (usesTradingMemory(role)) {
        await requirePlugins(host, [TRADING_MEMORY.pluginId, FIXED_RESEARCH.pluginId]);
        await validateResearchRefs(host, plan.researchRefs ?? [], signal);
      }
      allowedCalls = await declaredCalls(host, tools, ['sesame/trading-decision', ...plugins]);
    } catch (error) { if (dependencyCodes.has(error.code)) throw dependencyError(runId, error); throw error; }
    const request = run.taskRequests?.[key] ?? {
      title: `${plan.title.slice(0, 50)} · ${role} ${round}`,
      instructions: `${SYSTEM}\n\n本角色：${rolePrompt(plan, role)}\n\n计划要求：${plan.instructions}`,
      objective: `以符合 ${role} 角色目标的实际证据或保存的执行回执形成可共享成果；必要依赖缺失则暂停并说明恢复条件，不能替换目标后宣告完成。`,
       input: { tradingPlan: { id: plan.id, account: plan.account, ownerConversationId: plan.ownerConversationId }, execution: plan.execution, runId, role, round, trigger: run.trigger, research_refs: plan.researchRefs ?? [],
         ...(plan.workflow ? { workflow: plan.workflow, review_checks: run.reviewChecks ?? {}, preceding_reviews: run.reports.filter(report => plan.workflow.reviews.some(member => member.id === report.role)) } : {}) },
      plugins, allowedCalls, model,
    };
    if (!run.taskRequests?.[key]) this.update(runId, { taskRequests: { ...this.run(runId).taskRequests, [key]: request } });
    let accepted;
    try { accepted = previous ? { type: 'run', run: { id: previous.id } } : await host.capabilities.invoke('host.agent.run', request,
       { signal, operationId: `${run.id}:${role}:${round}`, task: { title: `${plan.title.slice(0, 50)} · ${role}`, ...(collaboration(plan) ? { agentId: role } : {}), role, stage: role, iteration: round, output: { type: 'none' } } }); }
    catch (error) { if (dependencyCodes.has(error.code)) throw dependencyError(runId, error); throw error; }
    check(accepted.type === 'run', 'TASK_RECEIPT_INVALID', 'Agent execution must return a Run');
    const task = accepted.run;
    if (!previous) this.update(runId, { tasks: [...this.run(runId).tasks, { id: task.id, role, round, model, status: 'queued', createdAt: this.now() }] });
    await this.checkpoint(runId);
    const result = await this.waitTask(task.id, signal, view => this.observeTaskView(runId, task.id, view), host);
    const current = this.run(runId);
    const errorText = result.error?.message ?? result.error ?? '';
    this.update(runId, { tasks: current.tasks.map(value => value.id === task.id ? { ...value, status: result.status, conversationId: result.conversationId } : value),
      reports: [...current.reports.filter(report => report.taskId !== task.id), { taskId: task.id, role, round, model: result.model ?? model, status: result.status, createdAt: this.now(), text: String(result.result?.text ?? errorText).slice(0, 16000), ...(result.error ? { error: cleanError(result.error) } : {}) }] });
    if (result.status !== 'completed' && dependencyCodes.has(result.error?.code)) throw dependencyError(runId, result.error);
    check(result.status === 'completed', result.error?.code ?? 'AGENT_FAILED', `${role} task ${result.status}: ${String(errorText).slice(0, 300)}`);
    await this.checkpoint(runId);
    return result;
  }
  async execute(host, id, signal, execution) {
    const before = this.run(id);
    this.executor(host, before, execution);
    check(!execution.checkpointState || execution.checkpointState.runId === id, 'CHECKPOINT_MISMATCH', 'Checkpoint belongs to another trading run');
    if (before.plan.workflowDigest) check(before.plan.workflowDigest === digest(before.plan.workflow), 'FROZEN_WORKFLOW_CHANGED', 'Restore the frozen trading workflow or start a new run.');
    check(before.status !== 'cancelled', 'CANCELLED', 'This trading run was cancelled.');
    this.workHosts.set(id, host); this.executions.set(id, execution);
    try {
      if (before.status !== 'completed') await this.completeDecision(host, id, signal, execution);
      signal.throwIfAborted();
      if (!this.run(id).report) {
        try { await this.archive(host, id, signal); }
        catch (error) {
          this.update(id, { reportPending: true, reportError: cleanError(error) });
          const control = interruption(error, signal);
          if (!control && !signal.aborted) await execution.interrupt({ reason: error.message, state: { runId: id, stageIndex: this.run(id).stageIndex ?? 0 } });
          throw control ?? error;
        }
      }
      const finished = this.run(id);
      this.notify('run.finished', { runId: id, planId: finished.planId, status: finished.status, reportPending: finished.reportPending });
      return { runId: id, status: finished.status, report: finished.report };
    } finally {
      this.executions.delete(id);
      this.workHosts.delete(id);
    }
  }
  async completeDecision(host, id, signal, execution) {
    const before = this.run(id), attempt = execution.attempt;
    this.update(id, { workflow: execution.run, status: 'deciding', startedAt: before.startedAt ?? this.now(), executionAttempt: attempt,
      ...(before.executionAttempt !== attempt ? { contextError: null } : {}), error: null });
    let stageTasks = [];
    try {
      const current = this.run(id), steps = stages(current.plan), workflow = tradingPlan(current.plan.workflow);
      const canExecute = workflow.execute && !workflow.reviews.some(member => current.reviewChecks?.[member.id]?.verdict === 'block');
      if (!current.execution && ((current.stageIndex ?? 0) < steps.length || canExecute)) {
        const observed = await this.executionSnapshot(host, current, signal, { controller: true });
        if (current.decision && canExecute) requireExecutionEvidence(observed, current.decision);
      }
      // A report-only retry retains the original decision/receipt and does not
      // re-enter the native adapter merely to reformat or inspect a report.
      for (let round = this.run(id).stageIndex ?? 0; round < steps.length && !this.run(id).execution; round++) {
        await this.checkpoint(id);
        stageTasks = steps[round].map(role => this.task(id, role, round, signal));
        await Promise.all(stageTasks);
        for (const role of steps[round]) if (role !== 'manager') check(this.run(id).reviewChecks?.[role], 'NO_REVIEW', `Reviewer ${role} did not save its structured check.`);
        this.update(id, { stageIndex: round + 1 }); await this.checkpoint(id);
      }
      signal.throwIfAborted();
      check(this.run(id).decision, 'NO_DECISION', 'Manager did not save a valid target portfolio');
      const finalWorkflow = tradingPlan(this.run(id).plan.workflow);
      const blocked = finalWorkflow.reviews.some(member => this.run(id).reviewChecks?.[member.id]?.verdict === 'block');
      if (finalWorkflow.execute && !blocked) {
        if (!this.run(id).execution) await this.task(id, 'executor', steps.length, signal);
        check(this.run(id).execution, 'NOT_EXECUTED', 'Executor did not return a durable execution result');
      } else this.update(id, { executionDisposition: blocked ? 'withheld_by_review' : 'decision_only' });
      this.recordMemory(this.update(id, { status: 'completed', completedAt: this.now(), reportPending: true }));
    } catch (error) {
      const control = interruption(error, signal);
      if (control || !signal.aborted) {
        this.update(id, { status: 'interrupted', reportPending: false, error: cleanError(control ?? error) });
        // A child pause is local to that Run. Checkpoint this workflow explicitly
        // before leaving its executor so the decision and accepted task IDs survive.
        const childPaused = !signal.aborted && control?.code === 'RUN_INTERRUPTED' && control.details?.childRunId;
        if (!control || control.code === 'DEPENDENCY_UNAVAILABLE' || childPaused) await execution.interrupt({ reason: (control ?? error).message, requirements: control?.details?.requirements, state: { runId: id, stageIndex: this.run(id).stageIndex ?? 0 } });
        throw control ?? error;
      }
      await Promise.allSettled(stageTasks);
      const run = this.update(id, { status: 'cancelled', completedAt: this.now(), error: cleanError(error) });
      if (run.decision) this.recordMemory(run);
      this.notify('run.finished', { runId: id, planId: run.planId, status: run.status, reportPending: run.reportPending });
      signal.throwIfAborted();
      throw error;
    }
  }
  recordMemory(run) {
    try { this.memoryFor(run.plan).record({ id: run.id, planId: run.planId, accountId: accountKey(run.plan),
      executionAccountId: run.plan.account.accountId, executionSources: run.plan.execution?.fillSources ?? [],
      symbols: [...new Set([...run.plan.symbols, ...(run.snapshot?.positions ?? []).map(row => row.symbol ?? row.stock_code).filter(Boolean)])],
      snapshot: { account: run.snapshot.account, capturedAt: run.snapshot.capturedAt, summary: run.snapshot.summary, positions: run.snapshot.positions.slice(0, 100), positionCount: run.snapshot.positions.length, fullSnapshotRunId: run.id }, decision: run.decision,
      reports: run.reports.map(report => ({ ...report, text: report.text.slice(0, 4000), fullReportRunId: run.id, excerpt: report.text.length > 4000 })),
      execution: run.execution ? { status: run.execution.status, targetReached: run.execution.targetReached, operationIds: run.execution.orders.map(order => order.operationId), fullReceiptRunId: run.id } : null, decisionAt: run.decidedAt, createdAt: this.now() }); }
    catch (error) { this.update(run.id, { memoryError: cleanError(error) }); }
  }
  async context(host, id, section = 'all', offset = 0, limit = 50, signal) {
    this.authorize(host, id);
    signal?.throwIfAborted();
    if (section !== 'team' && !this.run(id).snapshot) {
      const blocked = this.run(id).contextError;
      if (blocked) {
        const error = Object.assign(new Error(blocked.message), { code: blocked.code, details: clone(blocked.details) });
        throw dependencyCodes.has(error.code) ? dependencyError(id, error) : error;
      }
      if (!this.contextReads.has(id)) this.contextReads.set(id, (async () => {
        const run = this.run(id), snapshot = await this.executionSnapshot(host, run, signal);
        const memoryContext = this.memoryFor(run.plan).context({ planId: run.planId, accountId: accountKey(run.plan), symbols: [...new Set([...run.plan.symbols, ...snapshot.positions.map(row => row.symbol ?? row.stock_code).filter(Boolean)])], asOf: this.now(), limit: 8 });
        this.update(id, { snapshot, memoryContext });
      })().catch(error => {
        if (error.details?.retryable === false) this.update(id, { contextError: { ...cleanError(error), details: clone(error.details) } });
        if (dependencyCodes.has(error.code)) throw dependencyError(id, error);
        throw error;
      }).finally(() => this.contextReads.delete(id)));
      await this.contextReads.get(id);
    }
    const run = this.run(id), snapshot = run.snapshot;
    const page = rows => ({ items: (rows ?? []).slice(offset, offset + limit), total: (rows ?? []).length, nextOffset: offset + limit < (rows ?? []).length ? offset + limit : null });
    const result = { runId: id, plan: run.plan, ...(snapshot ? { capturedAt: snapshot.capturedAt } : {}),
      ...(['all', 'account'].includes(section) ? { account: snapshot.account, summary: snapshot.summary, positions: page(snapshot.positions), deployments: page(snapshot.deployments) } : {}),
      ...(['all', 'history'].includes(section) ? { orders: page(snapshot.orders), fills: page(snapshot.fills), historicalOrders: { ...page(snapshot.historicalOrders), ...(historyCoverage(snapshot).historicalOrders ? { status: historyCoverage(snapshot).historicalOrders.status, reason: historyCoverage(snapshot).historicalOrders.reason } : {}) } } : {}),
      ...(['all', 'account', 'history'].includes(section) ? { coverage: historyCoverage(snapshot) } : {}),
      ...(['all', 'team'].includes(section) ? { reports: page(run.reports) } : {}),
      ...(['all', 'memory'].includes(section) ? { memory: run.memoryContext } : {}) };
    if (host.context.kind === 'subagent' && result.reports) {
      this.authorize(host, id);
      const current = this.currentAgent();
      const consumed = new Set(this.run(id).consumedOutputs ?? []);
      for (const report of result.reports.items) {
        const key = `${report.taskId}:${current.runId}`;
        if (report.taskId === current.runId || consumed.has(key) || !run.tasks.some(task => task.id === report.taskId)) continue;
        this.executions.get(id)?.emit('handoff', { fromRunId: report.taskId, toRunId: current.runId });
        consumed.add(key);
      }
      this.update(id, { consumedOutputs: [...consumed] });
    }
    return result;
  }
  async decide(host, id, decision, signal) {
    const run = this.authorize(host, id, ['manager']);
    check(tradingPlan(run.plan.workflow).reviews.every(member => run.reviewChecks?.[member.id]), 'NO_REVIEW', 'Complete every frozen pre-decision review before saving a target.');
    check(this.plan(run.planId).enabled && !TERMINAL.has(run.status) && run.snapshot, 'RUN_NOT_READY', 'Read this active run account context before deciding');
    const value = { ...validateDecision(run.plan, run.snapshot, decision), research_refs: clone(run.plan.researchRefs ?? []) };
    if (run.decision) { check(canonical(run.decision) === canonical(value), 'DECISION_FROZEN', 'This run already has a different frozen target'); return run.decision; }
    // Research artifacts already freeze their complete results and source graph.
    // Retain their exact identity instead of copying that graph into this trade.
    await validateResearchRefs(host, value.research_refs, signal, run.plan.researchArtifacts);
    const references = [...value.evidence_dataset_ids, ...value.evidence_sources, ...value.evidence_artifacts];
    const snapshots = await datasetSnapshot(host, references, signal);
    const evidence = [...new Set(references.map(ref => typeof ref === 'string' ? ref : ref.datasetId ?? ref.id))].map(datasetId => {
      const dataset = snapshots.get(datasetId);
      check(Buffer.byteLength(JSON.stringify(dataset)) <= 256000, 'EVIDENCE_TOO_LARGE', 'Select bounded research datasets');
      return { datasetId, capturedAt: this.now(), digest: digest(dataset), ...(dataset.artifact ? { artifact: dataset.artifact } : {}), dataset };
    });
    check(Buffer.byteLength(JSON.stringify(evidence)) <= 512000, 'EVIDENCE_TOO_LARGE', 'Combined decision evidence exceeds 512 KB; select bounded datasets');
    signal?.throwIfAborted();
    const current=this.authorize(host,id,['manager']);
    check(this.plan(current.planId).enabled&&!TERMINAL.has(current.status),'RUN_NOT_READY','Run stopped while reading decision evidence');
    if(current.decision){check(canonical(current.decision)===canonical(value),'DECISION_FROZEN','This run already has a different frozen target');return current.decision;}
    check(canonical(current.snapshot)===canonical(run.snapshot),'SNAPSHOT_CHANGED','Account snapshot changed while reading evidence');
    this.update(id, { decision: value, decidedAt: this.now(), evidence, status: 'decided' }); return value;
  }
  async apply(host, id, signal) {
    const run = this.authorize(host, id, ['executor']);
    const workflow = tradingPlan(run.plan.workflow);
    check(workflow.execute && workflow.reviews.every(member => run.reviewChecks?.[member.id]?.verdict === 'allow'), 'EXECUTION_NOT_AUTHORIZED', 'This frozen workflow is decision-only or a required review has not allowed execution.');
    if (run.execution) return run.execution;
    check(this.plan(run.planId).enabled && run.decision && !TERMINAL.has(run.status), 'RUN_NOT_READY', 'Run is not active with a saved decision');
    if (!this.applying.has(id)) this.applying.set(id, (async () => {
      if (run.executionStartedAt) throw dependencyError(id, Object.assign(new Error('An execution was already sent without a saved receipt; reconcile the original run and operation IDs. No action is resent.'), { code: 'EXECUTION_OUTCOME_UNKNOWN' }));
      const assertActive = () => { this.authorize(host, id, ['executor']); check(this.plan(run.planId).enabled && !TERMINAL.has(this.run(id).status), 'PLAN_PAUSED', 'Trading plan stopped'); signal?.throwIfAborted(); };
      assertActive(); await verifyComposition(this.host, run.plan.execution); assertActive();
      requireExecutionEvidence(run.snapshot, run.decision);
      const { unchanged, targets, pause_strategies, rationale } = run.decision;
      this.update(id, { status: 'executing', executionStartedAt: this.now() });
      const execution = await executionCall(host, run.plan.execution, 'apply', { run: { id, plan: { id: run.planId,
        account: run.plan.account, ownerConversationId: run.plan.ownerConversationId, slippageBps: run.plan.slippageBps }, decision: { unchanged, targets, pause_strategies, rationale }, decidedAt: run.decidedAt } }, signal);
      check(execution && typeof execution.status === 'string' && Array.isArray(execution.orders) && Array.isArray(execution.pauses), 'SOURCE_DATA_INVALID', 'Execution capability must return a durable structured receipt');
      this.update(id, { execution, reportPending: true }); return execution;
    })().finally(() => this.applying.delete(id)));
    return this.applying.get(id);
  }
  checkReview(host, id, input) {
    const run = this.authorize(host, id), role = this.currentAgent()?.input?.role;
    check(host.context.kind === 'subagent' && tradingPlan(run.plan.workflow).reviews.some(member => member.id === role), 'FORBIDDEN', 'Only the registered preceding reviewer may save its own check.');
    check(this.plan(run.planId).enabled && !TERMINAL.has(run.status) && !run.decision, 'RUN_NOT_READY', 'Review requires active work before a frozen decision.');
    check(['allow', 'block'].includes(input.verdict) && typeof input.reason === 'string' && input.reason.trim() && input.reason.length <= 4000, 'INVALID_REVIEW', 'Save allow/block and a concrete reason of 1..4000 characters.');
    const value = { verdict: input.verdict, reason: input.reason.trim() }, previous = run.reviewChecks?.[role];
    if (previous) { check(canonical(previous) === canonical(value), 'REVIEW_FROZEN', 'This reviewer already saved a different check.'); return previous; }
    this.update(id, { reviewChecks: { ...run.reviewChecks, [role]: value } }); return value;
  }
  async archive(host, id, signal) {
    const run = this.run(id);
    if (host.context.kind === 'main') { this.authorize(host, id); check(run.report, 'REPORT_UNAVAILABLE', 'This execution has no published report; inspect its retained receipts'); return run.report; }
    this.executor(host, run, this.executions.get(id));
    check(TERMINAL.has(run.status) && run.tasks.every(task => TASK_TERMINAL.has(task.status)), 'RUN_NOT_FINISHED', 'Publish after all actual Agent runs settle');
    if (!this.archiving.has(id)) this.archiving.set(id, Promise.resolve().then(async () => {
      const report = await writeDailyReport(host, this.run(id), { onSnapshot: reportSnapshot => this.update(id, { reportSnapshot, reportPending: true }),
        onPublication: reportPublication => this.update(id, { reportPublication, reportPending: true }), signal });
      this.executions.get(id).emit('artifact', { ref: report.ref, label: run.plan.title });
      this.update(id, { report, reportPending: false, reportError: null }); return report;
    }).catch(error => { this.update(id, { reportPending: true, reportError: cleanError(error) }); throw error; }).finally(() => this.archiving.delete(id)));
    return this.archiving.get(id);
  }
  async review(host, args, signal) {
    const current = this.authorize(host, args.current_run_id), reviewed = this.run(args.run_id);
    check(accountKey(current.plan) === accountKey(reviewed.plan) && current.plan.ownerConversationId === reviewed.plan.ownerConversationId, 'FORBIDDEN', 'Review belongs to another account');
    const datasets = await datasetSnapshot(host, args.evidence, signal);
    return this.memoryFor(current.plan).review({ runId: reviewed.id, asOf: this.now(), evidence: args.evidence, reflection: args.reflection }, datasets);
  }
  cancel(id, reason) {
    const run = this.run(id); if (TERMINAL.has(run.status)) return run;
    this.update(id, { status: 'cancelled', completedAt: this.now(), error: { code: 'CANCELLED', message: reason } });
    if (run.workflow) {
      const work = Promise.resolve().then(() => this.host.runs.cancel(run.workflow, { reason }))
        .catch(error => this.notify('cancel.failed', { runId: id, workflowId: run.workflow.id, ...cleanError(error) })).finally(() => this.cancelling.delete(work));
      this.cancelling.add(work);
    }
    for (const task of run.tasks) {
      const work = Promise.resolve().then(() => this.host.runs.cancel({ id: task.id }, { reason }))
        .then(({ run: receipt }) => this.observeTaskView(id, task.id, this.taskView(receipt)))
        .catch(error => this.notify('cancel.failed', { runId: id, taskId: task.id, ...cleanError(error) })).finally(() => this.cancelling.delete(work));
      this.cancelling.add(work);
    }
    const active = this.running.get(schedulingKey(run.plan));
    if (active?.runId === id) active.controller.abort(new Error(reason));
    else this.activity(id, 'run.finished', { status: 'cancelled', message: '本轮已取消。' });
    return this.run(id);
  }
  async subscribe(plan) { return scheduler.subscribe(this, plan); }
  async unsubscribe(id) { return scheduler.unsubscribe(this, id); }
  async dispose(host = this.host) {
    this.host = host; this.closed = true; clearInterval(this.timer);
    for (const value of this.running.values()) {
      if (!TERMINAL.has(this.run(value.runId).status)) this.update(value.runId, { status: 'interrupted', error: { code: 'RUN_INTERRUPTED', message: 'Plugin stopped; resume the retained host Run.' } });
      value.controller.abort(Object.assign(new Error('Trading plugin stopped; retain accepted Run identities'), { code: 'RUN_INTERRUPTED' }));
    }
    await Promise.allSettled([...this.subscriptions.keys()].map(id => this.unsubscribe(id)));
    await Promise.allSettled([...this.running.values()].map(value => value.promise));
    await Promise.allSettled(this.cancelling);
    await Promise.allSettled(this.archiving.values());
    if (!this.executionScopeDestroyed) { this.executionScope.emitDestroy(); this.executionScopeDestroyed = true; }
  }
}
