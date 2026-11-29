import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { demand } from './common.js';
import { needsOrderCheck } from './reconcile.js';

const monitors=new Map(), workflow='sesame/active-trading#active_account_maintain';
function needsWork(repo,bindingId) {
  return repo.list('operations').some(o=>o.binding_id===bindingId && o.action!=='submit' && ['prepared','submitting','unknown','working'].includes(o.state)) ||
    repo.list('settlements').some(s=>s.binding_id===bindingId && s.pending) ||
    repo.list('protection').some(p=>p.binding_id===bindingId && p.state !== 'closed') ||
    repo.list('orders').some(o=>o.binding_id === bindingId && needsOrderCheck(o,Date.now()));
}
export function startMonitor(host,services) {
  const root=host.context.storageRoot;
  if (monitors.has(root)) return;
  const scope=new AsyncResource('sesame.active-trading.accounts'), shutdown=new AbortController(), running=new Map();
  const wake=()=>scope.runInAsyncScope(()=>{
    for (const b of services.repository.list('bindings')) {
      if (shutdown.signal.aborted || running.has(b.id) || !needsWork(services.repository,b.id)) continue;
      const work=(async()=>{
        const response=await host.capabilities.invoke(workflow,{binding_id:b.id},{signal:shutdown.signal,operationId:'account-watch-'+randomUUID(),task:{sessionId:b.owner,title:'账户成交与持仓保护',output:{type:'none'}}});
        demand(response.type === 'run','SOURCE_DATA_INVALID','Account monitor requires an owner-bound workflow');
        for (;;) {
          const r=await host.runs.wait(response.run,{until:'settled',timeoutMs:30000,signal:shutdown.signal});
          if (r.reason !== 'timeout') break;
        }
      })();
      running.set(b.id,work);
      work.catch(()=>{}).finally(()=>running.delete(b.id));
    }
  });
  const timer=setInterval(wake,2000); timer.unref?.();
  monitors.set(root,{shutdown,scope,timer,running}); wake();
}
export async function stopMonitor(host) {
  const m=monitors.get(host.context.storageRoot); if (!m) return;
  clearInterval(m.timer);m.shutdown.abort();await Promise.allSettled(m.running.values());m.scope.emitDestroy();monitors.delete(host.context.storageRoot);
}
export async function runMonitor(host,services,input,signal,execution) {
  const b=services.binding(input.binding_id), lineage=execution?.provenance;
  demand(host.context.kind === 'subagent' && !lineage?.agent && lineage?.caller?.pluginId === 'sesame/active-trading' && lineage.workflow?.runId === host.context.runId && lineage.workflow?.sessionId === host.context.sessionId && lineage.workflow?.ownerSessionId === b.owner && host.context.ownerSessionId === b.owner,'FORBIDDEN','Only the owner-bound account maintenance workflow may reconcile this binding');
  const ctl=monitors.get(host.context.storageRoot);
  demand(ctl,'PREREQUISITE_REQUIRED','Account monitor is not active');
  const stop=AbortSignal.any([signal,ctl.shutdown.signal]);
  while (!stop.aborted && needsWork(services.repository,b.id)) {
    await services.maintain(b.id,undefined,stop);
    await delay(3000,undefined,{signal:stop});
  }
  return {binding_id:b.id,state:'settled'};
}

