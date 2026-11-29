import { canonical, check, digest } from '@sesame/plugin-sdk/protocol';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { isRef, readText } from '../../packages/strategy-development/records.js';
import { loadProject } from '../../packages/strategy-development/project.js';
import { checkedProgram } from '../../packages/strategy-development/program.js';
import { configureNews } from './online-news.js';

const MT5 = 'sesame/mt5#mt5_execution_';
export const periodMinutes = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };
export const same = (a, b) => a != null && b != null && canonical(a) === canonical(b);
const iso = value => new Date(value).toISOString();
const safeKey = key => /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(key) && !Object.hasOwn(Object.prototype, key);

function instant(value) {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isSafeInteger(Date.parse(value)), 'Use a dated time with an explicit UTC offset', 'INVALID_ARGUMENT');
  return Date.parse(value);
}

async function fixed(host, ref, kind, producer) {
  check(isRef(ref, kind), 'A fixed ' + kind + ' revision is required', 'INVALID_ARGUMENT');
  const [metadata, manifest] = await Promise.all(['metadata', 'manifest'].map(part => host.resources.read(ref, { part })));
  check(same(metadata.ref, ref) && (!producer || metadata.producer?.id === producer) && manifest.kind === kind,
    'Unexpected artifact producer or revision', 'SOURCE_DATA_INVALID');
  return { metadata, manifest };
}

function sideSource(metadata, manifest) {
  const provenance = manifest.content.provenance ?? manifest.provenance;
  return { producer: metadata.producer.id, providerId: provenance?.source?.providerId ?? null,
    revision: provenance?.source?.revision ?? null, operation: provenance?.operation ?? null };
}

export async function sideInput(host, ref, mode, expected, originalRef) {
  const { metadata, manifest } = await fixed(host, ref, 'data');
  const data = manifest.content, blob = manifest.blobs.find(row => row.path === data.path);
  check(data.format === 'json-rows' && blob && blob.size <= 8 * 1024 * 1024 && Number.isInteger(data.rowCount), 'Online input must be bounded JSON rows', 'SOURCE_DATA_INVALID');
  const provenance = data.provenance ?? manifest.provenance;
  check(['observed', 'derived', 'user_input', 'demo'].includes(data.provenance?.kind), 'Side input lacks recorded provenance', 'SOURCE_DATA_INVALID');
  const source = sideSource(metadata, manifest);
  if (expected && (!Object.hasOwn(expected, 'revision') || !Object.hasOwn(expected, 'operation'))) {
    // Older plans kept only the publisher and provider ID. Reconstruct the complete
    // binding from the original, immutable input before accepting any new observation.
    check(originalRef && Object.hasOwn(expected, 'producer') && Object.hasOwn(expected, 'providerId'), 'Missing original side-input binding', 'SOURCE_DATA_INVALID');
    const original = await fixed(host, originalRef, 'data');
    const pinned = sideSource(original.metadata, original.manifest);
    check(Object.entries(expected).every(([key, value]) => Object.hasOwn(pinned, key) && pinned[key] === value),
      'Original side-input source conflicts with the saved plan', 'SOURCE_DATA_INVALID');
    expected = pinned;
  }
  if (expected) check(same(source, expected), 'The new input is from a different publisher or feed', 'SOURCE_DATA_INVALID');
  if (mode === 'demo_submit') check(['observed', 'derived'].includes(provenance?.kind) && (!provenance.origin || ['observed', 'derived'].includes(provenance.origin)) && manifest.provenance?.kind !== 'demo',
    'Demo dispatch requires observed inputs or derived evidence', 'SOURCE_DATA_INVALID');
  const rows = JSON.parse(await readText(host, ref, data.path, 8 * 1024 * 1024)), future = new Set();
  const observed = typeof metadata.createdAt === 'string' ? Date.parse(metadata.createdAt) : metadata.createdAt;
  check(Number.isSafeInteger(observed), 'Side input has no recorded publication time', 'SOURCE_DATA_INVALID');
  check(Array.isArray(rows) && rows.length === data.rowCount, 'Input row count differs from the manifest', 'SOURCE_DATA_INVALID');
  for (const row of rows) {
    for (const value of [row.availableAt, row.available_at, row.retrieved_at, row.content_available_at, row.end_time, ...Object.values(row.fieldAvailableAt ?? {})]) {
      const at = value?.basis === 'utc' ? value.unixMs : typeof value === 'string' ? Date.parse(value) : null;
      if (Number.isSafeInteger(at) && at > observed) future.add(at);
    }
  }
  check(future.size <= 4096, 'A side input exceeds the future availability schedule limit', 'RESOURCE_EXHAUSTED');
  const coverage = data.coverage ?? provenance.coverage;
  const registeredCoverage = provenance.registration?.coverage ?? provenance.registration?.provenance?.coverage;
  // A later capture of the same rows may establish a newly observed, or newly incomplete, time interval.
  const coverageDigest = coverage ? digest(coverage) : registeredCoverage ? provenance.references?.[0]?.digest ?? null : null;
  return { ref, source, contentDigest: blob.digest, coverageDigest, rowCount: data.rowCount, releaseTimes: [...future].sort((a,b) => a-b) };
}

