import { digest, check } from '@sesame/plugin-sdk/protocol';

const runner = 'sesame/strategy-development#online_strategy_run';
const portfolio = 'sesame/portfolio-execution#portfolio_online_order';
const direct = ['mt5_execution_snapshot', 'mt5_execution_check'];
const viaPortfolio = [...direct, 'mt5_execution_identity', 'mt5_execution_submit', 'mt5_execution_recover'];

export function onlineController(context, execution) {
  const { workflow, agent, caller, chain } = execution?.provenance ?? {};
  const { sessionId, runId, ownerSessionId } = context;
  if (context.kind !== 'subagent' || agent || !runId || !sessionId || !ownerSessionId || workflow?.runId !== runId
    || workflow.sessionId !== sessionId || workflow.ownerSessionId !== ownerSessionId
    || caller?.sessionId !== sessionId || caller.runId !== runId || !Array.isArray(chain)) return null;
  const target = chain.at(-1);
  if (target?.pluginId !== 'sesame/mt5') return null;
  const frames = caller.capabilityId === portfolio ? [runner, portfolio] : [runner];
  const permitted = frames.length === 2 ? viaPortfolio : direct;
  if (!permitted.some(name => target.capabilityId === 'sesame/mt5#' + name)) return null;
  const tail = chain.slice(-(frames.length + 1), -1);
  if (tail.length !== frames.length || !tail.every((frame, i) => frame.capabilityId === frames[i] && frame.pluginId === frames[i].split('#')[0])
    || caller.capabilityId !== frames.at(-1) || caller.pluginId !== tail.at(-1).pluginId) return null;
  return ownerSessionId;
}

function assertInstance(owner, instanceId, operationId) {
  check(typeof instanceId === 'string' && instanceId.length > 0 && instanceId.length <= 128
    && operationId === 'online-' + digest([owner, instanceId]).slice(7),
  'Native command differs from the online strategy owner and instance', 'FORBIDDEN');
}

export function assertOnlineOperation(owner, instanceId, operationId, commandId) {
  assertInstance(owner, instanceId, operationId);
  check(commandId === 'manual-' + digest(operationId).slice(7, 39), 'Unexpected native submit command ID', 'FORBIDDEN');
}

export function onlineCheckCommand(owner, instanceId, operationId) {
  assertInstance(owner, instanceId, operationId);
  return 'online-check-' + digest(operationId).slice(7, 39);
}

