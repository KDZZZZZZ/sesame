// SPDX-License-Identifier: GPL-3.0-only
import { envelope, publish } from './scripts/runtime.mjs';
import { analyze as stockScreening } from './scripts/stock-screening.mjs';
import { analyze as breakout } from './scripts/breakout.mjs';
import { analyze as movingAverage } from './scripts/moving-average.mjs';
import { analyze as trendPullback } from './scripts/trend-pullback.mjs';
import { analyze as seasonality } from './scripts/seasonality.mjs';

const methods = [
  ['abu_stock_screening_analyze', stockScreening, './scripts/stock-screening.mjs', '股票筛选基线'],
  ['abu_breakout_analyze', breakout, './scripts/breakout.mjs', '突破信号基线'],
  ['abu_moving_average_analyze', movingAverage, './scripts/moving-average.mjs', '均线信号基线'],
  ['abu_trend_pullback_analyze', trendPullback, './scripts/trend-pullback.mjs', '趋势回撤基线'],
  ['abu_seasonality_analyze', seasonality, './scripts/seasonality.mjs', '日历效应基线'],
];

export function createCapabilities(host) {
  return methods.map(([name, analyze, modulePath, title]) => ({
    name,
    execute({ input }, signal) {
      if (signal?.aborted) throw new Error('Research cancelled');
      const result = envelope(input, analyze, new URL(modulePath, import.meta.url));
      return publish(host, input, result, 'sesame/abu-signals', title);
    },
  }));
}
