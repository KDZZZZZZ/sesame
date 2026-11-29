import { check, canonical, digest } from '@sesame/plugin-sdk/protocol';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { createService } from './service.js';
import { records } from './records.js';

const runner = 'sesame/strategy-development#online_strategy_run';
const endpoint = 'sesame/portfolio-execution#portfolio_online_order';
const unresolved = new Set(['preparing', 'submitting', 'outcome_unknown']);

function authorizedOwner(context, execution) {
  const { agent, caller, workflow, chain } = execution?.provenance ?? {};
  const { runId, sessionId, ownerSessionId } = context;
  check(context.kind === 'subagent' && !agent && runId && sessionId && ownerSessionId
    && workflow?.runId === runId && workflow.sessionId === sessionId && workflow.ownerSessionId === ownerSessionId
    && caller?.pluginId === 'sesame/strategy-development' && caller.capabilityId === runner && caller.runId === runId && caller.sessionId === sessionId
    && chain?.at(-2)?.capabilityId === runner && chain.at(-2).pluginId === caller.pluginId
    && chain.at(-1)?.capabilityId === endpoint && chain.at(-1).pluginId === 'sesame/portfolio-execution',
  'Only the instance owner\'s active native strategy controller may use this broker path', 'FORBIDDEN');
  return ownerSessionId;
}

