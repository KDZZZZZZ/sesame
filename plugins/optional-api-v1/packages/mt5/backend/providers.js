import { randomUUID, createHash } from 'node:crypto';
import { accountIdentity, mt5ConnectionRef, mt5ConnectionSignature, sourceIdentity, instrumentIdentity, mapInstrument, mapBar, mapAccountSummary, mapAccountSnapshot, mapPosition, mapOrder, mapFill, mapLedgerEntry, nativeTimeframe, sourceTime, timeKey, Revisions } from './contract-mapping.js';
import { brokerISO, PERIODS } from './market.js';
import { chartClock } from './chart-clock.js';
import { executionQuote,pythonEnvelope } from './execution-evidence.js';

const error = (code, message) => { throw Object.assign(new Error(message), { code }); };
const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const clone = input => structuredClone(input);
const check = (condition, code, message) => { if (!condition) error(code, message); };
const within = (time, range) => timeKey(time) >= timeKey(range.from) && timeKey(time) < timeKey(range.to);
const meta = (from, warnings = [], freshness = 'live') => ({ observedAt: Date.now(), freshness, origin: 'observed', consistency: 'bounded', samplingWindow: { from, to: Date.now() }, warnings });
const nativeWarnings = [{ code: 'NATIVE_JSON_PRECISION', message: 'MT5 numeric JSON fields may already contain binary floating-point rounding; textual decimals are preserved.' }, { code: 'BROKER_WALL_TIME', message: 'Broker timestamps without offsets remain wall time; the adapter does not infer UTC.' }];
const present = input => input !== undefined && input !== null && input !== '';
const cacheFallback = cause => ['SOURCE_UNAVAILABLE', 'TIMEOUT', 'RATE_LIMITED'].includes(cause.code);
// Native MCP failures must cross the source contract with its public error
// codes. An opaque INTERNAL gap stops host recovery even after MT5 reconnects.
function sourceReadError(cause, official) {
  let code;
  if (cause.name === 'TimeoutError' || cause.code === 'ETIMEDOUT') code = 'TIMEOUT';
  else if (cause.code === 'mt5_mcp_http') {
    const status = cause.upstreamStatus;
    code = status === 401 ? 'AUTH_REQUIRED' : status === 403 ? 'FORBIDDEN' : status === 429 ? 'RATE_LIMITED'
      : status === 408 || status === 504 ? 'TIMEOUT' : status === 404 || status >= 500 ? 'SOURCE_UNAVAILABLE' : 'INVALID_PROVIDER_DATA';
  } else if (['terminal_preparing', 'mt5_read_unavailable', 'mt5_mcp_incomplete', 'mt5_offline'].includes(cause.code)) code = 'SOURCE_UNAVAILABLE';
  else if (cause.code === 'mt5_not_configured') code = 'AUTH_REQUIRED';
  else if (cause.code === 'mt5_permission_denied') code = 'FORBIDDEN';
  else if (cause.code === 'mt5_account_mismatch') code = 'ACCOUNT_MISMATCH';
  else {
    const transport = [cause, cause.cause, ...(cause.cause?.errors ?? [])];
    if (transport.some(error => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.code))) code = 'SOURCE_UNAVAILABLE';
  }
  if (!code) return cause;
  const message = official.redact?.(String(cause.message)) ?? String(cause.message);
  return Object.assign(new Error(message), { code });
}
// Real local evidence from MetaTrader 5 MCP 1.0 on 2026-10-14:
// The read-only get_time_information response (fixture: mt5-account-mcp.test.js)
// reported structuredContent
// with utc_time, local_time, local_utc_offset_minutes, daylight_saving_time and
// trade_server_last_known_time. Only the trade server field is broker wall time;
// utc/local fields are not converted into broker time.
const tradeServerTime = (info, server) => {
  const value = info?.trade_server_last_known_time;
  if (!present(value)) return undefined;
  try { const time = sourceTime(value, server); return time.basis === 'wall' ? time : undefined; } catch { return undefined; }
};

/** A cursor points into a retained immutable adapter snapshot. It never means an
 * offset into whatever the terminal happens to return on the next request. */
