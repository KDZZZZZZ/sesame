// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { envelope } from '../scripts/runtime.mjs';
import { readPackageDirectory } from '@sesame/plugin-sdk/surface';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createCapabilities } from '../index.js';
import { analyze as positionSizing } from '../scripts/position-sizing.mjs';
import { analyze as exitRules } from '../scripts/exit-rules.mjs';
import { analyze as tradeMetrics } from '../scripts/trade-metrics.mjs';
import { analyze as audit } from '../scripts/audit.mjs';
import { analyze as parameterSearch } from '../scripts/parameter-search.mjs';

describe('position-sizing', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/position-sizing.json', import.meta.url), 'utf8'));

  test('computes ATR risk budget, capped Kelly and price rank without lot conversion', () => {
    const result = positionSizing(load());
    assert.equal(result.observations.account.equity, 100000);
    assert.equal(result.observations.account.currency, 'USD');
    assert.equal(result.observations.account.scenario, 'constant_equity_hypothetical_not_historical_account_trajectory');
    assert.equal(result.observations.latest.sizing_output_unit, 'USD_cash_per_USD_price_point');
    assert.ok(result.observations.latest.cash_per_price_point_estimate > 0);
    assert.equal(result.observations.latest.quantity_estimate, null);
    assert.ok(result.observations.latest.effective_kelly_fraction <= result.observations.latest.capped_kelly_fraction);
    assert.ok(result.observations.latest.price_rank <= 1);
  });

  test('rejects invalid probability inputs', () => {
    const input = load();
    input.parameters.kelly_win_probability = 1.5;
    assert.throws(() => positionSizing(input), /kelly_win_probability/);
  });

  test('initial ATR uses N bar ranges while sizing waits for the price-rank window', () => {
    const series = positionSizing(load()).observations.series;
    assert.equal(series[1].atr, null);
    assert.equal(series[2].atr, (3 + 4 + 4) / 3);
    assert.equal(series[2].status, 'warmup');
    assert.equal(series[2].price_rank, null);
    assert.equal(series[3].status, 'ready');
  });

  test('sizing availability waits for delayed ATR or price-rank window data', () => {
    const input = load();
    input.bars[1].available_at = '2026-01-05T00:30:00.000Z';
    const latest = positionSizing(input).observations.latest;
    assert.equal(latest.used_available_at, '2026-01-05T00:30:00.000Z');
  });

  test('returns undefined risk instead of Infinity when ATR is zero', () => {
    const input = load();
    input.bars = input.bars.map(row => ({ ...row, open: 100, high: 100, low: 100, close: 100 }));
    const latest = positionSizing(input).observations.latest;
    assert.equal(latest.status, 'undefined_price_risk');
    assert.equal(latest.cash_per_price_point_estimate, null);
    assert.equal(latest.quantity_estimate, null);
  });

  test('computes declared quantity only when point value and unit are supplied', () => {
    const input = load();
    input.instrument.quantity_unit = 'CONTRACT';
    input.instrument.point_value = 10;
    const latest = positionSizing(input).observations.latest;
    assert.equal(latest.sizing_output_unit, 'CONTRACT');
    assert.equal(latest.quantity_estimate, latest.cash_per_price_point_estimate / 10);
  });

  test('rejects missing account currency', () => {
    const input = load();
    delete input.account.currency;
    assert.throws(() => positionSizing(input), /account.currency/);
  });

  test('prefix observations are stable', () => {
    const input = load();
    const prefix = { ...input, bars: input.bars.slice(0, -1), as_of: '2026-01-04T01:00:00.000Z' };
    assert.deepEqual(positionSizing(prefix).observations.series, positionSizing(input).observations.series.slice(0, -1));
  });
});