export async function readMarketBars(host, spec, time, operationId, signal) {
  const span = periodMinutes[spec.timeframe] * 60000;
  const range = { from: { basis: 'utc', unixMs: time - span * (spec.historyBars + 1) }, to: { basis: 'utc', unixMs: time } };
  const value = await invokeValue(host, 'sesame/data-access#market_read', { source: spec.source, instrument: spec.instrument,
    title: 'Online strategy ' + spec.instrument.instrumentId, operation_id: operationId, spec: { timeframe: spec.timeframe,
      priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } },
    range, volume_kind: 'tick', include_forming: false }, { signal });
  const { manifest } = await fixed(host, value.ref, 'data', 'sesame/data-access');
  const p = manifest.content.provenance;
  check(p?.origin === 'observed' && same(p.query?.instrument, spec.instrument) && same(p.query?.range, range)
    && p.source?.providerId === spec.source.providerId && p.source.revision === spec.source.revision && p.query?.includeForming === false
    && p.query?.spec?.timeframe === spec.timeframe, 'Received bars for another online market binding', 'SOURCE_DATA_INVALID');
  const evidenceRef = p.references?.[0];
  check(manifest.dependencies.some(ref => same(ref, evidenceRef)), 'Missing broker capture evidence', 'SOURCE_DATA_INVALID');
  const evidence = await fixed(host, evidenceRef, 'resource', 'sesame/data-access');
  const pages = JSON.parse(await readText(host, evidenceRef, evidence.manifest.content.path, 16 * 1024 * 1024)).pages;
  check(pages?.length && pages.every(page => page.meta?.origin === 'observed' && page.meta?.freshness === 'live'),
    'Online evaluation requires observed broker history', 'SOURCE_UNAVAILABLE');
  const rows = JSON.parse(await readText(host, value.ref, manifest.content.path, 16 * 1024 * 1024)), last = rows.at(-1);
  check(last?.end_time?.basis === 'utc' && last.is_closed === true && last.closure === 'source' && last.end_time.unixMs <= time
    && last.end_time.unixMs <= p.observedAt.to, 'No source-confirmed closed candle in the capture', 'SOURCE_UNAVAILABLE');
  // Keep incomplete warm-up windows visible to the strategy. Never call an earlier candle the current close.
  return { ref: value.ref, at: Date.now(), sourceCapturedAt: p.observedAt.to, end: last.end_time.unixMs, complete: p.coverage?.complete === true };
}