export class SnapshotPages {
  constructor({ ttlMs = 300000, maxSnapshots = 32, clock = Date.now } = {}) { this.ttlMs = ttlMs; this.maxSnapshots = maxSnapshots; this.clock = clock; this.snapshots = new Map(); }
  read(input, bindingId, load) {
    const { page = {}, ...filters } = input, limit = page.limit ?? 100;
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 2000, 'INVALID_ARGUMENT', 'Page limit must be between 1 and 2000');
    const key = fingerprint([bindingId, filters]);
    if (page.cursor) {
      let cursor; try { cursor = JSON.parse(Buffer.from(page.cursor, 'base64url').toString()); } catch { error('INVALID_CURSOR', 'The cursor is invalid'); }
      const snapshot = this.snapshots.get(cursor.id);
      check(snapshot && snapshot.expiresAt > this.clock(), 'CURSOR_EXPIRED', 'The retained native snapshot has expired');
      check(snapshot.key === key && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= snapshot.items.length, 'INVALID_CURSOR', 'The cursor belongs to different filters or a different binding');
      return this.page(snapshot, cursor.offset, limit);
    }
    return Promise.resolve(load()).then(({ items, ...extra }) => {
      check(Array.isArray(items) && Buffer.byteLength(JSON.stringify(items)) <= 32 * 1024 * 1024, 'RESOURCE_EXHAUSTED', 'The native snapshot exceeds the adapter memory budget; use a smaller range');
      for (const [id, snapshot] of this.snapshots) if (snapshot.expiresAt <= this.clock()) this.snapshots.delete(id);
      while (this.snapshots.size >= this.maxSnapshots) this.snapshots.delete(this.snapshots.keys().next().value);
      const snapshot = { id: randomUUID(), bindingId, key, items: clone(items), extra: clone(extra), expiresAt: this.clock() + this.ttlMs };
      this.snapshots.set(snapshot.id, snapshot); return this.page(snapshot, 0, limit);
    });
  }
  page(snapshot, offset, limit) {
    const end = Math.min(snapshot.items.length, offset + limit);
    return { ...clone(snapshot.extra), page: { items: clone(snapshot.items.slice(offset, end)), snapshotId: snapshot.id, consistency: 'snapshot', nextCursor: end < snapshot.items.length ? Buffer.from(JSON.stringify({ id: snapshot.id, offset: end })).toString('base64url') : null } };
  }
  releaseBinding(bindingId) {
    for (const [id, snapshot] of this.snapshots) if (snapshot.bindingId === bindingId) this.snapshots.delete(id);
  }
}

