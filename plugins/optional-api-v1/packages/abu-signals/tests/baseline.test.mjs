// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { envelope } from '../scripts/runtime.mjs';
import { analyze as stockScreening } from '../scripts/stock-screening.mjs';
import { analyze as breakout } from '../scripts/breakout.mjs';
import { analyze as movingAverage } from '../scripts/moving-average.mjs';
import { analyze as trendPullback } from '../scripts/trend-pullback.mjs';
import { analyze as seasonality } from '../scripts/seasonality.mjs';

describe('stock-screening', () => {
  const bar = (i, close, availableMinute = i) => ({ time: `2026-10-13T1${i}:00:00.000Z`, available_at: `2026-10-13T1${availableMinute}:01:00.000Z`, open: close, high: close + 1, low: close - 1, close, volume: 1000 });
  const inst = (id, closes) => ({ id, bars: closes.map((c, i) => bar(i, c)) });
  const base = instruments => ({ schema_version: 1, source: { id: 'screen-test', kind: 'synthetic' }, as_of: '2026-10-13T16:30:00.000Z', parameters: { momentum_window: 3, trend_window: 4, efficiency_window: 4, price_window: 4, top_n: 2 }, instruments });

  test('ranks bounded universe by transparent features', () => {
    const result = stockScreening(base([inst('UP', [100, 101, 102, 104, 107]), inst('DOWN', [50, 49, 48, 47, 46]), inst('CHOP', [20, 22, 19, 23, 21])]));
    assert.equal(result.observations.universe_size, 3);
    assert.equal(result.observations.top[0].id, 'UP');
    assert.equal(result.observations.top.length, 2);
    assert.ok(result.observations.top[0].metrics.momentum > 0);
  });

  test('rejects duplicate ids and future rows', () => {
    assert.throws(() => stockScreening(base([inst('A', [10, 11, 12, 13]), inst('A', [10, 11, 12, 13])])), /unique/);
    assert.throws(() => stockScreening({ ...base([inst('A', [10, 11, 12, 13]), inst('B', [10, 11, 12, 13])]), as_of: '2026-10-13T09:00:00.000Z' }), /not available/);
  });

  test('delayed availability is preserved in screen rows', () => {
    const delayed = { id: 'LATE', bars: [bar(0, 100), bar(1, 101), bar(2, 102, 4), bar(3, 103), bar(4, 104)] };
    const result = stockScreening(base([delayed, inst('NOW', [100, 100, 100, 100, 100])]));
    const late = result.observations.all.find(item => item.id === 'LATE');
    assert.equal(late.available_at, '2026-10-13T14:01:00.000Z');
  });

  test('ties use average rank and insufficient history is not selected', () => {
    const short = { id: 'SHORT', bars: [bar(2, 10), bar(3, 11), bar(4, 12)] };
    const result = stockScreening(base([inst('A', [10, 11, 12, 13, 14]), inst('B', [10, 11, 12, 13, 14]), short]));
    assert.deepEqual(result.observations.top.map(item => item.id), ['A', 'B']);
    assert.equal(result.observations.top[0].ranks.momentum, 1.5);
    assert.equal(result.observations.all.find(item => item.id === 'SHORT').status, 'insufficient_history');
  });

  test('rejects cross-sectional screens with different latest bar times', () => {
    const late = { id: 'LATE', bars: [bar(1, 10), bar(2, 11), bar(3, 12), bar(4, 13)] };
    assert.throws(() => stockScreening(base([inst('A', [10, 11, 12, 13]), late])), /latest bar times/);
  });
});

describe('breakout', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/breakout.json', import.meta.url), 'utf8'));

  test('detects prior-window close breakout with next-interval availability', () => {
    const result = breakout(load());
    assert.equal(result.observations.latest.signal, 'prior_high_close_breakout');
    assert.equal(result.observations.latest.earliest_action_available_at, '2026-01-07T00:05:00.000Z');
    assert.equal(result.observations.latest.lookback_high, 106);
  });

  test('rejects unavailable future bars', () => {
    const input = load();
    input.bars.at(-1).available_at = '2026-01-12T02:00:00.000Z';
    assert.throws(() => breakout(input), /observation is not available/);
  });

  test('signal availability waits for delayed prior-window data', () => {
    const input = load();
    input.bars[3].available_at = '2026-01-07T00:30:00.000Z';
    const latest = breakout(input).observations.latest;
    assert.equal(latest.signal, 'prior_high_close_breakout');
    assert.equal(latest.earliest_action_available_at, '2026-01-07T00:30:00.000Z');
  });

  test('prefix observations are stable before the added bar', () => {
    const input = load();
    const prefix = { ...input, bars: input.bars.slice(0, -1), as_of: '2026-01-06T01:00:00.000Z' };
    assert.deepEqual(breakout(prefix).observations.series, breakout(input).observations.series.slice(0, -1));
  });

  test('envelope marks editable research baseline', () => {
    const output = envelope(load(), breakout, new URL('../scripts/breakout.mjs', import.meta.url));
    assert.equal(output.baseline, true);
    assert.match(output.guidance, /基线/);
  });
});

