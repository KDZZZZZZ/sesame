import { closed, digest, entity, identifier, NewsError, publicValue, requireThat, validateInput } from './connectors/registry.js';
import { remoteFailure } from './transport.js';

// A one-page query is committed under a lease. Its receipt and event rows share the same transaction.
export async function fetchNews(controller,input,signal,execution,context={}) {
  const observed = () => controller.clock();
  const receipt = (data,error) => ({status:error?'blocked':'ok',action:'fetch',observedAt:observed(),data,errors:error?[error]:[]});
  let job, renewal, cancel;
  try {
    closed(input,['operation_id','channel_ref','query'],['operation_id','channel_ref']);
    identifier(input.operation_id,'operation_id',128);
    const ref=entity(input.channel_ref), query=input.query ?? {};
    publicValue(query);
    const channel=controller.catalog.channel(ref), source=controller.catalog.source(channel.spec.sourceRef);
    const entry=controller.registry.get(source.spec.connectorId);
    requireThat(entry.description.onDemandCapability.supported,'UNSUPPORTED_TRANSPORT','This connector does not provide on-demand reads.');
    validateInput(entry.description.onDemandCapability.inputSchema,query,'query');
    controller.catalog.resolveAccess([ref],'collect');
    const operation='demand:'+digest([execution?.provenance?.caller?.pluginId ?? 'agent',context.ownerSessionId ?? context.sessionId ?? null,input.operation_id]);
    const requestHash=digest({ref,query});
    const begun=controller.store.transaction(()=>{
      const prior=controller.prior(operation,requestHash);
      if(prior) return {prior};
      const reservation=controller.db.prepare('SELECT request_hash FROM news_fetch_requests WHERE operation=?').get(operation);
      requireThat(!reservation || reservation.request_hash===requestHash,'IDEMPOTENCY_CONFLICT','The fetch operation already has different parameters.');
      const lease=controller.claim(operation);
      requireThat(lease,'OPERATION_IN_PROGRESS','The fetch is already in progress.',{retryable:true});
      controller.db.prepare('INSERT OR IGNORE INTO news_fetch_requests(operation,request_hash) VALUES (?,?)').run(operation,requestHash);
      return {lease};
    });
    if (begun.prior) return begun.prior;
    job={...begun.lease,refs:[ref],abort:new AbortController()};
    cancel=()=>job.abort.abort(new NewsError('CANCELLED','The source read was cancelled.'));
    if(signal?.aborted) cancel(); else signal?.addEventListener('abort',cancel,{once:true});
    renewal=setInterval(()=>{try {controller.renew(job);} catch {job.abort.abort(new NewsError('LEASE_LOST','The source read lost its lease.'));}},Math.max(10,Math.floor(controller.leaseMs/3)));
    renewal.unref();
    const ctx=await controller.context(job,[ref],controller.requestTimeoutMs);
    const batch=await controller.call(job,ctx,'onDemandFetch',{query,budget:{maxDurationMs:controller.requestTimeoutMs,maxBytes:4*1024*1024}});
    requireThat(Array.isArray(batch?.envelopes) && batch.envelopes.length<=1000,'RESOURCE_BUDGET','The source read exceeds the one-page limit.');
    let final;
    await controller.commit(job,ctx,batch,'backfill',undefined,operation,(commit,observation)=>{
      final=receipt({sourceRef:source.ref,channelRef:ref,readCount:commit.readCount,insertedVersionCount:commit.insertedVersionCount,
        duplicateCount:commit.duplicateCount,lastCommittedPosition:commit.lastCommittedPosition,coverageEvidence:observation ?? null});
      controller.save(operation,requestHash,final);
    });
    return final;
  } catch(error) { return receipt(null,(error instanceof NewsError ? error : remoteFailure(error)).detail); }
  finally { if(job){clearInterval(renewal);signal?.removeEventListener('abort',cancel);controller.release(job);} }
}