class NativeProvider {
  constructor(mt5) { this.mt5 = mt5; this.bindings = new Map(); this.pages = new SnapshotPages(); this.revisions = new Revisions(); this.reads = new Map(); this.readSequence = 0; this.closed = false; }
  connectionFor(input, config) {
    const server = config.account?.server, login = config.account?.login;
    const connection = mt5ConnectionRef(server, login, config.servers?.terminal?.url ?? null), stable = connection.revision;
    if (!input.connection) return connection;
    check(input.connection.id === connection.id, 'CONNECTION_CHANGED', 'The requested MT5 connection is not the current configured terminal');
    check(input.connection.revision === stable || String(input.connection.revision) === String(config.version), 'CONNECTION_CHANGED', 'The requested MT5 connection is not the current configured account');
    // Explicit refs must round-trip exactly through the host contract. Legacy
    // clients discover the stable ref by rebinding without a connection first.
    return clone(input.connection);
  }
  connectionSignature(config) {
    return mt5ConnectionSignature(config.account?.server, config.account?.login, config.servers?.terminal?.url ?? null);
  }
  bind(input, context) {
    const config = this.mt5.official.config, server = config.account?.server, login = config.account?.login;
    check(server && login, 'CONNECTION_UNAVAILABLE', 'Configure the MT5 terminal account before binding data');
    context.signal?.throwIfAborted();
    const connection = this.connectionFor(input, config);
    const binding = { connection, server, login: String(login), signature: this.connectionSignature(config), sourceId: sourceIdentity(server), account: { connectionId: connection.id, accountId: accountIdentity(server, login) } };
    this.bindings.set(context.bindingId, binding);
    return { connection: binding.connection, sourceIds: [binding.sourceId], accounts: [binding.account], health: 'connecting', timeBasis: { kind: 'wall', authority: server } };
  }
  binding(context, account, instrument) {
    context.signal?.throwIfAborted();
    const binding = this.bindings.get(context.bindingId), config = this.mt5.official.config;
    check(binding && !this.closed && binding.signature === this.connectionSignature(config), 'CONNECTION_CHANGED', 'The MT5 connection changed; create a new binding');
    if (account) check(account.connectionId === binding.account.connectionId && account.accountId === binding.account.accountId, 'ACCOUNT_MISMATCH', 'The requested account is not bound to this connection');
    if (instrument) check(instrument.sourceId === binding.sourceId, 'INSTRUMENT_MISMATCH', 'The instrument belongs to a different source');
    return binding;
  }
  async read(tool, args, context, ageMs = 0) {
    const binding = this.binding(context), key = fingerprint([context.bindingId, tool, args]);
    // Large moving history windows belong only to the current read, never a cache.
    // Pending requests are consumer-owned: one stream's abort cannot cancel another.
    const cacheable = tool !== 'get_chart_history' && ageMs > 0;
    const prior = cacheable && this.reads.get(key);
    if (prior && prior.binding === binding && Date.now() - prior.at < ageMs) return clone(prior.value);
    if (prior) { clearTimeout(prior.timer); this.reads.delete(key); }
    const sequence = ++this.readSequence, controller = new AbortController();
    binding.readControllers ??= new Set(); binding.readControllers.add(controller);
    const signal = AbortSignal.any([controller.signal, ...(context.signal ? [context.signal] : [])]);
    try {
      const result = await this.mt5.market.read(tool, args, signal);
      signal.throwIfAborted(); this.binding(context);
      check(this.bindings.get(context.bindingId) === binding, 'CONNECTION_CHANGED', 'The binding changed while reading');
      if (cacheable && (this.reads.get(key)?.sequence ?? 0) < sequence && Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024) {
        const old = this.reads.get(key); if (old) clearTimeout(old.timer);
        while (this.reads.size >= 16) { const [id, entry] = this.reads.entries().next().value; clearTimeout(entry.timer); this.reads.delete(id); }
        const entry = { binding, bindingId: context.bindingId, sequence, at: Date.now(), value: clone(result) };
        entry.timer = setTimeout(() => { if (this.reads.get(key) === entry) this.reads.delete(key); }, Math.min(ageMs, 1000)); entry.timer.unref?.();
        this.reads.set(key, entry);
      }
      return clone(result);
    } catch (cause) { throw sourceReadError(cause, this.mt5.official); }
    finally { binding.readControllers.delete(controller); }
  }
  async accountInfo(context) {
    const binding = this.binding(context), data = await this.read('get_trading_account_info', {}, context, 1000);
    const matches = String(data.account?.login) === binding.login && data.account?.server === binding.server;
    if (present(data.account?.login) || present(data.account?.server)) check(matches, 'ACCOUNT_MISMATCH', 'The terminal account differs from the bound account');
    check(data.terminal?.server_connected === true, 'SOURCE_UNAVAILABLE', 'MT5 is not connected to the broker');
    check(matches, 'ACCOUNT_MISMATCH', 'The terminal account differs from the bound account');
    return data;
  }
  async currentBrokerTime(context, binding) {
    const data = await this.read('get_time_information', {}, context, 1000);
    const current = tradeServerTime(data, binding.server);
    check(current?.basis === 'wall' && current.authority === binding.server, 'UNSUPPORTED_CAPABILITY', 'MT5 did not report trade_server_last_known_time for account history');
    return current;
  }
  async historyRange(input, context, binding) {
    if (input.range) return input.range;
    const to = await this.currentBrokerTime(context, binding), end = new Date(`${to.value}Z`);
    check(Number.isFinite(end.getTime()), 'INVALID_NATIVE_DATA', 'MT5 returned an invalid broker wall-clock time');
    const start = new Date(end); start.setUTCDate(start.getUTCDate() - 30);
    return { from: { basis: 'wall', authority: binding.server, value: start.toISOString().replace(/\.\d{3}Z$/, '') }, to };
  }
  range(range, binding) {
    check(range?.from?.basis === 'wall' && range?.to?.basis === 'wall' && range.from.authority === binding.server && range.to.authority === binding.server, 'UNSUPPORTED_CAPABILITY', 'MT5 history requires the bound broker wall-clock range');
    const from = timeKey(range.from), to = timeKey(range.to);
    check(Number.isFinite(from) && Number.isFinite(to) && from < to, 'INVALID_ARGUMENT', 'The history range is invalid');
    return { from: Math.floor(from / 1000), to: Math.ceil(to / 1000) };
  }
  coverage(range, rows, time = row => row.openTime) {
    const sorted = rows.map(time).sort((a, b) => timeKey(a) - timeKey(b));
    return { requested: range, observedRange: sorted.length ? { from: sorted[0], to: sorted.at(-1) } : null, complete: false, gaps: [{ range, reason: 'not_available' }] };
  }
  unbind({ bindingId }) {
    const binding = this.bindings.get(bindingId); this.bindings.delete(bindingId);
    for (const controller of binding?.readControllers ?? []) controller.abort(Object.assign(new Error('Binding was closed'), { code: 'CONNECTION_CHANGED' }));
    for (const [key, entry] of this.reads) if (entry.bindingId === bindingId) { clearTimeout(entry.timer); this.reads.delete(key); }
    this.pages.releaseBinding(bindingId);
  }
  dispose() { this.closed = true; for (const bindingId of [...this.bindings.keys()]) this.unbind({ bindingId }); this.pages.snapshots.clear(); }
}

