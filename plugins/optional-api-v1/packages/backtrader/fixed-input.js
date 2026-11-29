import { readArtifact, readEntry } from './resource-files.js';
import { check, decimal } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';

export async function fixedRows(host, ref, columns = {}, program = false, minimumRows = 2) {
  const artifact = await readArtifact(host,ref),
    content = artifact.manifest.content;
  check(
    ref.kind === "data" && content.format === "json-rows",
    "Fixed json-rows DataRef required",
  );
  const blob = artifact.manifest.blobs.find(
    (blob) => blob.path === content.path,
  );
  check(
    blob && blob.size <= 16 * 1024 * 1024,
    "Input blob absent or exceeds 16MiB",
  );
  const rows = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await readEntry(host,ref,blob.path),
    ),
  );
  check(
    Array.isArray(rows) &&
      rows.length === content.rowCount &&
      rows.length >= minimumRows &&
      rows.length <= 100000,
    "Input row count mismatch or budget exceeded",
  );
  check(
    ["demo", "observed", "derived", "user_input"].includes(
      content.provenance?.kind,
    ),
    "Input provenance is required",
  );
  let prior = -Infinity;
  const mapped = rows.map((row) => {
    const sourceTime = name => {
      const value = row[name];
      if (value?.basis === 'utc') {
        check(Number.isSafeInteger(value.unixMs), 'Invalid source UTC time');
        return new Date(value.unixMs).toISOString();
      }
      return value;
    };
    const time = program && ('end_time' in row || 'endTime' in row) ? sourceTime('end_time' in row ? 'end_time' : 'endTime') : sourceTime(columns.datetime ?? "datetime");
    check(
      typeof time === "string" &&
        /(Z|[+-]\d\d:\d\d)$/.test(time) &&
        Number.isFinite(Date.parse(time)),
      "Only explicit UTC/offset timestamps; no wall-clock inference",
    );
    const at = Date.parse(time);
    check(at > prior, "Fixed input times must strictly increase");
    const prices = Object.fromEntries(
      ["open", "high", "low", "close", "volume"].map((key) => [
        key,
        decimal(row[columns[key] ?? key]),
      ]),
    );
    check(
      Decimal.compare(prices.high, prices.low) >= 0 &&
        ["open", "close"].every(
          (key) =>
            Decimal.compare(prices[key], prices.low) >= 0 &&
            Decimal.compare(prices[key], prices.high) <= 0,
        ) &&
        Decimal.compare(prices.volume, "0") >= 0,
      "Invalid fixed OHLCV",
    );
    const bar = { datetime: new Date(at).toISOString(), ...prices };
    if (program) {
      check(['closed','isClosed','is_closed'].every(key => row[key] === undefined || row[key] === true), 'The strategy runtime requires closed primary bars');
      if ('end_time' in row || 'endTime' in row) {
        const open = sourceTime('open_time' in row ? 'open_time' : 'openTime' in row ? 'openTime' : 'datetime');
        check(typeof open === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(open) && Date.parse(open) < at && Date.parse(open) >= prior,
          'Market bars need explicit non-overlapping opening and closing timestamps');
        bar.openTime = new Date(open).toISOString();
      }
      const available = sourceTime('availableAt' in row ? 'availableAt' : 'available_at');
      if (available !== undefined) {
        check(typeof available === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(available) && Date.parse(available) >= at,
          'Primary bar availability must be an explicit offset time at or after its close');
        bar.availableAt = new Date(available).toISOString();
      }
      if (row.sequence !== undefined) {
        check(Number.isSafeInteger(row.sequence) && row.sequence >= 0, 'Invalid primary event sequence');
        bar.sequence = row.sequence;
      }
      if (typeof row.symbol === 'string') bar.symbol = row.symbol;
    }
    prior = at;
    return bar;
  });
  return { rows: mapped, origin: content.provenance.kind, ...(program ? { coverage: content.coverage ?? content.provenance.coverage ?? null,
    ...(content.provenance.query?.spec?.timeframe ? { timeframe: content.provenance.query.spec.timeframe } : {}) } : {}) };
}
