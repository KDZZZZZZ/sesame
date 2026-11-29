import { canonical, check, digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { recheckNews } from './online-news.js';

const broker = 'sesame/portfolio-execution#portfolio_online_order';
const positive = value => typeof value === 'string' && value.length <= 40
  && /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && Decimal.compare(value, '0') > 0;
const eventKinds = new Set(['timer', 'quote', 'bar_closed', 'semantic_event', 'model_result', 'data_update', 'order_update']);
const exact = (a, b) => a != null && b != null && canonical(a) === canonical(b);

export const onlineOrderId = (ownerSessionId, instanceId) => 'online-' + digest([ownerSessionId, instanceId]).slice(7);

function owner(host, plan, op) {
  const { kind, sessionId, ownerSessionId } = host.context;
  check(typeof plan.id === 'string' && plan.id.length > 0 && plan.ownerSessionId
    && (kind === 'main' && sessionId === plan.ownerSessionId || kind === 'subagent' && ownerSessionId === plan.ownerSessionId),
  'The strategy instance belongs to another conversation', 'FORBIDDEN');
  check(op.id === onlineOrderId(plan.ownerSessionId, plan.id), 'Unexpected strategy instance operation ID', 'IDEMPOTENCY_CONFLICT');
  return { instance_id: plan.id, operation_id: op.id, account: plan.spec.account };
}

function request(plan, op) {
  const spec = plan.spec, { event, intent } = op;
  check(spec.account?.server && spec.account?.accountId && spec.account?.revision && spec.instrument?.sourceId && spec.instrument?.instrumentId,
    'The instance needs the pinned MT5 account and instrument', 'INVALID_ARGUMENT');
  check(['check', 'demo_submit'].includes(spec.mode), 'Choose a non-sending check or an explicitly authorized demo submission', 'INVALID_ARGUMENT');
  check(eventKinds.has(event?.kind) && typeof event.id === 'string' && event.id.length > 0 && Number.isSafeInteger(event.at)
    && Number.isSafeInteger(spec.startAt) && Number.isSafeInteger(spec.expiresAt) && event.at >= spec.startAt && event.at < spec.expiresAt
    && Number.isSafeInteger(op.expiresAt) && op.expiresAt > event.at && op.expiresAt <= spec.expiresAt,
  'Decision time is outside the pinned strategy window', 'SIGNAL_EXPIRED');
  check(intent?.kind === 'order_intent' && typeof spec.programDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(spec.programDigest)
    && intent.programDigest === spec.programDigest && intent.eventId === event.id && Date.parse(intent.asOf) === event.at
    && intent.symbol === spec.instrument.instrumentId && intent.quantityUnit === 'lots' && positive(intent.quantity)
    && ['buy', 'sell'].includes(intent.side) && ['market', 'limit'].includes(intent.orderType)
    && (intent.orderType === 'limit' ? positive(intent.price) : intent.price == null),
  'Order intent differs from the committed strategy event, instrument, or native lot contract', 'SOURCE_DATA_INVALID');
  const grant = spec.authorization;
  if (spec.mode === 'demo_submit' || grant) {
    check((spec.mode !== 'demo_submit' || grant?.userAuthorized === true) && grant?.side === intent.side
      && Array.isArray(grant.orderTypes) && grant.orderTypes.includes(intent.orderType)
      && positive(grant.maxLots) && Decimal.compare(intent.quantity, grant.maxLots) <= 0 && positive(grant.priceLimit),
    'Intent exceeds the strategy instance trading authority', 'FORBIDDEN');
    if (intent.orderType === 'limit') check(intent.side === 'buy' ? Decimal.compare(intent.price, grant.priceLimit) <= 0
      : Decimal.compare(intent.price, grant.priceLimit) >= 0, 'Limit price exceeds the instance authority', 'PRICE_LIMIT');
  }
  return { action: spec.mode === 'check' ? 'check' : 'submit', instrument: spec.instrument,
    event_id: event.id, event_kind: event.kind, event_at: event.at, expires_at: Math.min(op.expiresAt, event.at + 60000),
    order_type: intent.orderType, side: intent.side, quantity: intent.quantity,
    ...(intent.orderType === 'limit' ? { limit_price: intent.price } : {}),
    ...(grant ? { price_limit: grant.priceLimit } : {}), ...(spec.mode === 'demo_submit' ? { user_authorized: true } : {}) };
}

function checked(plan, op, record) {
  check(record?.id === op.id && record.instanceId === plan.id && exact(record.account, plan.spec.account)
    && typeof record.status === 'string' && [true, false, null].includes(record.submission_attempted),
  'Unrelated online MT5 ledger receipt', 'SOURCE_DATA_INVALID');
  const native = record.broker?.native;
  const error = record.error ?? record.broker?.error ?? (record.mode === 'check' && record.status === 'rejected' && native
    ? { code: 'NATIVE_ORDER_CHECK_REJECTED', message: 'MT5 order_check ' + native.retcode + ' ' + (native.comment ?? '') } : undefined);
  return { status: record.status, operationId: op.id, submissionAttempted: record.submission_attempted, receipt: record, ...(error ? { error } : {}) };
}

async function newsExpiry(host, plan, op, expiresAt, signal) {
  const witnesses = op.evidence?.newsGates ?? [];
  const gates = Object.entries(plan.checkpoint?.modelGates ?? {}).filter(([node]) => Object.hasOwn(plan.spec.newsInputs, node));
  check(Array.isArray(witnesses) && witnesses.length === gates.length, 'Order reservation lost its news decision evidence', 'SOURCE_DATA_INVALID');
  for (const [node, gate] of gates) {
    const pinned = witnesses.find(row => row.node === node);
    check(pinned && gate.status === 'completed' && pinned.requestKey === gate.requestKey &&
      Number.isSafeInteger(gate.expiresAt) && Number.isSafeInteger(pinned.validUntil),
    'Order reservation no longer matches the completed news decision', 'SOURCE_DATA_INVALID');
    const current = await recheckNews(host, plan.spec.newsInputs[node], op.event.at, signal);
    check(Number.isSafeInteger(current), 'Missing current news freshness bound', 'SOURCE_UNAVAILABLE');
    expiresAt = Math.min(expiresAt, gate.expiresAt, pinned.validUntil, current);
  }
  return expiresAt;
}

// Only the runtime calls this function, after persisting the program step, original event and one-shot reservation.
export async function executeOnlineOrder(host, plan, op, signal) {
  const binding = owner(host, plan, op);
  let args;
  try {
    args = request(plan, op);
    const now = Date.now();
    check(now >= args.event_at && now < args.expires_at, 'Original strategy event has expired', 'SIGNAL_EXPIRED');
    if (plan.spec.newsInputs) {
      args.expires_at = await newsExpiry(host, plan, op, args.expires_at, signal);
      signal?.throwIfAborted();
      check(Date.now() < args.expires_at, 'News decision expired before the order could be dispatched', 'SIGNAL_EXPIRED');
    }
  } catch (error) {
    return { status: 'rejected', operationId: op.id, submissionAttempted: false, error: { code: error.code, message: error.message } };
  }
  return checked(plan, op, await invokeValue(host, broker, { ...binding, ...args }, { signal, operationId: op.id }));
}

export async function recoverOnlineOrder(host, plan, op, signal) {
  const binding = owner(host, plan, op);
  try {
    const result = await invokeValue(host, broker, { ...binding, action: 'status' }, { signal });
    return checked(plan, op, result);
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error;
    return { status: 'outcome_unknown', operationId: op.id, submissionAttempted: plan.spec.mode === 'check' ? false : null,
      error: { code: 'NOT_FOUND', message: 'No retained receipt for this operation. Reconcile the original ID.' } };
  }
}