function pollSubscription({ snapshot, read, events, intervalMs, context }) {
  const position = { streamId: randomUUID(), epoch: randomUUID(), seq: '0' };
  let closed = false, started = false, timer, seq = 0n, previous = snapshot, pending = Promise.resolve();
  const close = async () => { closed = true; clearTimeout(timer); context.signal?.removeEventListener('abort', abort); await pending.catch(() => {}); };
  const abort = () => { closed = true; clearTimeout(timer); };
  context.signal?.addEventListener('abort', abort, { once: true });
  return { snapshot, position, consistency: 'best_effort', recovery: 'snapshot', resumeToken: null, close,
    ready(emit) {
      if (started || closed) return; started = true;
      const send = (type, payload) => { if (!closed) emit({ ...position, seq: String(++seq), eventId: `${position.epoch}:${seq}`, type, schemaVersion: '1.0.0', observedAt: Date.now(), payload }); };
      const poll = () => {
        if (closed || context.signal?.aborted) return;
        pending = (async () => {
          try { const next = await read(); if (closed) return; for (const event of events(previous, next)) send(event.type, event.payload); previous = next; }
          catch (cause) { send('stream.gap', { code: cause.code ?? 'SOURCE_UNAVAILABLE', message: cause.message, recovery: 'snapshot' }); closed = true; }
          finally { if (!closed) { timer = setTimeout(poll, intervalMs); timer.unref?.(); } }
        })();
      };
      poll();
    },
  };
}