export async function readQuote(host, spec, signal) {
  const s = await invokeValue(host, MT5 + 'snapshot', { symbol: spec.instrument.instrumentId, expected_account: spec.account, online_observation: true }, { signal });
  check(same(s.account, spec.account) && s.symbol === spec.instrument.instrumentId && s.accountSummary?.nativeTradeMode === 0
    && s.quote?.clock?.status === 'verified' && s.quote.clock.server === spec.account.server && s.quote.clock.accountId === spec.account.accountId,
    'Snapshot does not identify the selected demo account, symbol and broker clock', 'ACCOUNT_MISMATCH');
  const at = s.capturedAt, q = s.quote;
  check(Number.isSafeInteger(at) && Number.isSafeInteger(q.sourceTimeMs) && q.sourceTimeMs <= at && at - q.sourceTimeMs <= 5000
    && at <= Date.now() && Date.now() - at <= 5000 && Decimal.compare(q.bid, '0') > 0 && Decimal.compare(q.ask, q.bid) >= 0,
    'Quote is stale or invalid', 'STALE_QUOTE');
  const positions = s.projection.positions, orders = s.projection.orders;
  const qty = positions.reduce((net, pos) => pos.side === 'buy' ? Decimal.add(net, pos.quantity) : Decimal.sub(net, pos.quantity), '0');
  const quote = { symbol: s.symbol, bid: q.bid, ask: q.ask, sourceTimeMs: q.sourceTimeMs, observedAt: iso(at) };
  // MT5 balance, equity and free margin have distinct meanings. Use free margin for spendable cash.
  const account = { asOf: iso(at), currency: s.accountSummary.currency, position: qty, positions,
    pending: orders.map(order => order.id).sort(), orders };
  for (const [name, value] of Object.entries({ balance: s.accountSummary.balance, equity: s.accountSummary.equity, cash: s.raw?.summary?.margin_free })) {
    if (value != null) account[name] = Decimal.add('0', String(value));
  }
  return { at: Date.now(), quote, account };
}

export async function captureFeed(host, planKey, alias, feed, at, signal) {
  const bucket = Math.floor(at / feed.poll_ms);
  const result = await invokeValue(host, 'sesame/data-access#data_snapshot', { source: feed.source, operation: feed.operation,
    input: feed.input, maxRows: feed.max_rows ?? 1000, title: 'Online strategy ' + alias,
    operationId: 'live-feed-' + digest([planKey, alias, feed, bucket]).slice(7) }, { signal });
  return { ref: result.ref, bucket };
}

