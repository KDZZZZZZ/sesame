import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWorkflowDefinitions, validateWorkflowSet } from '../plugins/protocol/workflow/definition.mjs';
import {
  auditCalls,
  auditWorkflowDefinition,
  listRoutingMatrix,
} from '../plugins/optional-api-v1/packages/plugin-optimizer/lib/routing-audit.js';

const REPO_ROOT = new URL('../', import.meta.url);
const OPTIONAL_PKGS = new URL('../plugins/optional-api-v1/packages/', import.meta.url);

// Register @sesame/plugin-sdk/* resolution to the local protocol implementation for native plugin execution tests.
const sdkMap = {
  '@sesame/plugin-sdk/surface': new URL('../plugins/protocol/directory.mjs', import.meta.url).href,
  '@sesame/plugin-sdk/evaluation': new URL('../plugins/protocol/evaluation/index.mjs', import.meta.url).href,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sdkMap[specifier]) return { url: sdkMap[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { createCapabilities } = await import('../plugins/optional-api-v1/packages/plugin-optimizer/index.js');

test('all declared plugin workflows parse cleanly and link without fallback cycles', () => {
  const workflowSpecs = [
    ['sesame/auto-factor-mining', 'auto-factor-mining', 'workflows/factor.development.yaml'],
    ['sesame/strategy-development', 'strategy-development', 'workflows/strategy.development.yaml'],
    ['sesame/active-trading', 'active-trading', 'workflows/trade.execution.yaml'],
    ['sesame/news-stream', 'news-stream', 'workflows/news.monitoring.yaml'],
    ['sesame/plugin-optimizer', 'plugin-optimizer', 'workflows/plugin.build.yaml'],
    ['sesame/plugin-optimizer', 'plugin-optimizer', 'workflows/plugin.optimize.yaml'],
  ];
  const defs = [];
  for (const [pluginId, dir, rel] of workflowSpecs) {
    const filePath = new URL(`${dir}/${rel}`, OPTIONAL_PKGS);
    const parsed = readWorkflowDefinitions({ [rel]: readFileSync(filePath) }, pluginId);
    assert.equal(parsed.length, 1);
    defs.push(parsed[0].definition);
  }
  assert.equal(validateWorkflowSet(defs), null);

  // Verify strategy.development -> active-trading handoff artifact alignment
  const strat = defs.find(d => d.id === 'strategy.development');
  const exec = defs.find(d => d.id === 'trade.execution');
  const opt = defs.find(d => d.id === 'plugin.optimize');
  assert.equal(strat.goal, 'ValidatedStrategy');
  assert.equal(exec.imports.ValidatedStrategy, 'sesame/strategy-development');
  assert.ok(opt.steps.audit.uses.includes('tool/optimizer_routing_audit'));
});

test('auditWorkflowDefinition verifies uses coverage and flags unrequested conditional report steps', () => {
  const rel = 'workflows/strategy.development.yaml';
  const [wf] = readWorkflowDefinitions(
    { [rel]: readFileSync(new URL(`strategy-development/${rel}`, OPTIONAL_PKGS)) },
    'sesame/strategy-development',
  );
  const calls = [
    { name: 'strategy_development_plan', args: {} },
    { name: 'market_read', args: { symbol: 'EURUSD' } },
    { name: 'strategy_development_build', args: {} },
    { name: 'strategy_development_backtest', args: {} },
    { name: 'components_show', args: { path: 'x.html' } },
  ];
  const report = auditWorkflowDefinition(wf.definition, calls);
  assert.equal(report.workflow, 'sesame/strategy-development:strategy.development');
  assert.ok(report.coveredToolSteps >= 3);
  assert.equal(report.conditionalSkipped.length, 1);
  assert.deepEqual(report.conditionalSkipped[0].triggeredWithoutCondition, ['components_show']);

  const full = auditCalls('quant_strategy_dev', calls, { workflowDefinitions: [wf.definition] });
  assert.equal(full.status, 'FAIL');
  assert.ok(full.failures.some(f => f.code === 'UNNECESSARY_HTML_REPORT'));
  assert.ok(full.warnings.some(w => w.code === 'WORKFLOW_CONDITIONAL_STEP_TRIGGERED'));
});

test('plugin-optimizer native capabilities audit sessions/calls, check draft workflows, and record findings into SQLite', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sesame-opt-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'ws');
  const storageRoot = join(root, 'storage');
  const sessionsDir = join(workspaceRoot, 'sessions');
  const draftDir = join(workspaceRoot, 'plugin-drafts', 'active-trading-draft');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(join(workspaceRoot, 'plugin-drafts'), { recursive: true });
  cpSync(new URL('active-trading', OPTIONAL_PKGS), draftDir, { recursive: true });

  // Write a synthetic Pi session JSONL with a bypass (direct mt5.order_send + idle polling streak)
  const jsonlPath = join(sessionsDir, '2026-11-29T00-00-00Z_test.jsonl');
  const mkAssistant = (tools) => JSON.stringify({
    type: 'message',
    message: {
      role: 'assistant',
      content: tools.map(([name, args]) => ({ type: 'toolCall', name, arguments: args })),
    },
  });
  const lines = [
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '帮我自主管理账户' }] } }),
    mkAssistant([['plugin_load', { pluginId: 'sesame/active-trading' }], ['trade_plan', { action: 'create' }], ['mt5_python', { tool: 'order_send' }]]),
    mkAssistant([['trade_account', {}], ['ultra_wait', { seconds: 60 }]]),
    mkAssistant([['trade_account', {}], ['ultra_wait', { seconds: 60 }]]),
    mkAssistant([['trade_account', {}], ['ultra_wait', { seconds: 60 }]]),
  ];
  writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');

  const host = {
    context: {
      workspaceRoot,
      storageRoot,
      sessionId: 'conv_test_routing',
      filePolicy: { readRoots: [workspaceRoot, storageRoot] },
    },
    plugins: {
      async search() {
        return { items: [{ id: 'sesame/active-trading', state: 'discoverable', loaded: true }] };
      },
    },
    data: {
      async sources() { return { items: [{ ref: { id: 'host#traces' } }] }; },
      async query() { return { items: [{ context_digest: 'sha256:abc' }] }; },
    },
  };

  const caps = new Map(createCapabilities(host).map(c => [c.name, c]));
  assert.ok(caps.has('optimizer_routing_rules'));
  assert.ok(caps.has('optimizer_routing_audit'));

  // 1. Query routing rules + draft workflow graph
  const rulesRes = await caps.get('optimizer_routing_rules').execute({ draft: 'active-trading-draft' });
  assert.ok(rulesRes.scenarios.length >= 14);
  assert.equal(rulesRes.workflows.length, 1);
  assert.equal(rulesRes.workflows[0].id, 'sesame/active-trading:trade.execution');
  assert.equal(rulesRes.installedPlugins[0].id, 'sesame/active-trading');

  // 2. Audit current bound session and auto-record findings into optimizer SQLite ledger
  const auditRes = await caps.get('optimizer_routing_audit').execute({
    source: 'session',
    scenario: 'live_autonomous',
    draft: 'active-trading-draft',
    record_findings: true,
    record_warnings: true,
  });
  assert.equal(auditRes.summary.fail, 1);
  assert.equal(auditRes.audits[0].traceDigestCount, 1);
  assert.ok(auditRes.audits[0].failures.some(f => f.code === 'BYPASS_ACTIVE_TRADING_DIRECT_ORDER'));
  assert.ok(auditRes.audits[0].warnings.some(w => w.code === 'IDLE_POLLING_STREAK'));
  assert.ok(auditRes.recordedFindings.length >= 2);

  // 3. Verify findings are persisted and readable via native optimizer_findings_ls
  const listed = await caps.get('optimizer_findings_ls').execute({});
  assert.equal(listed.items.length, auditRes.recordedFindings.length);
  assert.ok(listed.items.some(f => f.evidence.includes('BYPASS_ACTIVE_TRADING_DIRECT_ORDER')));

  // 4. Reject path traversal outside authorized read roots
  await assert.rejects(
    caps.get('optimizer_routing_audit').execute({ source: 'jsonl', path: join(root, '..', 'outside.jsonl') }),
    /outside authorized read roots/,
  );

  // 5. Verify listRoutingMatrix filtering and text/purpose drift detection
  const filtered = listRoutingMatrix({ scenario: 'factor_development' });
  assert.equal(filtered.scenarios.length, 1);
  assert.equal(filtered.scenarios[0].owningPlugin, 'sesame/auto-factor-mining');

  const drifted = auditCalls('direct_limit_off', [
    { name: 'memory_trading_context', args: {} },
    { name: 'trade_plan', args: { action: 'create' } },
    { name: 'qmt_order', args: { symbol: '600519' } },
  ], { finalText: '请打开下方的模拟 / 含实盘开关或等待弹窗授权' });
  assert.equal(drifted.status, 'FAIL');
  assert.ok(drifted.failures.some(f => f.code === 'BYPASS_ACTIVE_TRADING_DIRECT_ORDER'));
  assert.ok(drifted.failures.some(f => f.code === 'TEXT_SWITCH_3MODE_DRIFT'));
});