export class MT5MarketProvider extends NativeProvider {
  async subscribeQuotes(input, context) {
    check(!input.resumeToken,'RESUME_EXPIRED','MT5 quote polling requires a fresh snapshot after reconnect');
    check(Array.isArray(input.instruments) && input.instruments.length>0 && input.instruments.length<=50,'INVALID_ARGUMENT','Select 1–50 bound instruments');
    const symbols=new Set(input.instruments.map(i=>i.instrumentId));
    check(symbols.size===input.instruments.length,'INVALID_ARGUMENT','Quote instruments must be unique');
    const read=async()=>{
      const from=Date.now(),quotes=[];
      for(const instrument of input.instruments){
        const b=this.binding(context,null,instrument);
        const commandId='quotes_'+randomUUID();
        const cmd=await this.mt5.official.call({server:'python',tool:'symbol_info_tick',arguments:{symbol:instrument.instrumentId},command_id:commandId},context.bindingId,context.signal);
        const envelope=pythonEnvelope(cmd,'symbol_info_tick',commandId);
        const q=executionQuote(envelope.result,envelope.quote_clock,{accountId:b.login,server:b.server},{receivedAt:Date.now(),requestMs:Date.now()-from});
        this.binding(context,null,instrument);
        const v=value=>({status:'value',value}),unknown={status:'unknown'};
        quotes.push({id:b.sourceId+':quote:'+instrument.instrumentId,instrument,time:{basis:'utc',unixMs:q.sourceTimeMs},
          bid:v(q.bid),ask:v(q.ask),last:Number(envelope.result.last)>0?v(String(envelope.result.last)):unknown,
          bidSize:unknown,askSize:unknown,nativeId:unknown});
      }
      return {quotes,meta:{...meta(from),nativeSequence:null,coverage:'bounded_poll'}};
    };
    const snapshot=await read();
    return pollSubscription({snapshot,read,intervalMs:Math.max(1000,this.mt5.options?.market?.intervalMs??1000),context,
      events:(before,after)=>{const old=new Map(before.quotes.map(q=>[q.id,q]));const changed=after.quotes.filter(q=>fingerprint(old.get(q.id))!==fingerprint(q));return changed.length?[{type:'quotes.upsert',payload:{quotes:changed}}]:[];}});
  }
  async catalog(context) {
    const binding = this.binding(context);
    try {
      await this.accountInfo(context);
      const data = await this.read('get_marketwatch_symbols', { include_hidden: true, limit: 10000 }, context, 30000);
      check(Array.isArray(data.symbols) && data.symbols.length < 10000, 'RESOURCE_EXHAUSTED', 'The broker symbol catalog is missing or truncated');
      return { items: data.symbols, observedAt: Date.now(), freshness: 'live', warnings: [] };
    } catch (cause) {
      this.binding(context);
      if (!cacheFallback(cause) || context.signal?.aborted) throw cause;
      const cached = this.mt5.market.cachedSymbols?.(binding.server);
      if (!cached?.items.length) throw cause;
      return { items: cached.items, observedAt: cached.observedAt, freshness: 'stale',
        warnings: [{ code: 'OFFLINE_CACHE', message: 'Only retained broker symbols are available; this is not a complete or live instrument catalog.' },
          ...(cached.observedAt === 0 ? [{ code: 'CACHE_OBSERVED_AT_UNKNOWN', message: 'The retained symbol observations have no recorded capture time.' }] : [])] };
    }
  }
  async searchInstruments(input, context) {
    const from = Date.now(), binding = this.binding(context);
    const result = await this.pages.read(input, context.bindingId, async () => {
      const text = String(input.query ?? '').trim().toLowerCase(); check(text.length <= 200, 'INVALID_ARGUMENT', 'Instrument query is too long');
      const catalog = await this.catalog(context), all = catalog.items.map(row => mapInstrument(row, binding));
      const items = all.filter(row => (!text || `${row.symbol} ${row.name}`.toLowerCase().includes(text)) && (!input.assetClasses?.length || input.assetClasses.includes(row.assetClass)) && (!input.venues?.length || row.venue.status === 'value' && input.venues.includes(row.venue.value)))
        .sort((a, b) => Number(b.symbol.toLowerCase() === text) - Number(a.symbol.toLowerCase() === text) || a.symbol.localeCompare(b.symbol))
        .map(({ ref, symbol, name, assetClass, venue }) => ({ ref, symbol, name, assetClass, venue }));
      return { items, observedAt: catalog.observedAt, freshness: catalog.freshness, warnings: catalog.warnings };
    });
    return { data: result.page, meta: { ...meta(from, result.warnings, result.freshness), observedAt: result.observedAt } };
  }
  async describeInstrument(input, context) {
    const from = Date.now(), binding = this.binding(context, null, input.instrument);
    const catalog = await this.catalog(context), row = catalog.items.find(row => row.symbol === input.instrument.instrumentId);
    check(row, 'NOT_FOUND', 'The bound broker did not return the requested instrument');
    let time, freshness = catalog.freshness, observedAt = catalog.observedAt;
    const warnings = [...catalog.warnings];
    // Once the broker is known offline, no additional clock/network probe is
    // needed to locate retained history. Only native observations can anchor it.
    if (catalog.freshness === 'live') {
      try { time = await this.currentBrokerTime(context, binding); }
      catch (cause) {
        this.binding(context, null, input.instrument);
        if (!cacheFallback(cause) && cause.code !== 'UNSUPPORTED_CAPABILITY') throw cause;
      }
    }
    if (!time) {
      const cached = this.mt5.market.latestNativeBar?.(binding.server, input.instrument.instrumentId);
      const retained = cached && sourceTime(cached.time, binding.server);
      if (retained?.basis === 'wall' && retained.authority === binding.server) {
        time = retained; freshness = 'stale'; observedAt = Math.min(observedAt, cached.observedAt);
        warnings.push({ code: 'CACHED_SOURCE_TIME', message: 'Source time is the newest retained native bar opening time for this broker and instrument; it is not a live quote or evidence of complete history.' });
      }
    }
    this.binding(context, null, input.instrument);
    return { data: mapInstrument(row, binding), meta: { ...meta(from, [...warnings,
      ...(!Number.isInteger(row.digits) ? [{ code: 'DISPLAY_PRECISION_UNKNOWN', message: 'The broker did not report a display precision; no tick size is inferred.' }] : [])], freshness), observedAt, ...(time ? { sourceTime: time } : {}) } };
  }
  validateSpec(spec) {
    check(spec && spec.priceBasis === 'bid' && spec.adjustment === 'none' && spec.session === 'all', 'UNSUPPORTED_CAPABILITY', 'This MT5 adapter supports broker bid bars, no adjustment, and the broker all-session history');
    check(!spec.calendarRevision || spec.calendarRevision.status !== 'value', 'UNSUPPORTED_CAPABILITY', 'The adapter has no fixed broker calendar');
    return nativeTimeframe(spec.timeframe);
  }
  async bars(input, context, tail = false) {
    const binding = this.binding(context, null, input.instrument), period = this.validateSpec(input.spec);
    const clock = !tail && input.range?.from?.basis === 'utc' ? chartClock(binding.server, input.range) : null;
    const range = tail ? { from: Math.max(0, Math.floor(Date.now() / 1000) - Math.max(PERIODS[period] * (input.tailLimit + 2), 7 * 86400)), to: Math.floor(Date.now() / 1000) + 86400 } : this.range(clock?.wallRange ?? input.range, binding);
    const limit = tail ? input.tailLimit + 1 : Math.ceil((range.to - range.from) / PERIODS[period]);
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 200000, 'RESOURCE_EXHAUSTED', 'Use a smaller native history range');
    const rows = []; let observedAt = Date.now(), freshness = 'live', warnings = [];
    try {
    await this.accountInfo(context);
    // Terminal history is end-exclusive and omits the closed flag. One successor
    // proves closure of the last requested bar without returning its future OHLC.
    const readTo = clock && input.includeForming === false && PERIODS[period] < 86400 ? range.to + PERIODS[period] : range.to;
    for (let start = range.from; start < readTo; start += tail ? readTo - range.from : PERIODS[period] * 2000) {
      const end = tail ? readTo : Math.min(readTo, start + PERIODS[period] * 2000);
      // Native latest-N truncation omits the current bar. Read the whole bounded
      // window, then select the requested tail; a truncated response is not live evidence.
      const nativeLimit = tail ? Math.ceil((end - start) / PERIODS[period]) + 2 : 5000;
      const data = await this.read('get_chart_history', { symbol: input.instrument.instrumentId, period, datetime_from: brokerISO(start), datetime_to: brokerISO(end), limit: nativeLimit }, context, tail ? 1000 : 0);
      check(data.ok !== false && Array.isArray(data.history) && data.history.length < nativeLimit, 'SOURCE_UNAVAILABLE', 'MT5 history is missing or truncated');
      rows.push(...data.history);
    }
    this.binding(context);
    this.mt5.market.cacheNativeBars?.(binding.server, input.instrument.instrumentId, period, rows, observedAt);
    } catch (cause) {
      this.binding(context);
      if (tail || !cacheFallback(cause) || context.signal?.aborted) throw cause;
      const cached = this.mt5.market.nativeBars?.(binding.server, input.instrument.instrumentId, period, range.from, range.to);
      if (!cached?.rows.length) throw cause;
      rows.push(...cached.rows); observedAt = cached.observedAt; freshness = 'stale'; warnings = [{ code: 'OFFLINE_CACHE', message: 'Returning the retained native observations; the current terminal read failed and coverage is incomplete.' }];
    }
    const unique = [...new Map(rows.map(row => [timeKey(sourceTime(row.time, binding.server)), row])).values()].sort((a, b) => timeKey(sourceTime(a.time, binding.server)) - timeKey(sourceTime(b.time, binding.server)));
    const seriesId = `mt5-series-${fingerprint([binding.sourceId, input.instrument, input.spec]).slice(0, 24)}`;
    const bars = unique.map((row, i) => mapBar(row, { ...binding, seriesId, spec: input.spec, nextOpenTime: unique[i + 1]?.time, revisions: this.revisions }))
      .filter(row => (input.includeForming !== false || row.isClosed) && (tail || within(row.openTime, clock && row.openTime.basis === 'wall' ? clock.wallRange : input.range)))
      .map(row => clock ? clock.utcBar(row) : row);
    const coverage = this.coverage(input.range ?? { from: sourceTime(range.from, binding.server), to: sourceTime(range.to, binding.server) }, bars);
    if (clock) {
      warnings.push(clock.warning);
      // For a contiguous intraday grid each observed closed bar proves one slot.
      // Overnight/weekend gaps and partial or offline captures remain explicit.
      const duration = PERIODS[period] * 1000, first = input.range.from.unixMs;
      if (freshness === 'live' && duration < 86400000 && bars.length > 0 && bars.length * duration === input.range.to.unixMs - first
        && bars.every((bar, i) => bar.isClosed && bar.openTime.unixMs === first + i * duration && bar.endTime.unixMs === first + (i + 1) * duration)) {
        coverage.complete = true;
        coverage.gaps = [];
      }
    }
    return { seriesId, instrument: input.instrument, spec: input.spec, bars: tail ? bars.slice(-input.tailLimit) : bars, coverage, _meta: { observedAt, freshness, warnings } };
  }
  async queryBars(input, context) {
    this.binding(context, null, input.instrument); const from = Date.now();
    check(['forward', 'backward'].includes(input.direction ?? 'forward'), 'INVALID_ARGUMENT', 'Bars direction must be forward or backward');
    const result = await this.pages.read(input, context.bindingId, async () => {
      const { bars, _meta, ...data } = await this.bars(input, context);
      return { ...data, items: input.direction === 'backward' ? bars.toReversed() : bars, observedAt: _meta.observedAt, freshness: _meta.freshness, warnings: _meta.warnings };
    });
    const { observedAt, freshness, warnings, ...data } = result; data.page.items.sort((a, b) => timeKey(a.openTime) - timeKey(b.openTime));
    return { data, meta: { ...meta(from, [...nativeWarnings, ...warnings], freshness), observedAt } };
  }
  async subscribeBars(input, context) {
    check(!input.resumeToken, 'RESUME_EXPIRED', 'MT5 polling resumes with a new snapshot');
    check(Number.isSafeInteger(input.tailLimit) && input.tailLimit > 0 && input.tailLimit <= 2000, 'INVALID_ARGUMENT', 'Live tail must contain between 1 and 2000 bars');
    const read = async () => { const { _meta, ...data } = await this.bars(input, context, true); return data; }, snapshot = await read();
    return pollSubscription({ snapshot, read, intervalMs: this.mt5.options?.market?.intervalMs ?? 1000, context,
      events: (old, next) => {
        const prior = new Map(old.bars.map(bar => [bar.id, bar]));
        const changed = next.bars.filter(bar => bar.revision !== prior.get(bar.id)?.revision);
        const closed = changed.filter(bar => bar.isClosed && prior.get(bar.id)?.isClosed === false);
        return [...(changed.length ? [{ type: 'bars.upsert', payload: { seriesId: next.seriesId, bars: changed } }] : []), ...closed.map(bar => ({ type: 'bars.closed', payload: { seriesId: next.seriesId, barId: bar.id, revision: bar.revision, closureId: `${next.seriesId}:${bar.id}:closed` } }))];
      } });
  }
}

