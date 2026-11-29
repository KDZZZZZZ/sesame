import { randomUUID } from 'node:crypto';
import { capability } from '@sesame/plugin-sdk/capabilities';
import { check, canonical, digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { assertTradingTask, createTradingContext, verifyExecutionAuthorization } from '../tools/trading-context.js';
import { tradingPrepare } from './trading-prepare.js';
import { sourceIdentity } from './contract-mapping.js';
import { onlineController, assertOnlineOperation, onlineCheckCommand } from './online-controller.js';
import { EXECUTION_CONTRACT, amount, nativeTicket, pendingOrder, executionQuote, executionReceipt, pythonEnvelope, positionProjection, orderProjection, recoverOrderEvidence } from './execution-evidence.js';

const sameDomain = (a, b) => a?.accountId === b?.accountId && a?.server === b?.server;
const same = (a, b) => canonical(a) === canonical(b);
const result = value => ({ contract: EXECUTION_CONTRACT, backend: 'mt5', ...value });
const projection = (positions, orders, spec) => ({ positions: positionProjection(positions), orders: orderProjection(orders),
  ...(spec ? { priceStep: amount(spec.trade_tick_size || spec.point) } : {}) });

function tradingPermissions(summary, terminal, applicationTrading) {
  const permissions = { account: {}, terminal: {}, application: {}, blocked: [], unknown: [] };
  for (const [source, field, raw, required] of [
    ['account', 'trade_allowed', summary?.trade_allowed, true],
    ['account', 'trade_expert', summary?.trade_expert, true],
    ['terminal', 'trade_allowed', terminal?.trade_allowed, true],
    ['terminal', 'tradeapi_disabled', terminal?.tradeapi_disabled, false],
    ['terminal', 'connected', terminal?.connected, true],
    ['application', 'allow_trading', applicationTrading, true],
  ]) {
    const value = typeof raw === 'boolean' ? raw : null;
    permissions[source][field] = value;
    if (value === null) permissions.unknown.push(`${source}.${field}`);
    else if (value !== required) permissions.blocked.push(`${source}.${field}`);
  }
  // The existing tradeAllowed aggregate describes the four native trading switches.
  const nativeSwitch = path => path !== 'terminal.connected' && path !== 'application.allow_trading';
  permissions.tradeAllowed = permissions.blocked.some(nativeSwitch) ? false : permissions.unknown.some(nativeSwitch) ? null : true;
  return permissions;
}

/** Broker-specific mechanics live here. Portfolio owns decisions and its ledger;
 * this service owns SDK selectors, quote/permission proof and guarded dispatch. */
export function createExecutionAdapter(host, mt5, { now = Date.now, prepare = tradingPrepare } = {}) {
  const official = mt5.official, trading = createTradingContext(host, mt5, { now });
  const delegated = () => host.context.kind !== 'main';
  async function binding(execution) {
    const settings = await official.settings();
    check(settings?.account?.login && settings.account.server, 'MT5 account must already be configured', 'PREREQUISITE_REQUIRED');
    const account = { accountId: String(settings.account.login), server: settings.account.server, revision: String(settings.version) };
    if (!onlineController(host.context, execution)) assertTradingTask(host, account, false, true, execution);
    return { account, applicationTrading: settings.allow_trading };
  }
  async function identity(_args = {}, _signal, execution) {
    const { account } = await binding(execution);
    return result({ account });
  }
  async function readEnvelope(method, args, signal, retained) {
    signal?.throwIfAborted();
    const id = retained?.id ?? `execution-read-${randomUUID()}`;
    const command = await official.call({ server: 'python', tool: method, arguments: args, command_id: id }, retained?.owner ?? host.context.sessionId, signal);
    signal?.throwIfAborted();
    return pythonEnvelope(command, method, id, value => official.redact ? official.redact(value) : value);
  }
  const read = async (...args) => (await readEnvelope(...args)).result;
  async function nativeAccount(account, signal) {
    const summary = await read('account_info', {}, signal);
    check(String(summary.login) === account.accountId && summary.server === account.server, 'MT5 current account differs from configured account', 'ACCOUNT_MISMATCH');
    return summary;
  }
  async function current(account, signal, execution) {
    check(same((await identity({}, signal, execution)).account, account), 'MT5 account configuration changed during the operation', 'CONNECTION_CHANGED');
  }
  function snapshotValue(value, startedAt, receivedAt, prepared = false) {
    const { account, summary, terminal, spec, positions, orders, tick, quote_clock: clock } = value;
    check(String(summary?.login) === account.accountId && summary?.server === account.server, 'MT5 prepared native account differs from its binding', 'ACCOUNT_MISMATCH');
    const permissions = value.permissions;
    check(terminal?.connected === true, 'MT5 terminal.connected did not confirm a broker connection', 'SOURCE_UNAVAILABLE',
      { reason: 'terminal.connected', permissions });
    check(spec?.name === value.symbol && Array.isArray(positions) && Array.isArray(orders) && [...positions, ...orders].every(row => row?.symbol === value.symbol), 'Native symbol/positions/orders omitted or differ from the requested symbol', 'SOURCE_DATA_INVALID');
    const { tradeAllowed } = permissions;
    if (prepared) check(tradeAllowed === true, 'MT5 preparation did not establish native account and algorithmic trading permissions', 'TRADING_NOT_ALLOWED', { permissions });
    return result({ account, symbol: value.symbol, spec, positions, orders,
      projection: projection(positions, orders, spec), permissions,
      quote: executionQuote(tick, clock, account, { receivedAt, requestMs: prepared ? null : value.quoteRequestMs,
        ...(prepared ? { sourceReceivedAt: value.capturedAt, preparationRequestMs: receivedAt - startedAt } : {}) }),
      readStartedAt: value.readStartedAt ?? startedAt, capturedAt: receivedAt, captureMs: receivedAt - startedAt,
      accountSummary: { balance: summary.balance ?? null, equity: summary.equity ?? null, currency: summary.currency ?? null, tradeAllowed,
        nativeTradeMode: Number.isInteger(summary.trade_mode) ? summary.trade_mode : null },
      raw: { summary, terminal, tick, quote_clock: clock },
      ...(prepared ? { backendCapturedAt: value.capturedAt, preparation: value.preparation } : {}),
    });
  }
  async function snapshot(args, signal, execution) {
    const online = onlineController(host.context, execution);
    const scoped = args.online_observation === true && (online || host.context.kind === 'main') && args.symbol && args.expected_account;
    check((args.online_observation === undefined || scoped) && (args.expected_account === undefined || args.symbol === undefined || scoped),
      'A bound workflow may request only its declared snapshot scope', 'INVALID_ARGUMENT');
    if (online) check(scoped, 'Online observations require the exact account and broker symbol', 'FORBIDDEN');
    if (!args.symbol) {
      const value = await trading.context({ action: 'snapshot', history_days: args.history_days }, signal, execution, args.expected_account);
      return result({ ...value, projection: projection(value.positions, value.orders) });
    }
    const startedAt = now(), { account, applicationTrading } = await binding(execution);
    check(!args.expected_account || same(account, args.expected_account), 'MT5 observation account differs from the frozen binding', 'ACCOUNT_MISMATCH');
    // The strategy can read its quote and account while the terminal's trading switch is off.
    // Actual submissions always run the portfolio and native permission checks.
    if (!scoped || online && execution.provenance.caller.pluginId === 'sesame/portfolio-execution') {
      const catalog = await official.catalog('python', 'order_send', signal, host.context.sessionId);
      const order = catalog.items?.find(row => row.server === 'python')?.tools?.find(row => row.name === 'order_send');
      if (order?.callable === false && applicationTrading === false) {
        check(false, 'Sesame application.allow_trading=false', 'TRADING_NOT_ALLOWED',
          { reason: 'application.allow_trading', permissions: tradingPermissions(null, null, applicationTrading) });
      }
      check(order?.callable && order.inputSchema?.properties?.execution_guard, 'Use a connected MT5 Python SDK with execution_guard; a separate MCP quote connection does not establish Python readiness', 'PREREQUISITE_REQUIRED');
    }
    const summary = await nativeAccount(account, signal), terminal = await read('terminal_info', {}, signal);
    const permissions = tradingPermissions(summary, terminal, applicationTrading);
    check(terminal?.connected === true, 'MT5 terminal.connected did not confirm a broker connection', 'SOURCE_UNAVAILABLE',
      { reason: 'terminal.connected', permissions });
    const spec = await read('symbol_info', { symbol: args.symbol }, signal), positions = await read('positions_get', { symbol: args.symbol }, signal), orders = await read('orders_get', { symbol: args.symbol }, signal);
    const quoteStarted = now(), quote = await readEnvelope('symbol_info_tick', { symbol: args.symbol }, signal);
    await current(account, signal, execution);
    return snapshotValue({ account, symbol: args.symbol, summary, terminal, spec, positions, orders, tick: quote.result, quote_clock: quote.quote_clock, quoteRequestMs: now() - quoteStarted, permissions }, startedAt, now());
  }
  async function prepared(args, signal) {
    check(host.context.kind === 'main' && args.userAuthorized === true, 'Only the main conversation may prepare authorized manual trading', 'FORBIDDEN');
    const startedAt = now();
    const value = await prepare(host, mt5, { symbol: args.symbol, command_id: args.commandId, user_authorized: true, expected_account: args.account }, signal, { now });
    signal?.throwIfAborted(); const receivedAt = now();
    check(sameDomain(value?.account, args.account) && typeof value.account.revision === 'string' && value.account.revision.length > 0, 'MT5 preparation returned a different account', 'ACCOUNT_MISMATCH');
    check(value.preparation?.status === 'ready', 'MT5 preparation did not return a ready preparation receipt', 'SOURCE_DATA_INVALID');
    check(Number.isSafeInteger(value.readStartedAt) && Number.isSafeInteger(value.capturedAt) && value.capturedAt >= value.readStartedAt && value.capturedAt <= receivedAt, 'Prepared snapshot has invalid native capture timing', 'SOURCE_DATA_INVALID');
    const permissions = tradingPermissions(value.summary, value.terminal, official.config?.allow_trading);
    return snapshotValue({ ...value, symbol: args.symbol, permissions }, startedAt, receivedAt, true);
  }
  function nativeRequest(observation, args) {
    const { spec, symbol } = observation, volume = amount(args.quantity), limit = amount(args.price_limit);
    check(['buy', 'sell'].includes(args.side) && ['market', 'limit', 'close'].includes(args.action), 'Choose a supported order action and side', 'INVALID_ARGUMENT');
    check(args.action === 'limit' || args.limit_price === undefined, 'limit_price is only valid for limit orders', 'INVALID_ARGUMENT');
    const closing=args.action==='close' || args.action==='limit' && args.reduce_only===true;
    check(closing || args.position_id === undefined, 'position_id requires a closing order', 'INVALID_ARGUMENT');
    if (closing) check(nativeTicket(args.position_id), 'Close targets an exact MT5 position ticket', 'INVALID_ARGUMENT');
    if (args.action === 'limit') check(args.side === 'buy' ? Decimal.compare(amount(args.limit_price), limit) <= 0 : Decimal.compare(amount(args.limit_price), limit) >= 0, 'Limit price crossed authorized boundary', 'INVALID_ARGUMENT');
    check(Decimal.compare(volume, amount(spec.volume_min)) >= 0 && Decimal.compare(volume, amount(spec.volume_max)) <= 0 && Decimal.compare(Decimal.quantize(volume, amount(spec.volume_step), 'floor'), volume) === 0, 'Quantity violates native lot minimum, maximum or step', 'INVALID_ARGUMENT');
    check(Number.isFinite(Number(volume)) && Number(volume) > 0 && Decimal.compare(String(Number(volume)), volume) === 0, 'Native volume cannot represent this amount', 'INVALID_ARGUMENT');
    const fill = args.action === 'limit' ? 'ORDER_FILLING_RETURN' : Number(spec.filling_mode) & 2 ? 'ORDER_FILLING_IOC' : Number(spec.filling_mode) & 1 ? 'ORDER_FILLING_FOK' : Number(spec.trade_exemode) !== 2 ? 'ORDER_FILLING_RETURN' : null;
    check(fill, 'No supported native filling mode', 'UNSUPPORTED_CAPABILITY');
    const request = { action: args.action === 'limit' ? 'TRADE_ACTION_PENDING' : 'TRADE_ACTION_DEAL', symbol, volume: Number(volume),
      type: args.side === 'buy' ? args.action === 'limit' ? 'ORDER_TYPE_BUY_LIMIT' : 'ORDER_TYPE_BUY' : args.action === 'limit' ? 'ORDER_TYPE_SELL_LIMIT' : 'ORDER_TYPE_SELL',
      type_filling: fill, type_time: 'ORDER_TIME_GTC', deviation: 0, comment: args.remark };
    if (args.action === 'limit') request.price = Number(args.limit_price);
    if (closing) request.position = args.position_id;
    if (args.stop_loss !== undefined) request.sl = Number(amount(args.stop_loss));
    if (args.take_profit !== undefined) request.tp = Number(amount(args.take_profit));
    return request;
  }
  function orderRequest(observation, args) {
    const request = nativeRequest(observation, args), symbol = observation.symbol;
    check(observation.quote.clock?.status === 'verified' && typeof observation.quote.clock.ruleRevision === 'string' && observation.quote.clock.ruleRevision.length > 0, 'MT5 order requires verified quote-clock provenance', 'QUOTE_CLOCK_UNVERIFIED');
    const guard = { observed_at: observation.quote.sourceTimeMs, expires_at: observation.expiresAt, max_quote_age_ms: 5000, max_quote_to_send_ms: 1000, price_limit: args.price_limit,
      quote_clock_revision: observation.quote.clock.ruleRevision, side: args.side, expected_account: observation.account.accountId, expected_server: observation.account.server };
    if (args.expected_demo_account !== undefined) {
      check(same(args.expected_demo_account, observation.account) && observation.accountSummary?.nativeTradeMode === 0,
        'Exact native MT5 demo account required for this test order', 'ACCOUNT_MISMATCH');
      check(args.expected_market_source === sourceIdentity(observation.account.server), 'Strategy data came from another broker server', 'INSTRUMENT_MISMATCH');
      const timestamp = now();
      check(Number.isSafeInteger(args.strategy_as_of) && Number.isSafeInteger(args.strategy_expires_at) && args.strategy_as_of <= timestamp
        && timestamp < args.strategy_expires_at && args.strategy_expires_at - args.strategy_as_of <= 60000, 'Original demo decision expired before native dispatch', 'SIGNAL_EXPIRED');
      guard.expires_at = Math.min(guard.expires_at, args.strategy_expires_at);
      guard.demo_only = true;
    }
    if (delegated() || args.expected_demo_account !== undefined) {
      const rows = observation.positions.filter(row => row.symbol === symbol);
      check(rows.length <= 1000, 'Position guard exceeds its bounded account snapshot', 'SOURCE_DATA_INVALID');
      guard.expected_positions = rows.map(row => { check(nativeTicket(row.ticket) && [0, 1].includes(Number(row.type)), 'Position guard needs exact MT5 tickets and sides', 'SOURCE_DATA_INVALID'); return { ticket: nativeTicket(row.ticket), type: Number(row.type), volume: amount(row.volume) }; });
    }
    return { server: 'python', tool: 'order_send', arguments: { request, execution_guard: guard }, command_id: args.backendCommandId };
  }
  async function checkOrder(args, signal, execution) {
    const online = onlineController(host.context, execution);
    check(args.online_check === true ? online : host.context.kind === 'main' && !args.recover_check,
      'MT5 strategy validation requires the main conversation or its bound online controller', 'FORBIDDEN');
    const { account } = await identity({}, signal, execution);
    check(same(args.account, account) && args.instrument?.sourceId === sourceIdentity(account.server), 'Account or market source differs from the selected MT5 binding', 'ACCOUNT_MISMATCH');
    const symbol = args.instrument.instrumentId;
    check(args.quantity_unit === 'lots' && ['market', 'limit'].includes(args.action), 'Use an absolute MT5 lot quantity and a supported market or limit intent', 'INVALID_ARGUMENT');
    const retained = online ? { owner: online, id: onlineCheckCommand(online, args.instance_id, args.operation_id) } : undefined;
    const remark = 'SCheck' + digest(args.operation_id).slice(7, 25);
    function receipt(validation, request, mode, tick) {
      check(Number.isInteger(validation.result.retcode), 'MT5 order_check returned no native retcode', 'SOURCE_DATA_INVALID');
      const evidence = validation.validation_evidence;
      return result({ operationId: args.operation_id, ...(retained ? { nativeCommandId: retained.id } : {}), account, symbol,
        status: validation.result.retcode === 0 ? 'validated' : 'rejected', nativeTradeMode: mode ?? null, createsOrder: false,
        submissionAttempted: false, checkedAt: evidence?.checkedAt ?? now(), request: evidence ? { ...request, price: evidence.price } : request,
        native: validation.result, lastError: validation.last_error, quote: evidence
          ? { bid: evidence.bid, ask: evidence.ask, rawTimeMs: evidence.rawTimeMs, clock: evidence.clock }
          : { bid: tick.result.bid, ask: tick.result.ask, rawTimeMs: tick.result.time_msc, clock: tick.quote_clock ?? null } });
    }
    if (args.recover_check) {
      const command = await official.command(retained.id, retained.owner);
      check(command.id === retained.id && command.conversation_id === retained.owner && command.server === 'python' && command.tool === 'order_check',
        'Original native command does not match the retained order check', 'SOURCE_DATA_INVALID');
      check(!['unknown','running'].includes(command.status), 'The original native check has no confirmed result', 'CHECK_OUTCOME_UNKNOWN');
      const validation = pythonEnvelope(command, 'order_check', retained.id), proof = validation.validation_evidence;
      const pending = args.action === 'limit', buy = args.side === 'buy';
      const expectedType = (pending ? 2 : 0) + (buy ? 0 : 1);
      const namedType = 'ORDER_TYPE_' + (buy ? 'BUY' : 'SELL') + (pending ? '_LIMIT' : '');
      check(proof?.nativeTradeMode === 0 && proof.clock?.accountId === account.accountId && proof.clock?.server === account.server
        && proof.request?.symbol === symbol && proof.request.comment === remark && [expectedType, namedType].includes(proof.request.type)
        && (!pending || Decimal.compare(amount(proof.request.price), args.limit_price) === 0) && Decimal.compare(amount(proof.request.volume), args.quantity) === 0,
      'Original checked request differs from the retained demo account, symbol or intent', 'SOURCE_DATA_INVALID');
      return receipt(validation, proof.request, 0);
    }
    const summary = await nativeAccount(account, signal);
    if (args.online_check === true) check(summary.trade_mode === 0, 'Online check requires a native demo account', 'DEMO_ACCOUNT_REQUIRED');
    const spec = await read('symbol_info', { symbol }, signal);
    check(spec?.name === symbol, 'Native terminal returned a different symbol', 'INSTRUMENT_MISMATCH');
    const tick = await readEnvelope('symbol_info_tick', { symbol }, signal);
    const price = args.action === 'limit' ? amount(args.limit_price) : amount(args.side === 'buy' ? tick.result.ask : tick.result.bid);
    if (args.online_check === true) {
      const when = now(), quote = executionQuote(tick.result, tick.quote_clock, account, { receivedAt: when });
      check(Number.isSafeInteger(args.event_at) && Number.isSafeInteger(args.expires_at) && args.event_at <= when && when < args.expires_at
        && args.expires_at - args.event_at <= 60000, 'Online event expired before order_check', 'SIGNAL_EXPIRED');
      check(quote.sourceTimeMs <= when && when - quote.sourceTimeMs <= 5000, 'Online order_check needs a fresh native quote', 'STALE_QUOTE');
      if (args.price_limit !== undefined) {
        const boundary = amount(args.price_limit), executable = args.side === 'buy' ? quote.ask : quote.bid;
        check([price, executable].every(value => args.side === 'buy' ? Decimal.compare(value, boundary) <= 0 : Decimal.compare(value, boundary) >= 0),
          'Native quote or pending order crossed the authorized price boundary', 'PRICE_LIMIT');
      }
    }
    const request = nativeRequest({ spec, symbol }, { ...args, price_limit: price, remark });
    request.price = Number(price);
    check(Number.isFinite(request.price) && Decimal.compare(price, String(request.price)) === 0, 'MT5 cannot represent the requested price', 'INVALID_ARGUMENT');
    const validationGuard = { expected_account: account.accountId, expected_server: account.server };
    if (args.online_check) validationGuard.online = { event_at: args.event_at, expires_at: args.expires_at, side: args.side,
      quote_clock_revision: tick.quote_clock.ruleRevision, ...(args.price_limit === undefined ? {} : { price_limit: args.price_limit }) };
    let validation;
    try { validation = await readEnvelope('order_check', { request, validation_guard: validationGuard }, signal, retained); }
    catch (error) {
      if (retained && !['returned','failed'].includes(error.details?.commandStatus) && error.details?.submission_attempted !== false) {
        throw Object.assign(new Error('Read the original native order_check receipt'), { code: 'CHECK_OUTCOME_UNKNOWN' });
      }
      throw error;
    }
    await current(account, signal, execution);
    return receipt(validation, request, summary.trade_mode, tick);
  }
  async function dispatch(request, account, action, signal, execution) {
    const task = assertTradingTask(host, account, true, false, execution);
    verifyExecutionAuthorization(task, action, request, now(), execution);
    return delegated() ? trading.order(request, signal, execution, action) : official.call(request, host.context.sessionId, signal);
  }
  async function submit({ observation, intent }, signal, execution) {
    let request;
    const owner = onlineController(host.context, execution);
    try {
      check(intent.user_authorized === true && observation.backend === 'mt5', 'An explicit matching execution intent is required', 'FORBIDDEN');
      await current(observation.account, signal, execution); request = orderRequest(observation, intent);
      if (owner) {
        assertOnlineOperation(owner, intent.online_instance_id, intent.operation_id, intent.backendCommandId);
        check(request.arguments.execution_guard.demo_only === true && ['market','limit'].includes(intent.action)
          && intent.remark === 'SMan' + digest(intent.operation_id).slice(7, 27), 'Online order needs its original guarded demo intent', 'FORBIDDEN');
      } else {
        const task = assertTradingTask(host, observation.account, true, false, execution);
        verifyExecutionAuthorization(task, 'mt5_execution_submit', request, now(), execution);
      }
    } catch (error) { error.details = { ...error.details, submission_attempted: false }; throw error; }
    if (owner) return executionReceipt(await official.call(request, owner, signal));
    return executionReceipt(await dispatch(request, observation.account, 'mt5_execution_submit', signal, execution));
  }
  async function command({ record }, signal, execution) {
    const { account } = await identity({}, signal, execution);
    check(sameDomain(account, record.account), 'Cannot recover against a different account or connection', 'CONNECTION_CHANGED');
    // A delegated task may never use a caller-supplied false planExecution to
    // escape its plan-bound command journal.
    check(!delegated() || record.planExecution === true, 'Delegated recovery requires a retained plan command', 'FORBIDDEN');
    const raw = record.planExecution ? await trading.command({ command_id: record.backendCommandId }, signal, execution) : await official.command(record.backendCommandId, host.context.sessionId);
    return executionReceipt(raw);
  }
  async function recover({ record, expectedCurrent }, signal, execution) {
    const { account } = await identity({}, signal, execution);
    check(sameDomain(account, record.account), 'Cannot recover against a different account or connection', 'CONNECTION_CHANGED');
    check(!expectedCurrent || same(account, expectedCurrent), 'Configuration changed before recovery reads', 'CONNECTION_CHANGED');
    const owner = onlineController(host.context, execution);
    if (owner) {
      assertOnlineOperation(owner, record.onlineInstanceId, record.id, record.backendCommandId);
      check(record.conversationId === owner && same(record.account, account), 'Recovery requires its original owner and account revision', 'FORBIDDEN');
    } else check(!delegated() || record.planExecution === true, 'Delegated recovery requires a retained plan command', 'FORBIDDEN');
    let raw;
    try {
      raw = record.planExecution ? await trading.command({ command_id: record.backendCommandId }, signal, execution) : await official.command(record.backendCommandId, owner ?? host.context.sessionId);
    } catch (error) {
      if (!owner || record.kind !== 'order' || record.action !== 'limit' || error.code !== 'NOT_FOUND') throw error;
      // This is a retained lookup result. Continue reading the original account without dispatching a command.
      raw = { id: record.backendCommandId, status: 'not_found', error: { code: 'NOT_FOUND' } };
    }
    await nativeAccount(record.account, signal);
    const evidence = await recoverOrderEvidence(record, raw, (method, args) => read(method, args, signal), now);
    await nativeAccount(record.account, signal); await current(account, signal, execution);
    return result({ ...evidence, receipt: executionReceipt(raw) });
  }
  async function cancel({ record, operationId }, signal, execution) {
    let request, account;
    try {
      ({ account } = await identity({}, signal, execution));
      check(sameDomain(account, record.account), 'Cancellation account/connection changed', 'CONNECTION_CHANGED');
      check(record.action === 'limit', 'Cancellation requires a pending limit order', 'UNCONFIRMED_ORDER');
      check(!delegated() || record.planExecution === true, 'Delegated cancellation requires a retained plan command', 'FORBIDDEN');
      const original = record.planExecution ? await trading.command({ command_id: record.backendCommandId }, signal, execution) : await official.command(record.backendCommandId, host.context.sessionId);
      const [, orders] = await Promise.all([nativeAccount(record.account, signal), read('orders_get', { symbol: record.symbol }, signal)]);
      check(Array.isArray(orders), 'Native orders are missing', 'SOURCE_DATA_INVALID');
      const candidates = orders.filter(row => row.symbol === record.symbol && row.comment === record.remark && nativeTicket(row.ticket) !== null), knownId = nativeTicket(original.result?.result?.order);
      check(candidates.length === 1 && pendingOrder(candidates[0], record) && (knownId === null || nativeTicket(candidates[0].ticket) === knownId), 'A unique matching active pending order is required', 'UNCONFIRMED_ORDER');
      const ticket = nativeTicket(candidates[0].ticket);
      request = { server: 'python', tool: 'order_send', arguments: { request: { action: 'TRADE_ACTION_REMOVE', order: ticket }, cancellation_guard: {
        expected_account: record.account.accountId, expected_server: record.account.server, symbol: record.symbol, remark: record.remark, order: ticket, side: record.side } }, command_id: operationId };
      await current(account, signal, execution);
      verifyExecutionAuthorization(assertTradingTask(host, account, true, false, execution), 'mt5_execution_cancel', request, now(), execution);
    } catch (error) { error.details = { ...error.details, submission_attempted: false }; throw error; }
    return executionReceipt(await dispatch(request, account, 'mt5_execution_cancel', signal, execution));
  }
  return { identity, snapshot, check: checkOrder, prepare: prepared, submit, recover, command, cancel, nativeRequest, orderRequest };
}

export function createExecutionCapabilities(host, mt5) {
  const service = createExecutionAdapter(host, mt5);
  return Object.entries(service).map(([operation, execute]) => capability(`mt5_execution_${operation}`, execute));
}
