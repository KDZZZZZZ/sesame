// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { analyze as indicators } from '../scripts/indicators.mjs';
import { analyze as trend } from '../scripts/trend.mjs';
import { analyze as priceStructure } from '../scripts/price-structure.mjs';
import { analyze as volatility } from '../scripts/volatility.mjs';
import { analyze as similarity } from '../scripts/similarity.mjs';

describe('indicators', () => {
  const bar = (i, close, availableMinute = i) => ({
    time: `2026-10-13T1${i}:00:00.000Z`,
    available_at: `2026-10-13T1${availableMinute}:01:00.000Z`,
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000 + i,
  });

  function input(bars) {
    return {
      schema_version: 1,
      source: { id: 'test-indicators', kind: 'synthetic' },
      as_of: '2026-10-13T16:30:00.000Z',
      parameters: { sma_window: 3, ema_span: 3, macd_fast: 3, macd_slow: 6, macd_signal: 3, rsi_window: 3, bollinger_window: 3, atr_window: 3 },
      bars,
    };
  }

  test('computes focused indicator baseline with null warmup', () => {
    const result = indicators(input([bar(0, 100), bar(1, 102), bar(2, 104), bar(3, 103), bar(4, 106), bar(5, 108)]));
    assert.equal(result.parameters.sma_window, 3);
    assert.equal(result.observations.series[0].sma, null);
    assert.equal(result.observations.series[2].sma, 102);
    assert.equal(result.observations.latest.close, 108);
    assert.ok(result.observations.latest.macd.line > 0);
    assert.ok(result.observations.latest.rsi > 50);
  });

  test('RSI uses window changes from window plus one closes', () => {
    const result = indicators(input([bar(0, 100), bar(1, 102), bar(2, 101), bar(3, 103), bar(4, 103)]));
    assert.equal(result.observations.series[2].rsi, null);
    assert.equal(result.observations.series[3].rsi, 80);
  });

  test('rejects invalid and future input', () => {
    assert.throws(() => indicators(input([bar(0, 100), { ...bar(1, 101), close: Number.NaN }])), /finite/);
    assert.throws(() => indicators({ ...input([bar(0, 100)]), as_of: '2026-10-13T09:30:00.000Z' }), /not available/);
  });

  test('prefix values are stable and delayed availability is explicit', () => {
    const rows = [bar(0, 100), bar(1, 101), bar(2, 102, 4), bar(3, 103), bar(4, 104)];
    const prefix = indicators({ ...input(rows.slice(0, 3)), as_of: '2026-10-13T14:30:00.000Z' });
    const full = indicators(input(rows));
    assert.deepEqual(prefix.observations.series, full.observations.series.slice(0, 3));
    assert.equal(prefix.observations.latest.available_at, '2026-10-13T14:01:00.000Z');
  });
});

describe('trend', () => {
  const bar = (i, close, availableMinute = i) => ({
    time: `2026-10-13T1${i}:00:00.000Z`,
    available_at: `2026-10-13T1${availableMinute}:01:00.000Z`,
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000,
  });
  const base = rows => ({ schema_version: 1, source: { id: 'trend-test', kind: 'synthetic' }, as_of: '2026-10-13T16:30:00.000Z', parameters: { window: 4 }, bars: rows });

  test('computes rolling trend features', () => {
    const result = trend(base([bar(0, 100), bar(1, 102), bar(2, 104), bar(3, 106), bar(4, 108)]));
    assert.equal(result.observations.series[2].slope, null);
    assert.equal(result.observations.series[3].slope, 2);
    assert.ok(result.observations.latest.normalized_slope > 0);
    assert.equal(result.observations.latest.path_efficiency, 1);
  });

  test('rejects invalid parameters and future rows', () => {
    assert.throws(() => trend({ ...base([bar(0, 100), bar(1, 101)]), parameters: { window: 2 } }), /window/);
    assert.throws(() => trend({ ...base([bar(0, 100)]), as_of: '2026-10-13T09:00:00.000Z' }), /not available/);
  });

  test('prefix output remains stable with delayed availability marked', () => {
    const rows = [bar(0, 100), bar(1, 101), bar(2, 102, 4), bar(3, 103), bar(4, 104)];
    const prefix = trend({ ...base(rows.slice(0, 4)), as_of: '2026-10-13T14:30:00.000Z' });
    const full = trend(base(rows));
    assert.deepEqual(prefix.observations.series, full.observations.series.slice(0, 4));
    assert.equal(prefix.observations.latest.available_at, '2026-10-13T14:01:00.000Z');
  });
});

