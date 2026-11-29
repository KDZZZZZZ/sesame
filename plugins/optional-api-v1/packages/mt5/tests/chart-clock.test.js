import assert from 'node:assert/strict';
import test from 'node:test';
import { chartClock } from '../backend/chart-clock.js';
import { MT5MarketProvider } from '../backend/providers.js';
import { providerCall } from '../backend/sources.js';
import { sourceIdentity } from '../backend/contract-mapping.js';

const server = 'FTMO-Demo';
const utc = iso => ({ basis: 'utc', unixMs: Date.parse(iso) });
const range = { from: utc('2026-11-25T09:00:00Z'), to: utc('2026-11-25T09:02:00Z') };

test('chart history retains original broker timestamps and excludes uncertain clock transitions', () => {
  const projection = chartClock(server, range);
  assert.equal(projection.wallRange.from.value, '2026-11-25T11:00:00.000');
  const bar = projection.utcBar({ openTime: projection.wallRange.from, endTime: projection.wallRange.to });
  assert.equal(bar.openTime.unixMs, range.from.unixMs);
  assert.equal(bar.endTime.raw, '2026-11-25T11:02:00.000');
  assert.throws(() => chartClock('Unspecified', range), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.throws(() => chartClock(server, { from: utc('2026-10-31T00:00:00Z'), to: utc('2026-11-03T00:00:00Z') }), { code: 'UNSUPPORTED_CAPABILITY' });
});

test('the market source queries server-calendar history and certifies only a full grid of closed bars', async t => {
  const rows = [0, 1, 2].map(i => ({ time: '2026.11.25 11:0' + i + ':00', open: '1', high: '2', low: '1', close: '2', tick_volume: 42 }));
  const account = { login: '42', server };
  const mt5 = { official: { config: { account, servers: {} } }, market: { read: async (name, args) => {
    if (name === 'get_trading_account_info') return { account, terminal: { server_connected: true } };
    assert.equal(name, 'get_chart_history'); assert.match(args.datetime_from, /11:00:00/);
    assert.match(args.datetime_to, /11:03:00/, 'terminal end is exclusive; request one successor to prove closure');
    return { history: rows };
  } } };
  const provider = new MT5MarketProvider(mt5), service = { providers: { market: provider } };
  t.after(() => provider.dispose());
  const binding = await providerCall(service, 'market', 'bind', { binding: {} });
  const query = () => providerCall(service, 'market', 'queryBars', { binding, query: { range, direction: 'forward', includeForming: false,
    instrument: { sourceId: sourceIdentity(server), instrumentId: 'EURUSD' },
    spec: { timeframe: '1m', priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } } } });
  const full = await query();
  assert.equal(full.items.length, 2);
  assert.equal(full.items[1].endTime.unixMs, range.to.unixMs);
  assert.equal(full.metadata.coverage.complete, true);
  rows.splice(1, 1);
  const partial = await query();
  assert.equal(partial.items.length, 1);
  assert.equal(partial.metadata.coverage.complete, false);
  rows[0].time = '2026-11-25T09:00:00Z';
  rows[1].time = '2026-11-25T09:02:00Z';
  const utcRows = await query();
  assert.equal(utcRows.items.length, 1);
  assert.equal(utcRows.items[0].openTime.unixMs, range.from.unixMs);
});
