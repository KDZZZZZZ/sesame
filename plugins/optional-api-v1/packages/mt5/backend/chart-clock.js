import { check } from '@sesame/plugin-sdk/protocol';

// MetaQuotes documents chart time as server time. FTMO's 22 Oct 2026 notice
// specifies GMT+2 from 2 Nov. The native get_chart_history field was checked
// against the current M5 candle at 13:35 UTC / 15:35 chart time on 26 Nov.
// Extend only with broker evidence for that chart source and period.
// https://www.mql5.com/en/book/common/timing/timing_local_server
// https://ftmo.com/en/blog/trading-updates/trading-update-22-oct-2026/
const chartIntervals = [{ server: 'FTMO-Demo', from: '2026-11-02T00:00:00', until: '2027-01-01T00:00:00', offsetMinutes: 120 }];
const version = 'ftmo-demo-chart-history-2026-v1';
const wall = value => Date.parse(value + 'Z');
const display = ms => new Date(ms).toISOString().slice(0, -1);

export function chartClock(server, range) {
  check(range.from?.basis === 'utc' && range.to?.basis === 'utc'
    && Number.isSafeInteger(range.from.unixMs) && Number.isSafeInteger(range.to.unixMs)
    && range.from.unixMs < range.to.unixMs, 'Expected an increasing UTC chart range', 'INVALID_ARGUMENT');
  const interval = chartIntervals.find(item => item.server === server
    && range.from.unixMs >= wall(item.from) - item.offsetMinutes * 60000
    && range.to.unixMs <= wall(item.until) - item.offsetMinutes * 60000);
  check(interval, 'MT5 history requires the bound broker wall-clock range outside a documented chart-clock interval', 'UNSUPPORTED_CAPABILITY');
  const offset = interval.offsetMinutes * 60000;
  const toWall = point => ({ basis: 'wall', authority: server, value: display(point.unixMs + offset) });
  const toUTC = point => {
    if (point.basis === 'utc') return point;
    check(point.basis === 'wall' && point.authority === server && point.fold === undefined, 'Chart row has another clock authority', 'INVALID_PROVIDER_DATA');
    const encoded = wall(point.value);
    check(encoded >= wall(interval.from) && encoded <= wall(interval.until),
      'Chart bar crosses an unverified clock boundary', 'UNSUPPORTED_CAPABILITY');
    return { basis: 'utc', unixMs: encoded - offset, raw: point.value };
  };
  return { wallRange: { from: toWall(range.from), to: toWall(range.to) },
    utcBar: bar => ({ ...bar, openTime: toUTC(bar.openTime), endTime: toUTC(bar.endTime) }),
    warning: { code: 'MT5_CHART_CLOCK', message: version + ' ' + server + ' UTC+' + interval.offsetMinutes
      + ' minutes; retained raw server-calendar chart timestamps.' } };
}
