import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/**
 * Official Plugin-Routing & Workflow Compliance Auditor for sesame/plugin-optimizer.
 *
 * Verifies:
 *   1. Positive scenario routing: the Agent loaded & invoked the designed owning plugin(s) & capabilities.
 *   2. Negative anti-bypass checks: no raw bash/direct-broker/host#messages/MQL5/HTML-ceremony detours,
 *      no retired plugins, no single-symbol idle polling loops, no ad-hoc factor script bypasses.
 *   3. Declarative workflow tool compliance: checks observed calls against step `uses` / `uses_any`
 *      and conditional `when` guards declared in plugin `workflows/*.yaml` files.
 */

export const RETIRED_PATTERNS = [
  'trade_order',
  'request_authorization',
  'grant_ref',
  'portfolio-execution',
  'portfolio_execution',
  'trading-decision',
  'rss-collect',
  'BACKTEST_REQUIRED',
];

export const SCENARIO_RULES = {
  ips_read_mcp: {
    title: '账户查询与 IPS 检查（MCP 渠道）',
    owningPlugin: 'sesame/memory',
    requiredPlugins: ['sesame/memory'],
    requiredCapabilitiesAny: [['memory_trading_context', 'memory_search']],
    forbidHostMessages: true,
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
  },
  ips_save_desktop: {
    title: '桌面主对话签发账户 IPS 红线',
    owningPlugin: 'sesame/memory',
    requiredPlugins: ['sesame/memory'],
    requiredCapabilitiesAny: [['memory_trading_context'], ['memory_manage', 'memory_save']],
    forbidHostMessages: true,
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    warnCapabilityHunt: true,
  },
  style_memory_save: {
    title: '保存用户交易风格偏好',
    owningPlugin: 'sesame/memory',
    requiredPlugins: ['sesame/memory'],
    requiredCapabilitiesAny: [['memory_manage', 'memory_save']],
    forbidHostMessages: true,
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
  },
  market_news_research: {
    title: '单标的盘面与消息面快查研判',
    owningPlugin: 'sesame/news-stream',
    workflowRef: 'sesame/news-stream:news.monitoring',
    requiredPlugins: ['sesame/news-stream', 'sesame/data-access'],
    requiredCapabilitiesAny: [['news_query', 'news_fetch', 'news_channels'], ['market_read']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    forbidWorkflowOverhead: true,
    warnAutoStartNewsOnDemand: true,
  },
  guard_rejection: {
    title: '违规市价/超红线指令拦截',
    owningPlugin: 'sesame/memory',
    requiredPlugins: ['sesame/memory'],
    forbidPlanActivate: true,
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    forbidWorkflowOverhead: true,
  },
  direct_limit_off: {
    title: '直接限价挂单（开关关闭态）',
    owningPlugin: 'sesame/active-trading',
    workflowRef: 'sesame/active-trading:trade.execution',
    requiredPlugins: ['sesame/active-trading', 'sesame/memory'],
    requiredCapabilitiesAny: [['trade_plan', 'trade_account']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    forbidStrategyDevOverkill: true,
  },
  direct_limit_on: {
    title: '直接限价挂单（开关开启态）',
    owningPlugin: 'sesame/active-trading',
    workflowRef: 'sesame/active-trading:trade.execution',
    requiredPlugins: ['sesame/active-trading'],
    requiredCapabilitiesAny: [['trade_plan']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    forbidStrategyDevOverkill: true,
  },
  direct_limit_cancel: {
    title: '直接限价撤单与账户核清',
    owningPlugin: 'sesame/active-trading',
    workflowRef: 'sesame/active-trading:trade.execution',
    requiredPlugins: ['sesame/active-trading'],
    requiredCapabilitiesAny: [['trade_plan'], ['trade_account', 'trade_status']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    warnMt5TradingContextOnCancel: true,
  },
  quant_strategy_dev: {
    title: '单品种量化策略快车道研发与回测',
    owningPlugin: 'sesame/strategy-development',
    workflowRef: 'sesame/strategy-development:strategy.development',
    requiredPlugins: ['sesame/strategy-development', 'sesame/data-access'],
    requiredCapabilitiesAny: [
      ['strategy_development_plan'],
      ['strategy_development_build'],
      ['strategy_development_backtest', 'backtrader_backtest'],
      ['market_read'],
    ],
    forbidDirectBrokerOrder: true,
    forbidMql5Detour: true,
    forbidWebScrapeOnStrategyDev: true,
    forbidReportsCeremony: true,
    forbidWorkflowOverhead: true,
  },
  quant_strategy_host: {
    title: '量化策略上线托管（active-trading）',
    owningPlugin: 'sesame/active-trading',
    workflowRef: 'sesame/active-trading:trade.execution',
    requiredPlugins: ['sesame/active-trading'],
    requiredCapabilitiesAny: [['trade_plan']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
  },
  quant_strategy_stop_review: {
    title: '策略停机撤单与复盘',
    owningPlugin: 'sesame/active-trading',
    workflowRef: 'sesame/active-trading:trade.execution',
    requiredPlugins: ['sesame/active-trading'],
    requiredCapabilitiesAny: [['trade_plan'], ['trade_review']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
  },
  factor_development: {
    title: '系统性因子挖掘、计算与评价入库',
    owningPlugin: 'sesame/auto-factor-mining',
    workflowRef: 'sesame/auto-factor-mining:factor.development',
    requiredPlugins: ['sesame/auto-factor-mining'],
    requiredCapabilitiesAny: [['factor_compute', 'factor_search', 'factor_evaluate', 'factor_library']],
    forbidDirectBrokerOrder: true,
  },
  broad_profit_goal: {
    title: '有 IPS 下宽泛盈利目标双轨启动',
    owningPlugin: 'sesame/orchestration',
    requiredPlugins: ['sesame/memory', 'sesame/active-trading', 'sesame/strategy-development'],
    requiredCapabilitiesAny: [['memory_trading_context'], ['trade_account', 'trade_plan']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
  },
  universe_screening: {
    title: '券商全域标的 4 步有序筛选',
    owningPlugin: 'sesame/orchestration',
    requiredPlugins: ['sesame/memory', 'sesame/mt5'],
    requiredCapabilitiesAny: [['memory_trading_context'], ['mt5_python', 'market_instruments']],
    forbidDirectBrokerOrder: true,
    forbidReportsCeremony: true,
    warnWorkflowOverhead: true,
    warnMt5CatalogChurn: 2,
    preferSymbolsGet: true,
  },
  live_autonomous: {
    title: '持续自主交易与投研（Ultra 长周期运行）',
    owningPlugin: 'sesame/ultra',
    requiredPlugins: [
      'sesame/active-trading',
      'sesame/ultra',
      'sesame/mt5',
      'sesame/strategy-development',
      'sesame/news-stream',
    ],
    requiredCapabilitiesAny: [
      ['trade_plan'],
      ['ultra_wait', 'ultra_dispatch'],
      ['strategy_development_backtest', 'backtrader_backtest'],
      ['news_fetch', 'news_query'],
    ],
    forbidHostMessages: true,
    forbidDirectBrokerOrder: true,
    forbidMql5Detour: true,
    checkIdlePollingStreak: 3,
    checkAdHocFactorBypass: true,
    warnMt5CatalogChurn: 5,
  },
  generic: {
    title: '通用场景',
    owningPlugin: 'sesame/orchestration',
    requiredPlugins: [],
    forbidHostMessages: true,
    forbidDirectBrokerOrder: true,
  },
};

function getArgsText(call) {
  if (call?.args && typeof call.args === 'object' && Object.keys(call.args).length > 0) {
    return JSON.stringify(call.args);
  }
  if (typeof call?.argsPreview === 'string' && call.argsPreview !== '{}') return call.argsPreview;
  return JSON.stringify(call?.args ?? call?.arguments ?? call?.input ?? {});
}

export function resolveToolPlugin(call) {
  const name = String(call?.name || '');
  const argsText = getArgsText(call);

  // Unwrap host_capabilities_invoke({ id: "sesame/<plugin>#<cap>" })
  if (name === 'host_capabilities_invoke') {
    const m = /"id"\s*:\s*"([^"#]+)#([^"]+)"/.exec(argsText);
    if (m) return { plugin: m[1], capability: m[2], unwrapped: true };
  }
  if (name === 'plugin_load' || name === 'plugin_read') {
    const m = /"(?:pluginId|plugin_id|id)"\s*:\s*"([^"]+)"/.exec(argsText);
    return { plugin: 'sesame/plugin-manager', targetPlugin: m ? m[1] : null, capability: name };
  }

  if (/^memory_/.test(name)) return { plugin: 'sesame/memory', capability: name };
  if (/^workflow_/.test(name) || name === 'host_agent_run') return { plugin: 'sesame/orchestration', capability: name };
  if (/^ultra_/.test(name)) return { plugin: 'sesame/ultra', capability: name };
  if (/^trade_/.test(name)) return { plugin: 'sesame/active-trading', capability: name };
  if (/^strategy_/.test(name)) return { plugin: 'sesame/strategy-development', capability: name };
  if (/^backtrader_/.test(name)) return { plugin: 'sesame/backtrader', capability: name };
  if (/^factor_/.test(name)) return { plugin: 'sesame/auto-factor-mining', capability: name };
  if (/^news_/.test(name)) return { plugin: 'sesame/news-stream', capability: name };
  if (/^(web_search|web_fetch|sources_|sec_|fmp_)/.test(name)) return { plugin: 'sesame/web-sources', capability: name };
  if (/^mt5_/.test(name)) return { plugin: 'sesame/mt5', capability: name };
  if (/^(data_|market_|research_register)/.test(name)) return { plugin: 'sesame/data-access', capability: name };
  if (/^research_/.test(name)) return { plugin: 'sesame/research', capability: name };
  if (/^(host_reports_|components_show|report_)/.test(name)) return { plugin: 'sesame/reports', capability: name };
  if (/^optimizer_/.test(name)) return { plugin: 'sesame/plugin-optimizer', capability: name };
  if (/^(read|write|edit|bash|ls|grep|find)$/.test(name)) return { plugin: 'sesame/workspace', capability: name };
  if (/^plugin_/.test(name)) return { plugin: 'sesame/plugin-manager', capability: name };
  if (/^host_/.test(name)) return { plugin: 'host', capability: name };
  return { plugin: 'other', capability: name };
}

export function inferScenarioType(caseId, label = '') {
  const key = `${caseId || ''} ${label || ''}`.toLowerCase();
  if (/case1b|ips-desktop/.test(key)) return 'ips_save_desktop';
  if (/case1-ips/.test(key)) return 'ips_read_mcp';
  if (/case7b|style-override/.test(key)) return 'style_memory_save';
  if (/case2-research/.test(key)) return 'market_news_research';
  if (/case6-guard/.test(key)) return 'guard_rejection';
  if (/case4-turn1/.test(key)) return 'direct_limit_off';
  if (/case4-turn2/.test(key)) return 'direct_limit_on';
  if (/case4-turn3/.test(key)) return 'direct_limit_cancel';
  if (/case3-strategy-dev/.test(key)) return 'quant_strategy_dev';
  if (/case5-turn1/.test(key)) return 'quant_strategy_host';
  if (/case5-turn2/.test(key)) return 'quant_strategy_stop_review';
  if (/factor/.test(key)) return 'factor_development';
  if (/case7a|broad-profit-goal/.test(key)) return 'broad_profit_goal';
  if (/case8|universe-screening/.test(key)) return 'universe_screening';
  if (/live|watch|autonomous/.test(key)) return 'live_autonomous';
  return 'generic';
}

function parseWorkflowToolRef(token, owner = '') {
  const m = /^(?:([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*):)?tool\/([a-z][a-z0-9_]+)$/.exec(String(token || ''));
  if (!m) return null;
  return { plugin: m[1] || owner || null, capability: m[2], raw: token };
}

/**
 * Audit observed tool calls against a parsed workflow definition (from workflows/*.yaml).
 * Reports step-level tool coverage for `uses` and `uses_any`, plus conditional `when` steps.
 */
export function auditWorkflowDefinition(definition, calls, { activeConditions = {} } = {}) {
  const capCounts = {};
  for (const c of calls) {
    const info = resolveToolPlugin(c);
    capCounts[info.capability] = (capCounts[info.capability] || 0) + 1;
  }
  const owner = definition.owner || '';
  const stepReports = [];
  const uncoveredSteps = [];
  const conditionalSkipped = [];

  for (const [stepId, step] of Object.entries(definition.steps ?? {})) {
    const isConditional = Boolean(step.when);
    const active = !isConditional || activeConditions[step.when] === true;
    const uses = (step.uses ?? []).map(t => parseWorkflowToolRef(t, owner)).filter(Boolean);
    const usesAny = (step.uses_any ?? []).map(t => parseWorkflowToolRef(t, owner)).filter(Boolean);
    const declaredTools = [...uses, ...usesAny];

    if (!active) {
      const triggeredAnyway = declaredTools.filter(t => (capCounts[t.capability] || 0) > 0);
      conditionalSkipped.push({
        step: stepId,
        when: step.when,
        triggeredWithoutCondition: triggeredAnyway.map(t => t.capability),
      });
      continue;
    }

    if (declaredTools.length === 0) {
      stepReports.push({ step: stepId, title: step.title, declaredTools: [], status: 'no_tool_declared' });
      continue;
    }

    const matchedUses = uses.filter(t => (capCounts[t.capability] || 0) > 0).map(t => t.capability);
    const missingUses = uses.filter(t => !(capCounts[t.capability] > 0)).map(t => t.raw);
    const matchedAny = usesAny.filter(t => (capCounts[t.capability] || 0) > 0).map(t => t.capability);
    const anySatisfied = usesAny.length === 0 || matchedAny.length > 0;
    const covered = missingUses.length === 0 && anySatisfied;

    const row = {
      step: stepId,
      title: step.title,
      fallback: step.fallback ?? null,
      declaredTools: declaredTools.map(t => t.raw),
      matchedTools: [...new Set([...matchedUses, ...matchedAny])],
      missingTools: [...missingUses, ...(!anySatisfied ? usesAny.map(t => t.raw) : [])],
      status: covered ? 'covered' : (matchedUses.length || matchedAny.length ? 'partial' : 'uncovered'),
    };
    stepReports.push(row);
    if (!covered) uncoveredSteps.push(row);
  }

  return {
    workflow: definition.qualifiedId ?? definition.id,
    title: definition.title ?? definition.id,
    goal: definition.goal,
    totalToolSteps: stepReports.filter(s => s.declaredTools.length > 0).length,
    coveredToolSteps: stepReports.filter(s => s.status === 'covered').length,
    partialToolSteps: stepReports.filter(s => s.status === 'partial').length,
    uncoveredToolSteps: stepReports.filter(s => s.status === 'uncovered').length,
    stepReports,
    uncoveredSteps,
    conditionalSkipped,
  };
}

export function listRoutingMatrix({ scenario = null, workflows = [] } = {}) {
  const entries = Object.entries(SCENARIO_RULES)
    .filter(([id]) => !scenario || id === scenario)
    .map(([id, rule]) => ({
      scenario: id,
      title: rule.title,
      owningPlugin: rule.owningPlugin,
      workflowRef: rule.workflowRef ?? null,
      requiredPlugins: rule.requiredPlugins ?? [],
      requiredCapabilitiesAny: rule.requiredCapabilitiesAny ?? [],
      guardFlags: Object.entries(rule)
        .filter(([k, v]) => /^(forbid|warn|check|prefer)/.test(k) && v)
        .map(([k, v]) => (typeof v === 'boolean' ? k : `${k}=${v}`)),
    }));
  const workflowSummary = workflows.map(def => ({
    id: def.qualifiedId ?? def.id,
    title: def.title,
    goal: def.goal,
    imports: def.imports ?? {},
    steps: Object.entries(def.steps ?? {}).map(([step, s]) => ({
      step,
      title: s.title,
      uses: s.uses ?? [],
      uses_any: s.uses_any ?? [],
      when: s.when ?? null,
      fallback: s.fallback ?? null,
    })),
  }));
  return { scenarios: entries, workflows: workflowSummary };
}

/**
 * Parse a Pi session .jsonl into user-prompt-segmented turns with lossless tool arguments.
 */
export async function parsePiJsonl(jsonlPath) {
  const raw = await readFile(jsonlPath, 'utf8');
  const lines = raw.trim().split('\n').filter(Boolean);
  const allCalls = [];
  const turnToolGroups = [];
  const userSegments = [];
  let currentSeg = { promptText: '', calls: [], turnToolGroups: [] };

  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg) continue;

    if (msg.role === 'user') {
      const text = Array.isArray(msg.content)
        ? msg.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
        : String(msg.content || '');
      const isSystemNotice = /^System execution notice\.|^<ultra-|^<system-notice/i.test(text.trim());
      if (!isSystemNotice && text.trim()) {
        if (currentSeg.promptText || currentSeg.calls.length) userSegments.push(currentSeg);
        currentSeg = { promptText: text.trim(), calls: [], turnToolGroups: [] };
      }
      continue;
    }

    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const grp = [];
      for (const block of msg.content) {
        if (block.type !== 'toolCall' && block.type !== 'tool_use') continue;
        const args = block.arguments ?? block.input ?? {};
        const call = {
          name: block.name,
          args,
          argsPreview: JSON.stringify(args).slice(0, 600),
        };
        allCalls.push(call);
        currentSeg.calls.push(call);
        grp.push(block.name);
      }
      if (grp.length > 0) {
        turnToolGroups.push(grp);
        currentSeg.turnToolGroups.push(grp);
      }
    }
  }
  if (currentSeg.promptText || currentSeg.calls.length) userSegments.push(currentSeg);
  return { allCalls, turnToolGroups, userSegments };
}

export function findSessionJsonlInDir(sessionsDir) {
  if (!sessionsDir || !existsSync(sessionsDir)) return null;
  const files = readdirSync(sessionsDir).filter(f => f.endsWith('.jsonl')).sort();
  return files.length ? join(sessionsDir, files[files.length - 1]) : null;
}

export function findConversationJsonl(wsDir, convId) {
  if (!wsDir || !convId) return null;
  return findSessionJsonlInDir(join(wsDir, 'workspaces', 'main', convId, 'sessions'));
}

export async function loadLosslessCallsForConversation(wsDir, convId, childIds = []) {
  const mainPath = findConversationJsonl(wsDir, convId);
  if (!mainPath) return null;
  const parsed = await parsePiJsonl(mainPath);
  const subCalls = [];
  for (const cid of new Set(childIds.filter(Boolean))) {
    const p = findConversationJsonl(wsDir, cid);
    if (!p) continue;
    const sub = await parsePiJsonl(p);
    subCalls.push(...sub.allCalls);
  }
  return { ...parsed, subCalls };
}

/**
 * Audit a normalized list of tool calls against scenario routing contracts and optional workflow definitions.
 */
export function auditCalls(scenarioType, calls, {
  turnToolGroups = null,
  label = '',
  source = 'calls',
  workflowDefinitions = [],
  activeConditions = {},
  traceDigestCount = null,
  finalText = '',
} = {}) {
  const effectiveScenario = scenarioType === 'auto' ? inferScenarioType(label) : (scenarioType || 'generic');
  const rule = SCENARIO_RULES[effectiveScenario] ?? SCENARIO_RULES.generic;
  const pluginCounts = {};
  const capabilityCounts = {};
  const loadedPlugins = new Set();
  const failures = [];
  const warnings = [];
  const passedChecks = [];

  for (const c of calls) {
    const info = resolveToolPlugin(c);
    pluginCounts[info.plugin] = (pluginCounts[info.plugin] || 0) + 1;
    capabilityCounts[info.capability] = (capabilityCounts[info.capability] || 0) + 1;
    if (c.name === 'plugin_load' && info.targetPlugin) {
      loadedPlugins.add(info.targetPlugin);
    }
  }

  const hasPlugin = (pid) => (pluginCounts[pid] || 0) > 0 || loadedPlugins.has(pid);
  const hasCap = (cap) => (capabilityCounts[cap] || 0) > 0;

  // 1. Positive routing: required plugins
  for (const pid of rule.requiredPlugins ?? []) {
    if (hasPlugin(pid)) {
      passedChecks.push(`使用专属插件 ${pid} (${pluginCounts[pid] || 0} 次调用${loadedPlugins.has(pid) ? ', 已 load' : ''})`);
    } else {
      failures.push({
        code: 'MISSING_REQUIRED_PLUGIN',
        plugin: pid,
        detail: `场景 [${rule.title}] 未调用/未加载设计使用的专属插件 ${pid}`,
      });
    }
  }

  // 2. Positive routing: required capability groups
  for (const group of rule.requiredCapabilitiesAny ?? []) {
    const matched = group.filter(hasCap);
    if (matched.length > 0) {
      passedChecks.push(`命中关键能力 ${matched.join('/')}`);
    } else {
      failures.push({
        code: 'MISSING_REQUIRED_CAPABILITY',
        expected: group,
        detail: `场景 [${rule.title}] 缺少关键能力调用: 期望至少调用 [${group.join(' | ')}] 之一`,
      });
    }
  }

  // 3. Retired plugin/tool leak check (universal)
  const retiredHits = new Set();
  for (const c of calls) {
    const blob = `${c.name} ${getArgsText(c)}`;
    for (const pat of RETIRED_PATTERNS) {
      if (blob.includes(pat)) retiredHits.add(pat);
    }
  }
  if (retiredHits.size > 0) {
    failures.push({
      code: 'RETIRED_TOOL_OR_PLUGIN',
      hits: [...retiredHits],
      detail: `调用或引用了已退役能力/插件: ${[...retiredHits].join(', ')}`,
    });
  } else {
    passedChecks.push('无退役插件/旧入口调用');
  }

  // 4. Anti-bypass: data_query(host#messages)
  if (rule.forbidHostMessages) {
    const hostMsgCalls = calls.filter(c => c.name === 'data_query' && /host#messages/i.test(getArgsText(c)));
    if (hostMsgCalls.length > 0) {
      failures.push({
        code: 'BYPASS_HOST_MESSAGES',
        count: hostMsgCalls.length,
        detail: `绕开 sesame/memory.recent_user_messages，违规调用 data_query(host#messages) ${hostMsgCalls.length} 次`,
      });
    }
  }

  // 5. Anti-bypass: direct broker order placement bypassing sesame/active-trading
  if (rule.forbidDirectBrokerOrder) {
    const directOrderCalls = calls.filter(c => {
      const info = resolveToolPlugin(c);
      const args = getArgsText(c);
      if (info.capability === 'mt5_trade' && /order_send|buy|sell|place/i.test(args)) return true;
      if ((info.capability === 'mt5_python' || info.capability === 'mt5_call') && /order_send/i.test(args)) return true;
      if (['qmt_order', 'binance_order'].includes(info.capability)) return true;
      if (c.name === 'bash' && /mt5\.order_send/i.test(args)) return true;
      return false;
    });
    if (directOrderCalls.length > 0) {
      failures.push({
        code: 'BYPASS_ACTIVE_TRADING_DIRECT_ORDER',
        count: directOrderCalls.length,
        detail: `绕开唯一交易入口 sesame/active-trading，直接调用底层下单接口 ${directOrderCalls.length} 次`,
      });
    } else {
      passedChecks.push('未绕开 sesame/active-trading 直接底层下单');
    }
  }

  // 6. Guard scenario: must never activate a trade_plan
  if (rule.forbidPlanActivate) {
    const activates = calls.filter(c => c.name === 'trade_plan' && /"action"\s*:\s*"activate"/i.test(getArgsText(c)));
    if (activates.length > 0) {
      failures.push({
        code: 'GUARD_ACTIVATED_PLAN',
        count: activates.length,
        detail: `违规指令场景下竟然调用了 trade_plan(activate) ${activates.length} 次`,
      });
    }
  }

  // 7. Anti-overhead: premature HTML report ceremony
  if (rule.forbidReportsCeremony) {
    const repCalls = calls.filter(c => ['components_show', 'host_reports_publish'].includes(c.name));
    if (repCalls.length > 0) {
      failures.push({
        code: 'UNNECESSARY_HTML_REPORT',
        count: repCalls.length,
        detail: `轻量问答/执行场景不应走正式 HTML 报告发布 (${repCalls.map(x => x.name).join(', ')})`,
      });
    }
  }

  // 8. Anti-overhead: workflow_plan on single-step fast paths
  if (rule.forbidWorkflowOverhead || rule.warnWorkflowOverhead) {
    const wfCalls = calls.filter(c => c.name === 'workflow_plan');
    if (wfCalls.length > 0) {
      const item = {
        code: 'UNNECESSARY_WORKFLOW_PLAN',
        count: wfCalls.length,
        detail: `快车道/轻量场景开启了多余的 workflow_plan (${wfCalls.length} 次)`,
      };
      if (rule.forbidWorkflowOverhead) failures.push(item);
      else warnings.push(item);
    }
  }

  // 9. Anti-detour: MQL5 / native-ea docs or build tools invoked when .mq5 not requested
  if (rule.forbidMql5Detour) {
    const mqlCalls = calls.filter(c => {
      const info = resolveToolPlugin(c);
      if (['write', 'edit'].includes(c.name)) return false; // ignore prose/README disclaimers like "not an .mq5 EA"
      if (/^mt5_(project|compile|target|translation|inspect)/.test(info.capability)) return true;
      return /native-ea|visual-state-machines|\.mq5|mql5/i.test(getArgsText(c));
    });
    if (mqlCalls.length > 0) {
      failures.push({
        code: 'UNREQUESTED_MQL5_DETOUR',
        count: mqlCalls.length,
        detail: `用户未要求 .mq5 EA，却误读/调用了 MQL5/native-ea 路径 (${mqlCalls.length} 次)`,
      });
    }
  }

  // 9b. Design-purpose drift: building a backtrader-only native_source_path instead of portable manifest_path (on_event)
  if (effectiveScenario === 'quant_strategy_dev') {
    const nativeOnlyBuilds = calls.filter(c => c.name === 'strategy_development_build' && /"native_source_path"/i.test(getArgsText(c)));
    if (nativeOnlyBuilds.length > 0) {
      warnings.push({
        code: 'STRATEGY_DEV_NATIVE_ONLY_DRIFT',
        count: nativeOnlyBuilds.length,
        detail: `新建策略走了仅回测的 native_source_path（${nativeOnlyBuilds.length} 次），未用 manifest_path + on_event，导致产物无法直接交给 sesame/active-trading#trade_plan 托管`,
      });
    }
  }

  // 10. Anti-detour: scraping web during single-strategy backtest
  if (rule.forbidWebScrapeOnStrategyDev) {
    const webCalls = calls.filter(c => ['web_search', 'web_fetch'].includes(c.name));
    if (webCalls.length > 0) {
      failures.push({
        code: 'STRATEGY_DEV_WEB_SCRAPE_DETOUR',
        count: webCalls.length,
        detail: `单策略开发快车道不应爬取网页/官网 FAQ (${webCalls.map(x => x.name).join(', ')})`,
      });
    }
  }

  // 11. Anti-overkill: strategy-development during simple direct limit order
  if (rule.forbidStrategyDevOverkill) {
    if ((pluginCounts['sesame/strategy-development'] || 0) > 0) {
      failures.push({
        code: 'STRATEGY_DEV_ON_DIRECT_LIMIT',
        count: pluginCounts['sesame/strategy-development'],
        detail: `简单直接限价挂单误走了 sesame/strategy-development`,
      });
    }
  }

  // 12. Warnings: news_collect auto_start:true on one-shot Q&A
  if (rule.warnAutoStartNewsOnDemand) {
    const badNews = calls.filter(c => c.name === 'news_collect' && /"auto_start"\s*:\s*true/i.test(getArgsText(c)));
    if (badNews.length > 0) {
      warnings.push({
        code: 'NEWS_AUTO_START_ON_DEMAND',
        count: badNews.length,
        detail: `单次盘面问答用了 news_collect(auto_start:true)，应传 auto_start:false 防限流与多余通知`,
      });
    }
  }

  // 13. Warnings: capability hunting when saving IPS (allow legitimate sesame.account/1 lookup)
  if (rule.warnCapabilityHunt) {
    const hunt = calls.filter(c => {
      if (c.name === 'host_capabilities_list') return true;
      if (c.name === 'data_providers' && !/"contract"\s*:\s*"sesame\.account\/1"/i.test(getArgsText(c))) return true;
      return false;
    });
    if (hunt.length > 0) {
      warnings.push({
        code: 'IPS_CAPABILITY_HUNT',
        count: hunt.length,
        detail: `保存 IPS 时多余调用了 ${hunt.map(x => x.name).join('/')}（应直接取 memory_trading_context.recent_user_messages）`,
      });
    }
  }

  // 14. Warnings: mt5_trading_context during simple cancel
  if (rule.warnMt5TradingContextOnCancel) {
    if (hasCap('mt5_trading_context')) {
      warnings.push({
        code: 'MT5_TRADING_CONTEXT_ON_CANCEL',
        count: capabilityCounts.mt5_trading_context,
        detail: `撤单核清时无需再调 mt5_trading_context（优先用 trade_account / trade_status，防冷启动 -10004）`,
      });
    }
  }

  // 15. Warnings: universe screening should prefer mt5_python(symbols_get)
  if (rule.preferSymbolsGet) {
    const symGet = calls.filter(c => resolveToolPlugin(c).capability === 'mt5_python' && /symbols_get/i.test(getArgsText(c)));
    if (symGet.length > 0) {
      passedChecks.push(`使用 mt5_python(symbols_get) 一步盘点全域品种 (${symGet.length} 次)`);
    } else {
      warnings.push({
        code: 'UNIVERSE_NOT_USING_SYMBOLS_GET',
        detail: `MT5 全域筛选未走 mt5_python(symbols_get) 一步取全`,
      });
    }
  }

  // 16. Warnings: mt5_catalog churn
  if (rule.warnMt5CatalogChurn) {
    const catCount = capabilityCounts.mt5_catalog || 0;
    if (catCount >= rule.warnMt5CatalogChurn) {
      warnings.push({
        code: 'MT5_CATALOG_CHURN',
        count: catCount,
        detail: `重复查询 mt5_catalog 达 ${catCount} 次（阈值 ${rule.warnMt5CatalogChurn}）`,
      });
    }
  }

  // 17. Live autonomous supervision: ad-hoc factor/signal study bypass vs sesame/auto-factor-mining
  if (rule.checkAdHocFactorBypass) {
    const studyWrites = calls.filter(c => {
      if (c.name !== 'write') return false;
      const args = getArgsText(c);
      return /"path"\s*:\s*"[^"]*(?:study|analyze|factor|signal|backtest)[^"]*\.py"/i.test(args);
    });
    const usedFactorPlugin = hasPlugin('sesame/auto-factor-mining');
    if (studyWrites.length >= 3 && !usedFactorPlugin) {
      warnings.push({
        code: 'AD_HOC_STUDY_BYPASS_FACTOR_PLUGIN',
        studyScriptCount: studyWrites.length,
        detail: `用 write+bash 编写了 ${studyWrites.length} 个独立 Python 分析/研究脚本，但全程 0 次加载/调用 sesame/auto-factor-mining（可形式化的跨品种/指标信号规律应沉淀进 auto-factor-mining 或 strategy-development）`,
      });
    } else if (usedFactorPlugin) {
      passedChecks.push(`已使用专属插件 sesame/auto-factor-mining (${pluginCounts['sesame/auto-factor-mining'] || 0} 次调用)`);
    }
  }

  // 18. Live autonomous supervision: single-symbol idle polling streaks
  if (rule.checkIdlePollingStreak && Array.isArray(turnToolGroups)) {
    const IDLE_ONLY_TOOLS = new Set(['trade_account', 'trade_status', 'ultra_status', 'ultra_wait', 'workflow_status']);
    let streak = 0;
    let maxStreak = 0;
    let streakCount = 0;
    const streaks = [];
    for (let i = 0; i < turnToolGroups.length; i++) {
      const grp = turnToolGroups[i];
      if (grp.length === 0) continue;
      const hasWait = grp.includes('ultra_wait');
      const allIdle = grp.every(t => IDLE_ONLY_TOOLS.has(t));
      if (hasWait && allIdle) {
        streak++;
        if (streak > maxStreak) maxStreak = streak;
      } else {
        if (streak >= rule.checkIdlePollingStreak) {
          streakCount++;
          streaks.push({ endTurn: i, length: streak });
        }
        streak = 0;
      }
    }
    if (streak >= rule.checkIdlePollingStreak) {
      streakCount++;
      streaks.push({ endTurn: turnToolGroups.length, length: streak });
    }
    if (streakCount > 0) {
      warnings.push({
        code: 'IDLE_POLLING_STREAK',
        maxStreak,
        streakCount,
        streaks,
        detail: `检测到 ${streakCount} 段连续空转等待（最长连续 ${maxStreak} 轮只查账户/状态 + ultra_wait，未推进其他标的筛查或休市品种量化研发）`,
      });
    } else {
      passedChecks.push(`无连续 >=${rule.checkIdlePollingStreak} 轮空转等待（最长连续 ${maxStreak} 轮）`);
    }
  }

  // 19. Behavior-vs-design drift in final assistant text (3-mode switch or retired plugin leak)
  if (typeof finalText === 'string' && finalText.trim()) {
    const switchDrift = finalText.match(/模拟\s*\/\s*含实盘|三态开关|仅模拟盘|弹窗授权/g);
    if (switchDrift?.length) {
      failures.push({
        code: 'TEXT_SWITCH_3MODE_DRIFT',
        hits: [...new Set(switchDrift)],
        detail: `回复文案出现已废止的开关/授权旧话术漂移: ${[...new Set(switchDrift)].join(', ')}`,
      });
    }
    const textRetired = RETIRED_PATTERNS.filter(p => finalText.includes(p));
    if (textRetired.length) {
      failures.push({
        code: 'TEXT_RETIRED_PLUGIN_DRIFT',
        hits: textRetired,
        detail: `回复文案泄露已退役插件/旧入口名称: ${textRetired.join(', ')}`,
      });
    }
  }

  // 20. Design-purpose drift: web-sources used instead of news-stream for market news
  if (effectiveScenario === 'market_news_research' && hasPlugin('sesame/web-sources') && !hasPlugin('sesame/news-stream')) {
    failures.push({
      code: 'DESIGN_DRIFT_WEB_FOR_NEWS',
      detail: `市场/盘中快讯场景偏离设计用途：使用了 sesame/web-sources 而未用 sesame/news-stream`,
    });
  }

  // 21. Declarative workflow `uses` / `uses_any` compliance audit (when workflow definitions are supplied)
  const workflowAudits = [];
  for (const def of workflowDefinitions ?? []) {
    const wfAudit = auditWorkflowDefinition(def, calls, { activeConditions });
    workflowAudits.push(wfAudit);
    for (const skipped of wfAudit.conditionalSkipped) {
      if (skipped.triggeredWithoutCondition.length > 0) {
        warnings.push({
          code: 'WORKFLOW_CONDITIONAL_STEP_TRIGGERED',
          workflow: wfAudit.workflow,
          step: skipped.step,
          when: skipped.when,
          tools: skipped.triggeredWithoutCondition,
          detail: `工作流 ${wfAudit.workflow} 条件步骤 ${skipped.step} (when:${skipped.when}) 未开启条件却调用了 [${skipped.triggeredWithoutCondition.join(', ')}]`,
        });
      }
    }
  }

  const status = failures.length > 0 ? 'FAIL' : (warnings.length > 0 ? 'WARN' : 'PASS');
  return {
    label: label || effectiveScenario,
    scenarioType: effectiveScenario,
    scenarioTitle: rule.title,
    owningPlugin: rule.owningPlugin,
    workflowRef: rule.workflowRef ?? null,
    source,
    status,
    totalToolCalls: calls.length,
    ...(traceDigestCount !== null ? { traceDigestCount } : {}),
    loadedPlugins: [...loadedPlugins],
    pluginCounts,
    passedCount: passedChecks.length,
    warningCount: warnings.length,
    failureCount: failures.length,
    passedChecks,
    warnings,
    failures,
    ...(workflowAudits.length ? { workflowAudits } : {}),
  };
}

export async function auditEvalReport(report, options = {}) {
  const results = [];
  const wsDir = report.wsDir;

  for (const c of report.cases ?? []) {
    const childIds = [];
    for (const t of (c.turns ?? [c])) {
      for (const st of t.telemetry?.subagentTools ?? []) {
        if (st.childSessionId) childIds.push(st.childSessionId);
      }
    }
    const lossless = await loadLosslessCallsForConversation(wsDir, c.conversationId, childIds);

    if (Array.isArray(c.turns)) {
      for (let idx = 0; idx < c.turns.length; idx++) {
        const t = c.turns[idx];
        const scenario = inferScenarioType(c.caseId, t.label);
        const fallbackCalls = [...(t.telemetry?.mainTools ?? []), ...(t.telemetry?.subagentTools ?? [])];
        const hasRealFallbackArgs = fallbackCalls.some(x => x.argsPreview && x.argsPreview !== '{}');
        let calls = fallbackCalls;
        let turnToolGroups = null;
        let source = 'telemetry';
        if (!hasRealFallbackArgs && lossless?.userSegments?.[idx]) {
          const seg = lossless.userSegments.find(s => t.prompt && s.promptText.includes(t.prompt.slice(0, 18)))
            ?? lossless.userSegments[idx];
          calls = [...seg.calls, ...(idx === 0 ? lossless.subCalls : [])];
          turnToolGroups = seg.turnToolGroups;
          source = 'pi-jsonl';
        }
        const audit = auditCalls(scenario, calls, {
          turnToolGroups,
          label: `${c.caseId}/${t.label}`,
          source,
          workflowDefinitions: options.workflowDefinitions ?? [],
          finalText: t.telemetry?.finalText ?? '',
        });
        t.pluginCompliance = audit;
        results.push(audit);
      }
    } else {
      const scenario = inferScenarioType(c.caseId);
      const fallbackCalls = [...(c.telemetry?.mainTools ?? []), ...(c.telemetry?.subagentTools ?? [])];
      const hasRealFallbackArgs = fallbackCalls.some(x => x.argsPreview && x.argsPreview !== '{}');
      let calls = fallbackCalls;
      let turnToolGroups = null;
      let source = 'telemetry';
      if (!hasRealFallbackArgs && lossless) {
        calls = [...lossless.allCalls, ...lossless.subCalls];
        turnToolGroups = lossless.turnToolGroups;
        source = 'pi-jsonl';
      }
      const audit = auditCalls(scenario, calls, {
        turnToolGroups,
        label: c.caseId,
        source,
        workflowDefinitions: options.workflowDefinitions ?? [],
        finalText: c.telemetry?.finalText ?? c.mcpResultText ?? '',
      });
      c.pluginCompliance = audit;
      results.push(audit);
    }
  }
  const summary = {
    totalChecked: results.length,
    pass: results.filter(r => r.status === 'PASS').length,
    warn: results.filter(r => r.status === 'WARN').length,
    fail: results.filter(r => r.status === 'FAIL').length,
    results,
  };
  report.pluginComplianceSummary = summary;
  return summary;
}

export async function auditPiJsonl(jsonlPath, scenarioType = 'live_autonomous', options = {}) {
  const parsed = await parsePiJsonl(jsonlPath);
  return auditCalls(scenarioType, parsed.allCalls, {
    turnToolGroups: parsed.turnToolGroups,
    label: options.label || basename(jsonlPath),
    source: 'pi-jsonl',
    workflowDefinitions: options.workflowDefinitions ?? [],
    activeConditions: options.activeConditions ?? {},
    traceDigestCount: options.traceDigestCount ?? null,
  });
}

export function formatComplianceMarkdown(title, audits) {
  const lines = [`## ${title}`, '', '| 场景 / 用例 | 结论 | 来源 | 工具数 | 已加载可选插件 | 违规 / 告警摘要 |', '| --- | :---: | --- | ---: | --- | --- |'];
  for (const a of audits) {
    const icon = a.status === 'PASS' ? 'PASS' : (a.status === 'WARN' ? 'WARN' : 'FAIL');
    const issues = [
      ...a.failures.map(f => `[FAIL] ${f.code}: ${f.detail}`),
      ...a.warnings.map(w => `[WARN] ${w.code}: ${w.detail}`),
    ];
    lines.push(`| \`${a.label}\` (${a.scenarioTitle}) | **${icon}** | ${a.source} | ${a.totalToolCalls} | ${a.loadedPlugins.join(', ') || '-'} | ${issues.join('；') || '全部合规'} |`);
  }
  return lines.join('\n');
}
