// SPDX-License-Identifier: GPL-3.0-only
import { envelope, publish } from './scripts/runtime.mjs';
import { analyze as indicators } from './scripts/indicators.mjs';
import { analyze as trend } from './scripts/trend.mjs';
import { analyze as priceStructure } from './scripts/price-structure.mjs';
import { analyze as volatility } from './scripts/volatility.mjs';
import { analyze as similarity } from './scripts/similarity.mjs';

const methods = [
  ['abu_indicators_analyze', indicators, './scripts/indicators.mjs', '技术指标基线'],
  ['abu_trend_analyze', trend, './scripts/trend.mjs', '趋势分析基线'],
  ['abu_price_structure_analyze', priceStructure, './scripts/price-structure.mjs', '价格结构基线'],
  ['abu_volatility_analyze', volatility, './scripts/volatility.mjs', '波动与跳空基线'],
  ['abu_similarity_analyze', similarity, './scripts/similarity.mjs', '市场相似性基线'],
];

export function createCapabilities(host) {
  return methods.map(([name, analyze, modulePath, title]) => ({
    name,
    execute({ input }, signal) {
      if (signal?.aborted) throw new Error('Research cancelled');
      const result = envelope(input, analyze, new URL(modulePath, import.meta.url));
      return publish(host, input, result, 'sesame/abu-market', title);
    },
  }));
}