describe('exit-rules', () => {
  const load = () => JSON.parse(readFileSync(new URL('../examples/exit-rules.json', import.meta.url), 'utf8'));

  test('reports ATR exit observations without using pre-entry extrema', () => {
    const result = exitRules(load());
    assert.ok(result.observations.first_exit.exit_reasons.length > 0);
    assert.ok(result.observations.latest.best_high_since_entry < 130);
    assert.equal(result.observations.position.entry_time, '2026-01-02T00:00:00.000Z');
  });

  test('excludes the entry close bar range from post-entry extrema', () => {
    const input = load();
    input.bars[1].high = 150;
    const result = exitRules(input);
    assert.equal(result.observations.position.entry_bar_excluded_from_extrema, true);
    assert.ok(result.observations.latest.best_high_since_entry < 150);
  });

  test('period exit works while ATR is still warming up', () => {
    const input = load();
    input.parameters.atr_window = 10;
    input.parameters.max_holding_bars = 1;
    const firstExit = exitRules(input).observations.first_exit;
    assert.equal(firstExit.atr, null);
    assert.deepEqual(firstExit.exit_reasons, ['max_holding_bars']);
  });

  test('initial ATR includes the first bar range and becomes available after N bars', () => {
    const input = load();
    input.position.entry_time = input.bars[0].time;
    input.position.entry_price = input.bars[0].close;
    input.parameters.atr_window = 3;
    const series = exitRules(input).observations.series;
    assert.equal(series[0].atr, null);
    assert.equal(series[0].status, 'atr_warmup');
    assert.equal(series[1].atr, (41 + 11 + 7) / 3);
    assert.equal(series[1].status, 'ready');
  });

  test('ATR exit availability waits for delayed warmup history', () => {
    const input = load();
    input.parameters.stop_win_atr = 0.1;
    input.parameters.max_holding_bars = 20;
    input.bars[1].available_at = '2026-01-03T00:30:00.000Z';
    const firstExit = exitRules(input).observations.first_exit;
    assert.ok(firstExit.exit_reasons.includes('atr_stop_win'));
    assert.equal(firstExit.earliest_action_available_at, '2026-01-03T00:30:00.000Z');
  });

  test('rejects unaligned entry time', () => {
    const input = load();
    input.position.entry_time = '2026-01-02T12:00:00.000Z';
    assert.throws(() => exitRules(input), /align to a provided bar close/);
  });

  test('rejects future entry time', () => {
    const input = load();
    input.position.entry_time = '2026-02-01T00:00:00.000Z';
    assert.throws(() => exitRules(input), /must not be after as_of/);
  });

  test('rejects invalid ATR units', () => {
    const input = load();
    input.parameters.stop_loss_atr = 0;
    assert.throws(() => exitRules(input), /stop_loss_atr/);
  });
});

describe('trade-metrics', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/trade-metrics.json', import.meta.url), 'utf8'));

  test('computes equity and closed-trade metrics', () => {
    const out = envelope(fixture, tradeMetrics, new URL('../scripts/trade-metrics.mjs', import.meta.url));
    assert.equal(out.baseline, true);
    assert.ok(Math.abs(out.observations.equity.total_return - 0.04) < 1e-12);
    assert.equal(out.observations.closed_trades.count, 2);
    assert.equal(out.observations.closed_trades.win_rate, 0.5);
    assert.equal(out.observations.closed_trades.attribution_by_strategy.breakout.net_pnl, 1200);
    assert.equal(out.observations.equity.currency, 'USD');
    assert.ok(out.observations.equity.max_drawdown.value < 0);
    assert.equal(out.observations.equity.max_drawdown.peak_time, '2026-01-02T00:00:00.000Z');
    assert.equal(out.observations.equity.max_drawdown.trough_time, '2026-01-05T00:00:00.000Z');
  });

  test('rejects closed trade outcome unavailable at as_of', () => {
    const bad = structuredClone(fixture);
    bad.closed_trades[0].available_at = '2026-01-11T00:00:00.000Z';
    assert.throws(() => tradeMetrics(bad), /chronology invalid/);
  });

  test('requires portfolio flow declaration and exact cost attribution', () => {
    const missing = structuredClone(fixture);
    delete missing.portfolio;
    assert.throws(() => tradeMetrics(missing), /portfolio/);
    const badCost = structuredClone(fixture);
    badCost.closed_trades[0].cost = 1;
    assert.throws(() => tradeMetrics(badCost), /cost must equal/);
  });
});

describe('audit', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/audit.json', import.meta.url), 'utf8'));

  test('audits supplied replay evidence without acting as a backtester', () => {
    const out = envelope(fixture, audit, new URL('../scripts/audit.mjs', import.meta.url));
    assert.equal(out.observations.audit.issue_count, 0);
    assert.equal(out.observations.evidence_counts.orders, 2);
    assert.equal(out.observations.fills_by_symbol.XYZ.gross_quantity, 20);
    assert.equal(out.observations.fills_by_symbol.XYZ.buy_quantity, 10);
    assert.equal(out.observations.fills_by_symbol.XYZ.sell_quantity, 10);
    assert.equal(out.observations.fills_by_symbol.XYZ.net_quantity, 0);
    assert.equal(out.observations.native_engine_handoff.recommended, true);
  });

  test('flags fill chronology and unknown order problems', () => {
    const bad = structuredClone(fixture);
    bad.trades[0].time = '2026-01-02T20:04:00.000Z';
    bad.trades.push({ id: 'bad', order_id: 'missing', time: '2026-01-05T20:07:00.000Z', available_at: '2026-01-05T20:07:01.000Z', symbol: 'XYZ', quantity: 1, price: 105, cost: 0 });
    const out = audit(bad);
    const codes = out.observations.audit.issues.map(x => x.code);
    assert.ok(codes.includes('fill_before_order'));
    assert.ok(codes.includes('unknown_order'));
  });

  test('flags limit price breaches and requires explicit costs', () => {
    const bad = structuredClone(fixture);
    bad.trades[0].price = 105;
    const out = audit(bad);
    assert.ok(out.observations.audit.issues.map(x => x.code).includes('buy_limit_breached'));
    const missingCost = structuredClone(fixture);
    delete missingCost.trades[0].cost;
    assert.throws(() => audit(missingCost), /cost/);
  });
});