describe('moving-average', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/moving-average.json', import.meta.url), 'utf8'));

  test('reports finite dual moving averages and a bullish cross', () => {
    const result = movingAverage(load());
    assert.equal(result.parameters.fast_window, 2);
    assert.equal(result.observations.latest.signal, 'fast_crossed_above_slow');
    assert.equal(Number.isFinite(result.observations.latest.spread), true);
  });

  test('rejects invalid fast/slow window relationship', () => {
    const input = load();
    input.parameters.fast_window = 4;
    input.parameters.slow_window = 4;
    assert.throws(() => movingAverage(input), /fast_window must be less/);
  });

  test('cross availability waits for delayed source window data', () => {
    const input = load();
    input.bars[1].available_at = '2026-01-06T00:30:00.000Z';
    const latest = movingAverage(input).observations.latest;
    assert.equal(latest.signal, 'fast_crossed_above_slow');
    assert.equal(latest.earliest_action_available_at, '2026-01-06T00:30:00.000Z');
  });

  test('prefix observations are stable', () => {
    const input = load();
    const prefix = { ...input, bars: input.bars.slice(0, -1), as_of: '2026-01-05T01:00:00.000Z' };
    assert.deepEqual(movingAverage(prefix).observations.series, movingAverage(input).observations.series.slice(0, -1));
  });
});

describe('trend-pullback', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/trend-pullback.json', import.meta.url), 'utf8'));

  test('labels an uptrend pullback rebound from visible bars only', () => {
    const result = trendPullback(load());
    assert.match(result.observations.latest.signal, /^trend_pullback_rebound/);
    assert.equal(result.observations.latest.earliest_action_available_at, '2026-01-09T00:05:00.000Z');
    assert.ok(result.observations.latest.trend_return > 0);
  });

  test('rejects unknown parameters', () => {
    const input = load();
    input.parameters.future_peek = true;
    assert.throws(() => trendPullback(input), /Unknown parameter/);
  });

  test('pullback signal availability waits for delayed trend-window data', () => {
    const input = load();
    input.bars[3].available_at = '2026-01-09T00:30:00.000Z';
    const latest = trendPullback(input).observations.latest;
    assert.match(latest.signal, /^trend_pullback_rebound/);
    assert.equal(latest.earliest_action_available_at, '2026-01-09T00:30:00.000Z');
  });

  test('prefix observations are stable', () => {
    const input = load();
    const prefix = { ...input, bars: input.bars.slice(0, -1), as_of: '2026-01-08T01:00:00.000Z' };
    assert.deepEqual(trendPullback(prefix).observations.series, trendPullback(input).observations.series.slice(0, -1));
  });
});

describe('seasonality', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/seasonality.json', import.meta.url), 'utf8'));

  test('uses only prior completed UTC weekday return samples', () => {
    const result = seasonality(load());
    assert.equal(result.observations.latest.utc_weekday, 'Thu');
    assert.equal(result.observations.latest.sample_count, 2);
    assert.equal(result.observations.latest.signal, 'positive_prior_utc_weekday_edge');
  });

  test('does not include the current bar future return in its own weekday sample', () => {
    const input = load();
    input.bars.push({ time: '2026-01-16T00:00:00.000Z', available_at: '2026-01-16T00:05:00.000Z', open: 104, high: 105, low: 80, close: 82, volume: 1000 });
    input.as_of = '2026-01-16T01:00:00.000Z';
    const latestBeforeFriday = seasonality(load()).observations.latest;
    assert.equal(latestBeforeFriday.sample_count, 2);
    assert.equal(seasonality(input).observations.series.at(-2).sample_count, latestBeforeFriday.sample_count);
  });

  test('weekday signal availability waits for delayed prior completed pair', () => {
    const input = load();
    input.bars[3].available_at = '2026-01-15T00:30:00.000Z';
    const latest = seasonality(input).observations.latest;
    assert.equal(latest.signal, 'positive_prior_utc_weekday_edge');
    assert.equal(latest.earliest_action_available_at, '2026-01-15T00:30:00.000Z');
  });

  test('rejects noncanonical timestamps', () => {
    const input = load();
    input.bars[0].time = '2026-01-01';
    assert.throws(() => seasonality(input), /canonical UTC timestamp/);
  });
});
