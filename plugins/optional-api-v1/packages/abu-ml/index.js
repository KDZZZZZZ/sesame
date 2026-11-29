// SPDX-License-Identifier: GPL-3.0-only
import { envelope, publish } from './scripts/runtime.mjs';
import { analyze as mlFeatures } from './scripts/ml-features.mjs';
import { analyze as modelLab } from './scripts/model-lab.mjs';
import { analyze as tradeJudges } from './scripts/trade-judges.mjs';

const methods = [
  ['abu_ml_features_analyze', mlFeatures, './scripts/ml-features.mjs', '交易特征基线'],
  ['abu_model_lab_analyze', modelLab, './scripts/model-lab.mjs', '轻量模型基线'],
  ['abu_trade_judges_analyze', tradeJudges, './scripts/trade-judges.mjs', '历史交易裁判基线'],
];

export function createCapabilities(host) {
  return methods.map(([name, analyze, modulePath, title]) => ({
    name,
    execute({ input }, signal) {
      if (signal?.aborted) throw new Error('Research cancelled');
      const result = envelope(input, analyze, new URL(modulePath, import.meta.url));
      return publish(host, input, result, 'sesame/abu-ml', title);
    },
  }));
}