describe('parameter-search', () => {
  const fixture = JSON.parse(readFileSync(new URL('../examples/parameter-search.json', import.meta.url), 'utf8'));
  const developmentFixture = JSON.parse(readFileSync(new URL('../examples/development.json', import.meta.url), 'utf8'));

  test('development phase emits a frozen selection and rejects holdout trials', () => {
    const out = envelope(developmentFixture, parameterSearch, new URL('../scripts/parameter-search.mjs', import.meta.url));
    assert.equal(out.parameters.phase, 'development');
    assert.deepEqual(out.observations.frozen_selection.parameters, { lookback: 20, threshold: 0.04 });
    assert.equal(out.observations.frozen_selection.selected_at, developmentFixture.as_of);
    assert.equal(out.observations.fixed_holdout_evidence.length, 0);
    const bad = structuredClone(developmentFixture);
    bad.trials.push({ split: 'holdout', available_at: '2026-01-04T01:00:00.000Z', parameters: { lookback: 20, threshold: 0.04 }, metrics: { net_return: 0.03 } });
    assert.throws(() => parameterSearch(bad), /development phase rejects holdout/);
  });

  test('development phase rejects supplied frozen_selection instead of reusing it', () => {
    const bad = structuredClone(developmentFixture);
    bad.frozen_selection = {
      selected_at: '2026-01-06T00:00:00.000Z',
      parameters: { lookback: 10, threshold: 0.02 },
    };
    assert.throws(() => parameterSearch(bad), /rejects incoming frozen_selection/);
  });

  test('holdout phase validates exact frozen selection and evaluates only selected holdout', () => {
    const out = envelope(fixture, parameterSearch, new URL('../scripts/parameter-search.mjs', import.meta.url));
    assert.equal(out.parameters.phase, 'holdout');
    assert.equal(out.observations.grid_points, 4);
    assert.deepEqual(out.observations.frozen_selection.parameters, { lookback: 20, threshold: 0.04 });
    assert.equal(out.observations.fixed_holdout_evidence.length, 1);
    assert.ok(out.observations.development_sha256.startsWith('sha256:'));
    assert.ok(out.observations.frozen_selection.selection_sha256.startsWith('sha256:'));
  });

  test('rejects holdout evidence for non-selected parameters', () => {
    const input = structuredClone(fixture);
    input.trials.push({ split: 'holdout', available_at: '2026-01-08T00:00:00.000Z', parameters: { lookback: 10, threshold: 0.02 }, metrics: { net_return: 99 } });
    assert.throws(() => parameterSearch(input), /non-selected/);
  });

  test('rejects trial parameters outside finite grid', () => {
    const bad = structuredClone(fixture);
    bad.trials[0].parameters.lookback = 30;
    assert.throws(() => parameterSearch(bad), /outside declared grid/);
  });

  test('requires explicit selection before holdout evaluation', () => {
    const bad = structuredClone(fixture);
    delete bad.frozen_selection;
    assert.throws(() => parameterSearch(bad), /requires frozen_selection/);
  });

  test('rejects frozen selection tampering across hashes, objective, grid and timing', () => {
    for (const [field, pattern] of [
      ['development_sha256', /development_sha256 mismatch/],
      ['grid_sha256', /grid_sha256 mismatch/],
      ['objective_sha256', /objective_sha256 mismatch/],
      ['selection_sha256', /selection_sha256 mismatch/],
    ]) {
      const bad = structuredClone(fixture);
      bad.frozen_selection[field] = 'sha256:bad';
      assert.throws(() => parameterSearch(bad), pattern);
    }
    const gridChanged = structuredClone(fixture);
    gridChanged.grid.lookback.push(30);
    assert.throws(() => parameterSearch(gridChanged), /grid_sha256 mismatch/);
    const objectiveChanged = structuredClone(fixture);
    objectiveChanged.parameters.direction = 'minimize';
    assert.throws(() => parameterSearch(objectiveChanged), /objective_sha256 mismatch/);
    const beforeDevelopment = structuredClone(fixture);
    beforeDevelopment.frozen_selection.selected_at = '2026-01-03T23:00:00.000Z';
    assert.throws(() => parameterSearch(beforeDevelopment), /selected_at/);
    const lateSelection = structuredClone(fixture);
    lateSelection.frozen_selection.selected_at = '2026-01-08T00:00:00.000Z';
    assert.throws(() => parameterSearch(lateSelection), /before holdout availability/);
    const futureSelection = structuredClone(fixture);
    futureSelection.frozen_selection.selected_at = '2026-01-11T00:00:00.000Z';
    assert.throws(() => parameterSearch(futureSelection), /no later than as_of/);
  });

  test('rejects frozen parameter override in parameters object', () => {
    const bad = structuredClone(fixture);
    bad.parameters.frozen_parameters = { lookback: 10, threshold: 0.02 };
    assert.throws(() => parameterSearch(bad), /Unknown parameter/);
  });
});

