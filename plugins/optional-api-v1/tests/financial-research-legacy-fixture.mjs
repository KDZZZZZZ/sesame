import { randomUUID } from 'node:crypto';
import { records } from '../packages/financial-research/records.js';
import { publishRows } from '../packages/financial-research/resource-files.js';

// Build the exact public identifiers, files and private records emitted by the retired event acquisition path.
export async function legacySnapshot(host,kind='news') {
  const id='financial-research-'+randomUUID(),rawId=id+'-raw',repo=records(host),time='2026-10-01T12:00:00.000Z';
  const series={id:'DGS10',title:'Ten year yield',units:'Percent',frequency:'Daily',last_updated:time,retrieved_at:time};
  const data={title:'Archived observation',amount:'1.0000000000000001',token:'[redacted]'},query={kind,provider:kind==='macro'?'fred':'fmp'};
  const provenance={kind:'observed',query,retrieved_at:time,source_kind:'external',as_of:time,...(kind==='macro'?{series}:{})};
  const raw={id:rawId,title:'Historical raw snapshot',rows:[{raw:data}],provenance};
  const clean={id,title:'Historical normalized snapshot',rows:[{data,observed_at:time,available_at:time,content_available_at:time}],provenance,input_ids:[rawId]};
  const rawRef=await publishRows(host,raw,[]),ref=await publishRows(host,clean,[rawRef]);
  repo.put('datasets',{...raw,ref:rawRef,producer_plugin_id:host.context.pluginId});
  repo.put('datasets',{...clean,ref,producer_plugin_id:host.context.pluginId});
  repo.put('research_snapshots',{id,raw_dataset_id:rawId,query,retrieved_at:time,row_count:1,sources:[],coverage:{returned:1},warnings:[]});
  return {dataset_id:id,raw_dataset_id:rawId,ref,raw_ref:rawRef,provenance};
}
