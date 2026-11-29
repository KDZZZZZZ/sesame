import { canonical, check, digest } from '@sesame/plugin-sdk/protocol';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { publishRecord } from './plan-evidence.js';

const provider = 'sesame/news-stream#feed';
// A zero-length window requests an immediate evaluation. Matching subscriptions share one
// evaluation only when their trigger sets and observation bucket agree.
export function newsBatches(items,inputs,startAt) {
  const groups=new Map();
  for(const item of items) {
    const nodes=[...item.subscriptionIds].sort(),expired=item.availableAt<startAt;
    const interval=Math.min(...nodes.map(node=>inputs[node]?.trigger?.coalesceMs ?? 0));
    const bucket=interval>0?Math.floor(item.availableAt/interval):item.deliveryId;
    const key=canonical([nodes,bucket,expired,item.priority]);
    if(!groups.has(key))groups.set(key,{nodes,expired,items:[]});
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}
const capability = (name,source) => ({id:'sesame/news-stream#news_' + name,revision:source.revision});
const refKey = ref => JSON.stringify([ref.id, ref.revision]);
const success = result => {
  if (result.status === 'ok') return result.data;
  const error = result.errors?.[0];
  throw Object.assign(new Error(error?.message ?? 'News source is unavailable'), { code: error?.code ?? 'SOURCE_UNAVAILABLE' });
};
async function sourceReady(host, source, required) {
  check(source?.providerId === provider && source.binding?.requiredLookbackMs >= required &&
    source.binding.channelRefs?.length, 'Choose a discovered news source and pin the channel revisions and lookback', 'INVALID_BINDING');
  const catalog = await host.data.sources({ contract:'sesame.news/1', providerId:provider });
  check(catalog.items.some(item => item.available && item.ref.revision === source.revision), 'Pinned news source revision is unavailable', 'CAPABILITY_CHANGED');
}
const boundWatch = (host,source,signal) => host.data.watch({source,operation:'subscribeNews',input:{lookbackMs:0}},{signal});
export async function configureNews(host, declarations, modelNodes, signal) {
  if (!declarations) return {};
  const sources = new Map();
  for (const [node, spec] of Object.entries(declarations)) {
    check(modelNodes.includes(node), 'News input must name a declared model node', 'INVALID_ARGUMENT');
    await sourceReady(host, spec.source, spec.lookbackMs);
    sources.set(canonical(spec.source),spec.source);
    if (spec.trigger) {
      await sourceReady(host, spec.trigger.source, spec.trigger.coalesceMs);
      sources.set(canonical(spec.trigger.source),spec.trigger.source);
    }
  }
  for (const source of sources.values()) await (await boundWatch(host,source,signal)).close();
  return structuredClone(declarations);
}
async function freshChannels(host, source, maxAge, signal) {
  const refs = source.binding.channelRefs, validity = new Map();
  const record = (ref,h) => {
    const now = Date.now();
    const last = Math.max(h?.lastSuccessfulReadAt ?? -1, h?.heartbeatAt ?? -1);
    if (h?.observedState !== 'running' || last < 0 || last > now || now-last >= maxAge) return;
    const key = refKey(ref);
    validity.set(key,Math.max(validity.get(key) ?? 0,Math.min(Number.MAX_SAFE_INTEGER,last+maxAge)));
  };
  let cursor;
  do {
    const input = cursor ? {view:'channels',cursor,page_size:200} : {view:'channels',channel_refs:refs,include_health:true,page_size:200};
    const data = success(await invokeValue(host, capability('channels',source), input, {signal}));
    for (const item of data.items) {
      if (!refs.some(ref => refKey(ref) === refKey(item.ref))) continue;
      record(item.ref,item.health);
    }
    cursor = data.nextCursor;
  } while (cursor);
  const until = Math.min(...refs.map(ref=>validity.get(refKey(ref)) ?? 0));
  check(until>Date.now(), 'No fresh collector covers every pinned news channel', 'SOURCE_UNAVAILABLE');
  return until;
}

export async function recheckNews(host, configured, at, signal) {
  const source=configured.source;
  await sourceReady(host,source,configured.lookbackMs);
  // Bind against the current retention and access policy, including when dispatch runs
  // in a recovered workflow that no longer owns the evaluation's original watch.
  await (await boundWatch(host,source,signal)).close();
  const cutoff=Math.min(at,Date.now());
  success(await invokeValue(host,capability('query',source),{action:'query',page_size:1,
    request:{channelRefs:source.binding.channelRefs,window:{startAt:cutoff-1,endAt:cutoff},dataCutoffAt:cutoff}},{signal}));
  return freshChannels(host,source,configured.maxStalenessMs,signal);
}
export async function freezeNews(host, plan, row, event, signal, leases) {
  const spec = plan.spec.newsInputs?.[row.node];
  if (!spec) return null;
  await sourceReady(host,spec.source,spec.lookbackMs);
  await leases.pin(spec.source,signal);
  await freshChannels(host,spec.source,spec.maxStalenessMs,signal);
  const cutoff = event.at;
  const request = { channelRefs:spec.source.binding.channelRefs,window:{startAt:Math.max(0,cutoff-spec.lookbackMs),endAt:cutoff},
    dataCutoffAt:cutoff,timeBasis:'availableAt',revisionPolicy:spec.revisionPolicy ?? 'latest_as_of',
    representation:spec.representation, ...(spec.filter ? {filter:spec.filter}:{}) };
  const triggerRefs = (event.payload.newsNodes?.includes(row.node) || event.payload.newsNode === row.node) ? event.payload.triggerRefs ?? [] : [];
  const triggerRefsRef = (event.payload.newsNodes?.includes(row.node) || event.payload.newsNode === row.node) ? event.payload.triggerRefsRef ?? null : null;
  const evaluationId = digest([plan.id,row.requestKey,cutoff,triggerRefs,triggerRefsRef]);
  // Keep a larger immutable candidate pool than the final escaped model payload so a
  // long article can supply a bounded, traceable excerpt.
  const candidateBudget=Math.min(8*1024*1024,Math.max(256*1024,spec.modelInputBudget*4));
  const result = success(await invokeValue(host,capability('query',spec.source),{action:'freeze',operation_id:'strategy-'+evaluationId.slice(7),request,
    budget:{maxBytes:candidateBudget}}, {signal}));
  check(result.windowRef?.kind === 'news.window' && result.windowRef.schemaVersion === 'sesame.news.window/1' &&
    result.manifest?.dataCutoffAt === cutoff && result.manifest.representation === spec.representation &&
    canonical(result.manifest.channelRefs.map(refKey).sort()) === canonical(request.channelRefs.map(refKey).sort()),
    'Frozen news window differs from the evaluation', 'SOURCE_DATA_INVALID');
  check(result.manifest.coverage?.state !== 'gap','The frozen news window contains a recorded collection gap','SOURCE_UNAVAILABLE');
  const materialized = result.manifest.materialization;
  check(materialized.observedEligibleCount === materialized.materializedCount,
    'Eligible news could not be materialized within the window budget', 'MODEL_INPUT_BUDGET');
  check(materialized.materializedCount === 0 || materialized.missingContent.length < materialized.materializedCount,
    'The selected representation is unavailable for every record in this window', 'CONTENT_UNAVAILABLE');
  return { evaluationId,triggerRefs,...(triggerRefsRef ? {triggerRefsRef} : {}),
    sourceRevision:spec.source.revision,windowRef:result.windowRef,manifest:result.manifest,modelInputBudget:spec.modelInputBudget,candidateBudget };
}

// Pin lookback while the strategy window is observing. The journal remains the recovery
// authority if a watch overflows or the application restarts.
export function newsLeases(host) {
  const leases = new Map(), opening = new Map(), lifetime = new AbortController();
  async function connect(source,key) {
    const watch=await boundWatch(host,source,lifetime.signal);
    if (lifetime.signal.aborted) { await watch.close(); lifetime.signal.throwIfAborted(); }
    const lease={watch}; leases.set(key,lease);
    lease.done=(async()=>{
      try { for await(const frame of watch.events) { if(frame.type==='binding_invalidated') break; } }
      finally { try { await watch.close(); } finally { if(leases.get(key)===lease) leases.delete(key); } }
    })();
    lease.done.catch(()=>{});
  }
  async function pin(source,signal) {
    signal?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    const key=canonical(source);
    if(leases.has(key)) return;
    if(!opening.has(key)) opening.set(key,connect(source,key).finally(()=>opening.delete(key)));
    const pending=opening.get(key);
    if (!signal) return pending;
    // A poll's deadline bounds the wait, while the workflow owns the established binding.
    let stop;
    const cancelled=new Promise((_,reject)=>{
      stop=()=>reject(signal.reason); signal.addEventListener('abort',stop,{once:true});
      if(signal.aborted) stop();
    });
    try { await Promise.race([pending,cancelled]); } finally { signal.removeEventListener('abort',stop); }
  }
  return {
    pin,
    async retain(plan, signal) {
      for (const spec of Object.values(plan.spec.newsInputs ?? {})) {
        await pin(spec.source,signal);
        if (spec.trigger) await pin(spec.trigger.source,signal);
      }
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled(opening.values());
      const closing=[...leases.values()];
      await Promise.allSettled(closing.map(x=>x.watch.close()));
      await Promise.allSettled(closing.map(x=>x.done));
    },
  };
}