const read = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('./fixtures/audit-golden.json', import.meta.url), 'utf8'));

test('merged audit retains the original numerical implementation and seven distinct evidence cases', async () => {
  const source = await readFile(new URL('../scripts/audit.mjs', import.meta.url));
  assert.equal('sha256:' + createHash('sha256').update(source).digest('hex'), golden.origin.sourceSha256);
  assert.equal(golden.origin.synthetic, true); assert.equal(golden.cases.length, 7);
  for (const item of golden.cases) assert.deepEqual(audit(structuredClone(item.input)), item.expected, item.name);
});

test('performance and audit use independent inputs and publish only their own evidence through the actual factory', async () => {
  let sequence = 0; const created = new Map(), published = new Map();
  const host = { resources: {
    async read() { throw new Error('Input-only calculation must not dereference supplied refs'); },
    async create(spec) { const ref = { id: `temporary-${++sequence}`, version: 1 }; created.set(ref.id, JSON.parse(spec.source.content)); return ref; },
    async publish(source, manifest) { const ref = { id: `artifact-${++sequence}`, revision: 'fixed', digest: `sha256:${'a'.repeat(64)}`, kind: 'data', schemaVersion: '1.0.0' }; published.set(ref.id, { rows: created.get(source.id), manifest }); return { ref }; },
    async remove(ref) { assert.ok(created.has(ref.id), 'Only newly created temporary resources may be cleaned'); created.delete(ref.id); },
  } };
  const tools = createCapabilities(host);
  const { capabilities: declaration } = readPackageDirectory(new URL('../', import.meta.url));
  const diagnostics = new Map(tools.filter(tool => ['abu_trade_metrics_analyze', 'abu_trade_results_audit'].includes(tool.name)).map(tool => [tool.name, tool]));
  assert.deepEqual([...diagnostics.keys()], ['abu_trade_metrics_analyze', 'abu_trade_results_audit']);
  assert.ok(!tools.some(tool => tool.name === 'abu_backtest_lab_analyze'));
  for (const name of diagnostics.keys()) {
    const { researchDataAccess } = declaration.capabilities.find(capability => capability.id === name);
    assert.deepEqual(researchDataAccess, { schemaVersion: 1, reads: 'input-only', writes: 'derived-artifacts-only' });
  }
  for (const [toolName, file] of [['abu_trade_metrics_analyze', 'trade-metrics.json'], ['abu_trade_results_audit', 'audit.json']]) {
    const isAudit = toolName === 'abu_trade_results_audit';
    const input = await read(`../examples/${file}`); input.source.unresolved_ref = { id: 'do-not-read', path: '/unavailable/user-file' };
    if (isAudit) { delete input.bars; assert.equal(input.equity_curve, undefined); }
    const result = await diagnostics.get(toolName).execute({ input });
    assert.deepEqual(published.get(result.input_artifact.id).rows, [{ input }]);
    assert.deepEqual(published.get(result.result_artifact.id).manifest.dependencies, [result.input_artifact]);
    assert.equal(published.get(result.result_artifact.id).manifest.content.provenance.plugin_id, 'sesame/abu-risk-eval');
    assert.equal(published.get(result.result_artifact.id).manifest.content.provenance.kind, 'demo');
    if (!isAudit) { assert.ok(Math.abs(result.observations.equity.total_return - .04) < 1e-12); assert.equal(result.observations.audit, undefined); }
    else { assert.equal(result.observations.audit.issue_count, 0); assert.equal(result.observations.equity, undefined); }
  }
  assert.equal(created.size, 0); assert.equal(published.size, 4);
});