export class MT5AccountProvider extends NativeProvider {
  async listAccounts(input, context) {
    const from = Date.now(), binding = this.binding(context);
    const result = await this.pages.read(input, context.bindingId, async () => ({ items: [mapAccountSummary((await this.accountInfo(context)).account, { ...binding, connectionId: binding.connection.id })], observedAt: Date.now() }));
    return { data: result.page, meta: { ...meta(from), observedAt: result.observedAt } };
  }
  async snapshot(input, context) {
    const from = Date.now(), binding = this.binding(context, input.account), { account, terminal } = await this.accountInfo(context);
    const observedAt = Date.now();
    return { data: mapAccountSnapshot(account, { ...binding, terminal, connectionId: binding.connection.id, observedAt, snapshotId: randomUUID() }), meta: meta(from, nativeWarnings) };
  }
  async open(input, context) {
    const binding = this.binding(context, input.account), info = await this.accountInfo(context), data = await this.read('get_trading_open_positions', { include_orders: true }, context, 1000);
    check(Array.isArray(data.positions) && Array.isArray(data.orders), 'SOURCE_UNAVAILABLE', 'The native account response omitted positions or working orders');
    return { binding: { ...binding, currency: info.account.currency, revisions: this.revisions }, info, data };
  }
  async queryPositions(input, context) {
    const from = Date.now(); this.binding(context, input.account);
    const result = await this.pages.read(input, context.bindingId, async () => {
      const { data, binding } = await this.open(input, context);
      return { items: data.positions.map(row => mapPosition(row, binding)).filter(row => !input.instruments?.length || input.instruments.some(ref => ref.sourceId === row.instrument.sourceId && ref.instrumentId === row.instrument.instrumentId)), observedAt: Date.now() };
    });
    return { data: result.page, meta: { ...meta(from, nativeWarnings), observedAt: result.observedAt } };
  }
  async nativeHistory(input, context) {
    const binding = this.binding(context, input.account), { account } = await this.accountInfo(context);
    const requestedRange = await this.historyRange(input, context, binding);
    const range = this.range(requestedRange, binding);
    const orders = [], deals = [];
    const read = async (from, to) => {
      const data = await this.read('get_trading_history_orders', { datetime_from: brokerISO(from), datetime_to: brokerISO(to), include_orders: true, include_deals: true, limit: 5000 }, context);
      check(Array.isArray(data.orders) && Array.isArray(data.deals), 'SOURCE_UNAVAILABLE', 'The native source omitted historical orders or deals');
      if (data.orders.length >= 5000 || data.deals.length >= 5000) { check(to - from > 1, 'RESOURCE_EXHAUSTED', 'A native history second exceeds the source limit'); const middle = Math.floor((from + to) / 2); await read(from, middle); await read(middle, to); return; }
      orders.push(...data.orders); deals.push(...data.deals);
      check(orders.length + deals.length <= 200000, 'RESOURCE_EXHAUSTED', 'Use a smaller account-history range');
    };
    await read(range.from, range.to); this.binding(context, input.account);
    return { binding: { ...binding, currency: account.currency, revisions: this.revisions }, orders, deals, requestedRange };
  }
  async queryOrders(input, context) {
    check(['working', 'history', 'all'].includes(input.scope), 'INVALID_ARGUMENT', 'Order scope must be working, history or all');
    const from = Date.now(); this.binding(context, input.account);
    check(['working', 'history', 'all'].includes(input.scope), 'INVALID_ARGUMENT', 'An order scope is required');
    const result = await this.pages.read(input, context.bindingId, async () => {
      const rows = []; let requestedRange = input.range;
      if (input.scope !== 'history') { const { data, binding } = await this.open(input, context); rows.push(...data.orders.map(row => mapOrder(row, binding))); }
      if (input.scope !== 'working') { const history = await this.nativeHistory(input, context); requestedRange = history.requestedRange; rows.push(...history.orders.map(row => mapOrder(row, history.binding)).filter(row => within(row.createdAt, requestedRange))); }
      const items = [...new Map(rows.map(row => [row.id, row])).values()].filter(row => !input.instruments?.length || input.instruments.some(ref => ref.sourceId === row.instrument.sourceId && ref.instrumentId === row.instrument.instrumentId)).sort((a, b) => timeKey(a.createdAt) - timeKey(b.createdAt) || a.id.localeCompare(b.id));
      return { items, ...(requestedRange ? { coverage: this.coverage(requestedRange, items, row => row.createdAt) } : {}), observedAt: Date.now() };
    });
    const { observedAt, ...data } = result; return { data, meta: { ...meta(from, nativeWarnings), observedAt } };
  }
  async history(input, context, ledger) {
    const from = Date.now(); this.binding(context, input.account);
    const result = await this.pages.read(input, context.bindingId, async () => {
      const { deals, binding, requestedRange } = await this.nativeHistory(input, context);
      const traded = row => ['buy', 'sell', '0', '1', 'deal_type_buy', 'deal_type_sell'].includes(String(row.action ?? row.type).toLowerCase());
      const mapped = deals.filter(row => ledger ? !traded(row) : traded(row)).map(row => ledger ? mapLedgerEntry(row, binding) : mapFill(row, binding)).filter(Boolean).filter(row => within(row.time, requestedRange));
      const items = [...new Map(mapped.map(row => [row.id, row])).values()].filter(row => ledger ? !input.kinds?.length || input.kinds.includes(row.kind) : (!input.instruments?.length || input.instruments.some(ref => ref.sourceId === row.instrument.sourceId && ref.instrumentId === row.instrument.instrumentId)) && (!input.orderIds?.length || row.orderId.status === 'value' && input.orderIds.includes(row.orderId.value))).sort((a, b) => timeKey(a.time) - timeKey(b.time) || a.id.localeCompare(b.id));
      return { items, coverage: this.coverage(requestedRange, items, row => row.time), observedAt: Date.now() };
    });
    const { observedAt, ...data } = result; return { data, meta: { ...meta(from, [...nativeWarnings, { code: 'NATIVE_RETENTION_UNKNOWN', message: 'The terminal returned this bounded history; broker retention and internal gaps cannot be certified.' }]), observedAt } };
  }
  queryFills(input, context) { return this.history(input, context, false); }
  queryHistory(input, context) { return this.history(input, context, true); }
  async subscribeAccount(input, context) {
    check(!input.resumeToken, 'RESUME_EXPIRED', 'MT5 account polling resumes with a new snapshot');
    check(Array.isArray(input.topics) && input.topics.length > 0 && input.topics.every(topic => ['snapshot', 'positions', 'orders'].includes(topic)), 'UNSUPPORTED_CAPABILITY', 'Live account topics are snapshot, positions and orders; fills and history use bounded historical queries');
    const read = async () => {
      const { data, binding, info } = await this.open(input, context), state = { account: input.account, coverage: input.topics.map(topic => ({ topic, complete: false })) };
      if (input.topics.includes('snapshot')) state.snapshot = mapAccountSnapshot(info.account, { ...binding, terminal: info.terminal, connectionId: binding.connection.id, observedAt: Date.now(), snapshotId: randomUUID() });
      if (input.topics.includes('positions')) state.positions = data.positions.map(row => mapPosition(row, binding));
      if (input.topics.includes('orders')) state.orders = data.orders.map(row => mapOrder(row, binding));
      return state;
    };
    const snapshot = await read();
    return pollSubscription({ snapshot, read, intervalMs: this.mt5.options?.account?.intervalMs ?? 2000, context, events: (old, next) => {
      for (const topic of ['positions', 'orders']) if (old[topic]?.some(row => !next[topic].some(current => current.id === row.id))) {
        error('SNAPSHOT_REQUIRED', 'A native current position/order disappeared. Refresh the current snapshot; one missing poll does not prove a close or cancellation.');
      }
      return [
      ...(next.snapshot ? [{ type: 'account.snapshot', payload: next.snapshot }] : []),
      ...(next.positions ? [{ type: 'positions.upsert', payload: { items: next.positions } }] : []),
      ...(next.orders ? [{ type: 'orders.upsert', payload: { items: next.orders } }] : []),
    ]; } });
  }
}

export const marketDescriptor = { id: 'market', contract: 'sesame.market', versions: ['1.0.0'], capabilities: ['instruments.search', 'instruments.describe', 'bars.history', 'bars.subscribe','quotes.subscribe'], connection: { required: false }, transportMode: 'poll', minPollIntervalMs: 1000, priceBases: ['bid'], adjustments: ['none'], sessions: ['all'] };
export const accountDescriptor = { id: 'account', contract: 'sesame.account', versions: ['1.0.0'], capabilities: ['accounts.list', 'account.snapshot', 'positions.query', 'orders.query', 'fills.query', 'history.query', 'account.subscribe'], connection: { required: false }, transportMode: 'poll', minPollIntervalMs: 2000, liveTopics: ['snapshot', 'positions', 'orders'] };