describe('price-structure', () => {
  const bar = (i, high, low, close, availableMinute = i) => ({ time: `2026-10-13T1${i}:00:00.000Z`, available_at: `2026-10-13T1${availableMinute}:01:00.000Z`, open: close, high, low, close, volume: 1000 });
  const base = rows => ({ schema_version: 1, source: { id: 'structure-test', kind: 'synthetic' }, as_of: '2026-10-13T16:30:00.000Z', parameters: { left: 1, right: 1 }, bars: rows });

  test('finds delayed confirmed pivots and levels', () => {
    const result = priceStructure(base([bar(0, 101, 99, 100), bar(1, 105, 100, 104), bar(2, 104, 98, 99), bar(3, 106, 99, 105), bar(4, 105, 97, 98)]));
    assert.equal(result.observations.pivots.length, 3);
    assert.equal(result.observations.pivots[0].side, 'resistance');
    assert.equal(result.observations.pivots[0].confirmed_at, '2026-10-13T12:01:00.000Z');
    assert.ok(result.observations.levels.length >= 2);
    assert.ok(result.observations.golden_levels.levels.length === 5);
  });

  test('rejects bad bars and bounded parameters', () => {
    assert.throws(() => priceStructure({ ...base([bar(0, 101, 99, 100)]), parameters: { left: 0, right: 1 } }), /left/);
    assert.throws(() => priceStructure(base([bar(0, 99, 101, 100)])), /invalid OHLC/);
  });

  test('prefix excludes unconfirmed future pivots and delayed data is visible', () => {
    const rows = [bar(0, 101, 99, 100), bar(1, 105, 100, 104), bar(2, 104, 98, 99, 4), bar(3, 106, 99, 105), bar(4, 105, 97, 98)];
    const prefix = priceStructure({ ...base(rows.slice(0, 3)), as_of: '2026-10-13T14:30:00.000Z' });
    const full = priceStructure(base(rows));
    const fullVisible = full.observations.pivots.filter(p => p.time <= rows[1].time);
    assert.deepEqual(prefix.observations.pivots, fullVisible);
    assert.equal(prefix.observations.pivots[0].confirmed_at, '2026-10-13T14:01:00.000Z');
  });
});

describe('volatility', () => {
  const bar = (i, open, close, availableMinute = i) => ({ time: `2026-10-13T1${i}:00:00.000Z`, available_at: `2026-10-13T1${availableMinute}:01:00.000Z`, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 1000 + i });
  const base = rows => ({ schema_version: 1, source: { id: 'vol-test', kind: 'synthetic' }, as_of: '2026-10-13T16:30:00.000Z', parameters: { return_window: 3, atr_window: 3, gap_threshold_pct: 0.02 }, bars: rows });

  test('computes volatility, ATR, gap and VWAP', () => {
    const result = volatility(base([bar(0, 100, 100), bar(1, 101, 102), bar(2, 105, 104), bar(3, 104, 103), bar(4, 103, 106)]));
    assert.equal(result.observations.series[2].rolling_return_std, null);
    assert.ok(result.observations.latest.rolling_return_std > 0);
    assert.ok(result.observations.latest.atr > 0);
    assert.ok(result.observations.gaps.length >= 1);
    assert.ok(result.observations.latest.cumulative_vwap > 0);
  });

  test('rejects invalid values and future data', () => {
    assert.throws(() => volatility(base([bar(0, 100, 100), { ...bar(1, 101, 102), volume: -1 }])), /volume/);
    assert.throws(() => volatility({ ...base([bar(0, 100, 100)]), as_of: '2026-10-13T09:00:00.000Z' }), /not available/);
  });

  test('prefix values stable and delayed availability explicit', () => {
    const rows = [bar(0, 100, 100), bar(1, 101, 102), bar(2, 102, 104, 4), bar(3, 104, 103), bar(4, 103, 106)];
    const prefix = volatility({ ...base(rows.slice(0, 4)), as_of: '2026-10-13T14:30:00.000Z' });
    const full = volatility(base(rows));
    assert.deepEqual(prefix.observations.series, full.observations.series.slice(0, 4));
    assert.equal(prefix.observations.latest.available_at, '2026-10-13T14:01:00.000Z');
  });
});

describe('similarity', () => {
  const bar = (i, close, availableMinute = i) => ({ time: `2026-10-13T1${i}:00:00.000Z`, available_at: `2026-10-13T1${availableMinute}:01:00.000Z`, open: close, high: close + 1, low: close - 1, close, volume: 1000 });
  const inst = (id, closes, lag = 0) => ({ id, bars: closes.map((c, i) => bar(i + lag, c)) });
  const base = instruments => ({ schema_version: 1, source: { id: 'similarity-test', kind: 'synthetic' }, as_of: '2026-10-13T16:30:00.000Z', parameters: { min_overlap: 3 }, instruments });

  test('computes aligned return similarity', () => {
    const result = similarity(base([inst('AAA', [100, 102, 103, 105]), inst('BBB', [50, 51, 52, 53])]));
    const pair = result.observations.pairs[0];
    assert.equal(pair.overlap, 3);
    assert.equal(pair.status, 'ok');
    assert.ok(pair.pearson > 0);
    assert.equal(pair.sign_agreement, 1);
  });

  test('handles disjoint and constant series explicitly', () => {
    const disjoint = similarity(base([inst('AAA', [100, 101, 102, 103], 0), inst('CCC', [10, 11, 12, 13], 3)]));
    assert.equal(disjoint.observations.pairs[0].status, 'insufficient_overlap');
    const constant = similarity(base([inst('AAA', [100, 101, 102, 103]), inst('FLAT', [10, 10, 10, 10])]));
    assert.equal(constant.observations.pairs[0].status, 'constant_or_degenerate');
    assert.equal(constant.observations.pairs[0].pearson, null);
  });

  test('requires both return endpoints to match when bars have gaps', () => {
    const regular = inst('REG', [100, 101, 102, 103, 104]);
    const missingMiddle = { id: 'GAP', bars: [bar(0, 200), bar(1, 202), bar(3, 206), bar(4, 208)] };
    const result = similarity(base([regular, missingMiddle]));
    assert.equal(result.observations.pairs[0].overlap, 2);
  });

  test('rejects duplicate ids and future rows', () => {
    assert.throws(() => similarity(base([inst('AAA', [10, 11, 12, 13]), inst('AAA', [10, 11, 12, 13])])), /unique/);
    assert.throws(() => similarity({ ...base([inst('AAA', [10, 11, 12, 13]), inst('BBB', [10, 11, 12, 13])]), as_of: '2026-10-13T09:00:00.000Z' }), /not available/);
  });
});
