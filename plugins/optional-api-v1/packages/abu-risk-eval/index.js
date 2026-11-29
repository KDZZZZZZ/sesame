// SPDX-License-Identifier: GPL-3.0-only
import { envelope, publish } from './scripts/runtime.mjs';
import { analyze as positionSizing } from './scripts/position-sizing.mjs';
import { analyze as exitRules } from './scripts/exit-rules.mjs';
import { analyze as tradeMetrics } from './scripts/trade-metrics.mjs';
import { analyze as audit } from './scripts/audit.mjs';
import { analyze as parameterSearch } from './scripts/parameter-search.mjs';

const methods = [
  ['abu_position_sizing_analyze', positionSizing, './scripts/position-sizing.mjs', '仓位计算基线'],
  ['abu_exit_rules_analyze', exitRules, './scripts/exit-rules.mjs', '退出规则基线'],
  ['abu_trade_metrics_analyze', tradeMetrics, './scripts/trade-metrics.mjs', '交易结果诊断 / 绩效'],
  ['abu_trade_results_audit', audit, './scripts/audit.mjs', '交易结果诊断 / 逐笔审计'],
  ['abu_parameter_search_analyze', parameterSearch, './scripts/parameter-search.mjs', '参数实验基线'],
];

export function createCapabilities(host) {
  return methods.map(([name, analyze, modulePath, title]) => ({
    name,
    execute({ input }, signal) {
      if (signal?.aborted) throw new Error('Research cancelled');
      const result = envelope(input, analyze, new URL(modulePath, import.meta.url));
      return publish(host, input, result, 'sesame/abu-risk-eval', title);
    },
  }));
}