export async function configureOnline(host, input, signal) {
  check(host.context.kind === 'main', 'Only the owning main conversation can arm a strategy', 'FORBIDDEN');
  const startAt = instant(input.start_at), expiresAt = instant(input.expires_at), mode = input.mode ?? 'check';
  check(startAt < expiresAt && expiresAt > Date.now(), 'The observation window has ended or is empty', 'INVALID_ARGUMENT');
  const project = await loadProject(host, input.strategy_ref), program = project.implementation?.program;
  const bundle = await checkedProgram(host, program);
  const { manifest: verified } = await fixed(host, input.result_ref, 'strategy.result', 'sesame/backtrader');
  const result = verified.content;
  check(result.status === 'completed' && !result.optimizer && same(result.programRef, program.ref) && result.programDigest === program.digest
    && result.adapterDigest === program.adapterDigest && verified.dependencies.some(ref => same(ref, result.assumptions)),
    'Require a completed single backtest for this exact program and adapter', 'SOURCE_DATA_INVALID');
  const { manifest: { content: assumptions } } = await fixed(host, result.assumptions, 'resource', 'sesame/backtrader');
  check(assumptions.type === 'backtrader-inputs' && same(assumptions.programRef, program.ref), 'Backtest parameter evidence differs', 'SOURCE_DATA_INVALID');
  const { account } = await invokeValue(host, MT5 + 'identity', {}, { signal });
  check(same(account, input.account) && input.source.providerId === 'sesame/mt5#market', 'Use the exact configured MT5 binding', 'ACCOUNT_MISMATCH');
  await invokeValue(host, 'sesame/data-access#market_instruments', { action: 'describe', source: input.source, instrument: input.instrument }, { signal });
  const inputs = bundle.manifest.inputs, aliases = Object.keys(inputs);
  const primary = aliases.find(key => inputs[key].kind === 'bars' && (inputs[key].primary || inputs[key].binding === 'primary'))
    ?? aliases.find(key => inputs[key].kind === 'bars');
  check(inputs[primary]?.symbol === input.instrument.instrumentId && inputs[primary].quantityUnit === 'lots',
    'Bind the strategy primary bars to this MT5 symbol in lots', 'INSTRUMENT_MISMATCH');
  const feed = assumptions.config.feed;
  const timeframe = Object.keys(periodMinutes).find(key => periodMinutes[key] === feed.compression * (feed.timeframe === 'minutes' ? 1 : feed.timeframe === 'days' ? 1440 : 0));
  check(timeframe && (!inputs[primary].timeframe || inputs[primary].timeframe === timeframe), 'Backtest and online primary timeframe must match a supported MT5 period', 'UNSUPPORTED_CAPABILITY');
  const feeds = input.feeds ?? {}, refs = input.program_inputs ?? {}, sides = {};
  check([...Object.keys(refs), ...Object.keys(feeds)].every(alias => safeKey(alias) && alias !== primary && Object.hasOwn(inputs, alias)),
    'An online feed must name a declared side input', 'INVALID_ARGUMENT');
  const key = digest([host.context.sessionId, input.operation_id]);
  for (const alias of aliases.filter(id => id !== primary)) {
    check(safeKey(alias), 'Invalid input alias', 'INVALID_ARGUMENT');
    const source = feeds[alias];
    const ref = refs[alias] ?? (source && (await captureFeed(host, key, alias, source, Date.now(), signal)).ref);
    sides[alias] = { ...await sideInput(host, ref, mode), kind: inputs[alias].kind };
    if (source) check(sides[alias].source.providerId === source.source.providerId && sides[alias].source.revision === source.source.revision
      && sides[alias].source.operation === source.operation, 'Initial side input and polling source differ', 'SOURCE_DATA_INVALID');
  }
  const auth = input.authorization;
  check(mode === 'check' ? auth === undefined : mode === 'demo_submit' && auth?.user_authorized === true
    && Decimal.compare(auth.max_lots, '0') > 0 && Decimal.compare(auth.price_limit, '0') > 0, 'Explicit single-order demo terms are required', 'INVALID_ARGUMENT');
  const spec = { startAt, expiresAt, account, instrument: input.instrument, source: input.source, timeframe, mode, primary,
    strategyRef: input.strategy_ref, resultRef: input.result_ref, programRef: program.ref, programDigest: program.digest, adapterDigest: program.adapterDigest,
    parameters: assumptions.parameters ?? {}, sides, feeds, pollMs: input.poll_ms ?? 1000, historyBars: input.history_bars ?? 30,
    ...(input.timer_interval_ms ? { timerIntervalMs: input.timer_interval_ms } : {}),
    modelBudget: input.max_model_requests ?? 0, modelNodes: Object.keys(bundle.manifest.modelNodes ?? {}),
    modelTimeouts: Object.fromEntries(Object.entries(bundle.manifest.modelNodes ?? {}).map(([name, node]) => [name, node.timeoutMs])),
    ...(auth ? { authorization: { userAuthorized: true, side: auth.side, maxLots: auth.max_lots, priceLimit: auth.price_limit, orderTypes: auth.order_types } } : {}) };
  check(spec.modelNodes.length === 0 || spec.modelBudget > 0, 'Choose a positive max_model_requests budget for this program', 'INVALID_ARGUMENT');
  if (input.news_inputs) spec.newsInputs = await configureNews(host, input.news_inputs, spec.modelNodes, signal);
  const seed = {}, now = Date.now();
  // A future window can be armed while the market is closed. Warm observations are optional.
  // The dispatch boundary independently requires a fresh native snapshot bound to the demo account.
  const warm = await Promise.allSettled([readMarketBars(host, spec, now, 'live-warm-' + key.slice(7), signal), readQuote(host, spec, signal)]);
  signal?.throwIfAborted();
  for (const [i, result] of warm.entries()) {
    if (result.status === 'fulfilled') seed[i === 0 ? 'bars' : 'snapshot'] = result.value;
    else if (['ACCOUNT_MISMATCH', 'SOURCE_DATA_INVALID', 'INSTRUMENT_MISMATCH'].includes(result.reason?.code)) throw result.reason;
  }
  return { ...spec, seed };
}

