import { canonical, check, digest, eventRef } from './normalize.js';
import { publishFiles } from './storage.js';

async function readFrozen(host,ref,entry,signal) {
  const chunks=[];let offset=0,total;
  do {
    signal?.throwIfAborted();
    const page=await host.resources.read(ref,{part:'content',entry,offset,length:262144,encoding:'base64'},{signal});
    const bytes=Buffer.from(page.content,'base64');
    check(Number.isSafeInteger(page.total) && page.total>0 && page.total<=32*1024*1024 &&
      (total===undefined || total===page.total) && bytes.length>0 && offset+bytes.length<=page.total,
      'CONTENT_UNAVAILABLE','The frozen news artifact cannot be read in full.');
    chunks.push(bytes);offset+=bytes.length;total=page.total;
  }while(offset<total);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Publish the side input accepted by strategy_development_verify and native Backtrader.
// The source window was frozen with the model consumer's field permissions.
export async function publishReplayData(host,{windowRef,manifest},signal,recheck) {
  const [fixed,values]=await Promise.all(['window.json','rows.json'].map(entry=>readFrozen(host,windowRef,entry,signal)));
  const counts=manifest.materialization,items=fixed.items;
  check(canonical(fixed.manifest)===canonical(manifest) && counts.materializedCount===counts.observedEligibleCount &&
    items.length===values.length && values.length===counts.materializedCount,'CONTENT_UNAVAILABLE','The frozen revision set is incomplete.');
  check(items.length<=100000,'RESOURCE_BUDGET_EXCEEDED','Narrow the replay window to the native side-input row limit.');
  const iso=t=>new Date(t).toISOString();
  const rows=items.map(({event},i)=>{
    const row=values[i];
    const journalSequence=event.logPosition?.seq;
    check(canonical(eventRef(event))===canonical(row.ref) && row.availableAt===event.availableAt &&
      typeof journalSequence==='string' && /^(?:0|[1-9]\d*)$/.test(journalSequence),
      'SOURCE_DATA_INVALID','A frozen value has a different event identity or availability time.');
    return {id:digest([event.sourceId,event.eventId]),sourceId:event.sourceId,eventId:event.eventId,revision:event.revision,
      journalSequence,availableAt:iso(event.availableAt),eventTime:iso(event.publishedAt ?? event.availableAt),
      retracted:event.changeKind==='retracted',topics:event.topics ?? [],title:row.title,content:row.content,
      ...(row.publisher ? {publisher:row.publisher,sourceUrl:row.sourceUrl} : {}),...(row.attribution ? {attribution:row.attribution} : {})};
  });
  // SQLite journal positions may exceed JavaScript's lossless JSON integer range.
  // Rank the rows after an exact journal-order comparison for native Backtrader.
  rows.sort((a,b)=>Date.parse(a.availableAt)-Date.parse(b.availableAt) || a.journalSequence.length-b.journalSequence.length ||
    (a.journalSequence<b.journalSequence?-1:a.journalSequence>b.journalSequence?1:0));
  rows.forEach((row,sequence)=>{row.sequence=sequence;});
  // The manifest describes coverage as of the freeze. Native Backtrader applies
  // a fixed coverage declaration at every clock tick, including earlier ones.
  const coverage={complete:false,from:iso(manifest.window.startAt),to:iso(manifest.window.endAt),gaps:[]};
  const columns=new Set();
  for(const row of rows) for(const key of Object.keys(row)) columns.add(key);
  const content={format:'json-rows',path:'rows.json',rowCount:rows.length,columns:Array.from(columns,key=>({key})),coverage,
    provenance:{kind:'derived',origin:'derived',references:[windowRef],coverage}};
  const bytes=Buffer.from(JSON.stringify(rows));
  check(bytes.length<=8*1024*1024,'RESOURCE_BUDGET_EXCEEDED','Narrow the replay window to the native side-input byte limit.');
  recheck();
  return publishFiles(host,{kind:'data',schemaVersion:'1.0.0',content,operation:'news-replay-v2-'+windowRef.digest.slice(7),
    files:[{name:'rows.json',bytes,mediaType:'application/json'}],dependencies:[windowRef],signal,beforePublish:recheck});
}