// Both native reads and native writes have an owner-scoped, single-instance receipt,
// independent of the ephemeral workflow session that happened to run the event.
export async function onlineOrder(host, args, signal, execution) {
  const authorize = () => { signal?.throwIfAborted(); return authorizedOwner(host.context, execution); };
  const owner = authorize(), id = args.operation_id, instanceId = args.instance_id;
  check(typeof instanceId === 'string' && instanceId.length > 0 && id === 'online-' + digest([owner, instanceId]).slice(7),
    'Operation ID does not belong to this strategy instance', 'FORBIDDEN');
  const ledger = records(host), saved = () => ledger.get('online_operations', id, true);
  const current = saved();
  if (current) check(current.owner === owner && canonical(args.account) === canonical(current.account) && current.instanceId === instanceId,
    'Online order belongs to another account or owner', 'FORBIDDEN');
  const service = createService(host, { ownerConversationId: owner, online: { id: instanceId, authorize,
    event: { id: args.event_id, kind: args.event_kind, at: args.event_at } }, authorizeRequest: (_id, input) => { authorize(); return input; } });
  const update = (row, values) => ledger.transaction(() => {
    const latest = saved() ?? row;
    if (!unresolved.has(latest.status) && (unresolved.has(values.status)
      || (latest.broker?.checkedAt ?? 0) > (values.broker?.checkedAt ?? 0))) return latest;
    return ledger.put('online_operations', { ...latest, ...values });
  });
  function storeBrokerReceipt(row, receipt) {
    check(receipt?.id === id && receipt.conversationId === owner && receipt.symbol === row.symbol && receipt.side === row.side
      && receipt.quantity === row.quantity && receipt.backend === 'mt5' && (receipt.submission_attempted === false || canonical(receipt.account) === canonical(row.account)),
    'Portfolio returned an unrelated broker receipt', 'SOURCE_DATA_INVALID');
    return update(row, { status: receipt.status, submission_attempted: receipt.submission_attempted, broker: receipt });
  }
  async function runCheck(row, recovering = false) {
    const receipt = await invokeValue(host, 'sesame/mt5#mt5_execution_check',
      { ...row.checkInput, ...(recovering ? { recover_check: true } : {}) }, { signal });
    check(receipt.contract === 'sesame.execution-adapter/1' && receipt.backend === 'mt5' && receipt.operationId === id
      && canonical(receipt.account) === canonical(row.account) && receipt.symbol === row.symbol && receipt.nativeTradeMode === 0
      && receipt.createsOrder === false && receipt.submissionAttempted === false && ['validated','rejected'].includes(receipt.status),
    'MT5 returned an unrelated demo order check', 'SOURCE_DATA_INVALID');
    return update(row, { status: receipt.status, broker: receipt, error: null });
  }
  if (args.action === 'status') {
    check(current, 'No retained online operation. Inspect the original ID', 'NOT_FOUND');
    if (current.mode === 'check') {
      if (!unresolved.has(current.status) || !current.checkInput) return current;
      try { return await runCheck(current, true); }
      catch (error) {
        if (['NOT_FOUND', 'CHECK_OUTCOME_UNKNOWN'].includes(error.code)) return current;
        if (error.details?.submission_attempted === false) return update(current, { status: 'rejected', error: { code: error.code, message: error.message } });
        throw error;
      }
    }
    if (current.status === 'rejected') return current;
    try { return storeBrokerReceipt(current, await service.status({ operation_id: id, refresh: true }, signal)); }
    catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
      return { ...current, status: 'outcome_unknown', submission_attempted: null };
    }
  }
  const fingerprint = digest(args);
  if (current) {
    check(current.fingerprint === fingerprint, 'This instance already reserved a different order', 'IDEMPOTENCY_CONFLICT');
    return current;
  }
  check(args.action === 'check' || args.action === 'submit' && args.user_authorized === true && typeof args.price_limit === 'string',
    'Demo dispatch needs an authorized single order and a price boundary', 'FORBIDDEN');
  const timestamp = Date.now();
  check(Number.isSafeInteger(args.event_at) && Number.isSafeInteger(args.expires_at) && args.event_at <= timestamp && timestamp < args.expires_at
    && args.expires_at - args.event_at <= 60000, 'The originating strategy event has expired', 'SIGNAL_EXPIRED', { submission_attempted: false });
  const order = { operation_id: id, action: args.order_type, side: args.side, quantity: args.quantity,
    ...(args.order_type === 'limit' ? { limit_price: args.limit_price } : {}) };
  const checkInput = args.action === 'check' ? { ...order, account: args.account, instrument: args.instrument, quantity_unit: 'lots',
    online_check: true, instance_id: instanceId, event_at: args.event_at, expires_at: args.expires_at,
    ...(args.price_limit ? { price_limit: args.price_limit } : {}) } : undefined;
  const row = ledger.transaction(() => {
    // The initial read, validation and claim are synchronous in this process. The
    // transaction also serializes claims by another process sharing the ledger.
    const other = saved();
    if (other) return null;
    return ledger.put('online_operations', { id, owner, instanceId, account: args.account, mode: args.action, fingerprint, checkInput,
      symbol: args.instrument.instrumentId, side: args.side, quantity: args.quantity, eventId: args.event_id, eventAt: args.event_at, expiresAt: args.expires_at,
      status: 'outcome_unknown', submission_attempted: args.action === 'check' ? false : null });
  });
  if (!row) {
    const other = saved();
    check(other?.fingerprint === fingerprint, 'This instance already reserved a different order', 'IDEMPOTENCY_CONFLICT');
    return other;
  }
  try {
    if (args.action === 'check') return await runCheck(row);
    const receipt = await service.execute({ ...order, backend: 'mt5', symbol: args.instrument.instrumentId, user_authorized: true,
      price_limit: args.price_limit, expected_demo_account: args.account, expected_market_source: args.instrument.sourceId,
      strategy_as_of: args.event_at, strategy_expires_at: args.expires_at, online_instance_id: instanceId }, signal);
    return storeBrokerReceipt(row, receipt);
  } catch (error) {
    const notSent = args.action === 'check' || error.details?.submission_attempted === false;
    return update(row, { status: notSent && error.code !== 'CHECK_OUTCOME_UNKNOWN' ? 'rejected' : 'outcome_unknown', submission_attempted: notSent ? false : null,
      error: { code: error.code ?? 'SOURCE_UNAVAILABLE', message: String(error.message).slice(0, 1000) } });
  }
}

