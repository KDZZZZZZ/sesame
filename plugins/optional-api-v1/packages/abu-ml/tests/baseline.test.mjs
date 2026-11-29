// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { envelope } from '../scripts/runtime.mjs';
import { analyze as mlFeatures } from '../scripts/ml-features.mjs';
import { analyze as modelLab } from '../scripts/model-lab.mjs';
import { analyze as tradeJudges } from '../scripts/trade-judges.mjs';

describe('ml-features', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/ml-features.json', import.meta.url), 'utf8'));

  test('generates prior-visible features', () => {
    const out = envelope(fixture, mlFeatures, new URL('../scripts/ml-features.mjs', import.meta.url));
    const row = out.observations[0];
    assert.equal(row.source_until, '2026-01-09T20:01:00.000Z');
    assert.equal(row.close, 110);
    assert.ok(row.close_regression_slope > 0);
    assert.ok(row.atr > 0);
  });

  test('does not use a bar whose available_at is after decision time', () => {
    const input = structuredClone(fixture);
    input.decision_times = ['2026-01-09T20:00:30.000Z'];
    const out = mlFeatures(input);
    assert.equal(out.observations[0].source_until, '2026-01-08T20:01:00.000Z');
  });

  test('requires the extra visible bar for TR and rejects a partially warmed query batch', () => {
    const input = structuredClone(fixture);
    input.decision_times = [input.bars[3].available_at];
    const row = mlFeatures(input).observations[0];
    assert.equal(row.atr, (4 + 4 + 6) / 3);
    input.decision_times.push(input.bars[2].available_at);
    assert.throws(() => mlFeatures(input), /Not enough prior visible bars/);
  });

  test('source_until records latest availability among all used rows', () => {
    const input = structuredClone(fixture);
    input.bars[3].available_at = '2026-01-09T20:30:00.000Z';
    const out = mlFeatures(input);
    assert.equal(out.observations[0].source_until, '2026-01-09T20:30:00.000Z');
  });

  test('rejects future bar availability at runtime validation', () => {
    const bad = structuredClone(fixture);
    bad.bars[5].available_at = '2026-01-11T00:00:00.000Z';
    assert.throws(() => mlFeatures(bad), /not available at as_of/);
  });
});

describe('model-lab', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/model-lab.json', import.meta.url), 'utf8'));

  test('fits train-only scaler and evaluates chronological rows', () => {
    const out = envelope(fixture, modelLab, new URL('../scripts/model-lab.mjs', import.meta.url));
    assert.equal(out.observations.train_rows, 3);
    assert.equal(out.observations.eval_rows, 2);
    assert.equal(out.observations.chronological_eval.predictions.length, 2);
    assert.ok(Number.isFinite(out.observations.chronological_eval.mse));
  });

  test('rejects evaluation rows interleaved before training rows', () => {
    const bad = structuredClone(fixture);
    bad.rows[1].split = 'eval';
    assert.throws(() => modelLab(bad), /chronologically after training/);
  });

  test('rejects training labels unavailable before first eval decision', () => {
    const bad = structuredClone(fixture);
    bad.rows[2].label_available_at = '2026-01-06T16:00:00.000Z';
    assert.throws(() => modelLab(bad), /training labels/);
  });

  test('rejects features unavailable at row decision time', () => {
    const bad = structuredClone(fixture);
    bad.rows[3].available_at = '2026-01-06T15:00:01.000Z';
    assert.throws(() => modelLab(bad), /feature available_at/);
  });

  test('rejects excessive synchronous training budget', () => {
    const bad = structuredClone(fixture);
    bad.parameters.iterations = 10000;
    bad.rows = [];
    for (let i = 0; i < 200; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const hour = String(Math.floor(i / 28)).padStart(2, '0');
      bad.rows.push({
        time: `2026-01-${day}T${hour}:00:00.000Z`,
        available_at: `2026-01-${day}T${hour}:00:00.000Z`,
        label_available_at: '2026-01-29T00:00:00.000Z',
        split: 'train',
        features: { momentum: i / 100, volatility: 0.2 + i / 1000 },
        label: i / 1000,
      });
    }
    bad.rows.push({
      time: '2026-02-01T00:00:00.000Z',
      available_at: '2026-02-01T00:00:00.000Z',
      label_available_at: '2026-02-02T00:00:00.000Z',
      split: 'eval',
      features: { momentum: 0.5, volatility: 0.3 },
      label: 0.01,
    });
    bad.as_of = '2026-02-03T00:00:00.000Z';
    assert.throws(() => modelLab(bad), /Training budget/);
  });
});

describe('trade-judges', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/trade-judges.json', import.meta.url), 'utf8'));

  test('scores with transparent nearest neighbors', () => {
    const out = envelope(fixture, tradeJudges, new URL('../scripts/trade-judges.mjs', import.meta.url));
    assert.equal(out.observations.neighbors.length, 3);
    assert.equal(out.observations.decision_hint, 'favorable_baseline_neighbor_vote');
    assert.ok(out.limitations.some(x => x.includes('not equivalent')));
  });

  test('rejects completed trade outcome that is not known before query', () => {
    const bad = structuredClone(fixture);
    bad.completed_trades[0].outcome_available_at = '2026-01-09T16:00:00.000Z';
    assert.throws(() => tradeJudges(bad), /known before query/);
  });

  test('rejects query features unavailable at query time', () => {
    const bad = structuredClone(fixture);
    bad.query.available_at = '2026-01-09T15:00:01.000Z';
    assert.throws(() => tradeJudges(bad), /query.available_at/);
  });

  test('rejects zero distance floor to avoid infinite exact-match weights', () => {
    const bad = structuredClone(fixture);
    bad.parameters.distance_floor = 0;
    assert.throws(() => tradeJudges(bad), /distance_floor/);
  });
});
