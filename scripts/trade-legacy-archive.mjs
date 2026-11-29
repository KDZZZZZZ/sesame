import { DatabaseSync } from 'node:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function read(path,collection) {
  if(!existsSync(path)) return [];
  const db=new DatabaseSync(path,{readOnly:true});
  try {return db.prepare('SELECT value FROM records WHERE collection=? ORDER BY id').all(collection).map(row=>JSON.parse(row.value));}
  finally{db.close();}
}
const fields=(v,names)=>Object.fromEntries(names.filter(k=>v?.[k]!=null).map(k=>[k,v[k]]));
export function legacyArchive(workspace) {
  const root=join(resolve(workspace),'plugins','data','sesame');
  const execution=join(root,'portfolio-execution','execution.sqlite'),decision=join(root,'trading-decision','trading.sqlite');
  const commands=read(execution,'commands'), history=new Map();
  for(const c of commands){
    const evidence=c.evidence ?? {};
    for(const o of evidence.historicalOrders ?? [])history.set(JSON.stringify([c.account,o.ticket]),{kind:'native_history',
      ...fields(o,['ticket','state','volume_initial','volume_current','time_done'])});
    for(const f of evidence.deals ?? [])history.set(JSON.stringify([c.account,f.order]),{kind:'deal_history',
      ...fields(f,['order','ticket','position_id','entry','symbol','volume','price','commission','swap','profit','time'])});
  }
  const orders=commands.map(c=>{
    const ticket=c.receipt?.result?.result?.order, evidence=ticket && history.get(JSON.stringify([c.account,String(ticket)]));
    const proved=c.submission_attempted===false || evidence?.kind==='deal_history' || [2,4,5,6].includes(evidence?.state);
    return {...fields(c,['id','kind','backend','symbol','action','side','quantity','status','submission_attempted','createdAt','completedAt']),
      ...(ticket?{ticket:String(ticket)}:{}),evidence:evidence ?? null,terminal_witness:!!proved};
  });
  const runs=read(decision,'runs').map(row=>({...fields(row,['id','planId','status','createdAt','completedAt','reportPending']),
    reports:(row.reports ?? []).map?.(v=>typeof v==='string'?v:fields(v,['id','ref','report_id','title'])) ?? []}));
  const plans=read(decision,'plans').map(row=>({...fields(row,['id','title','revision','enabled','nextDueAt','intervalMinutes','accountEvents','eventKeys','lastRunId']),
    scheduled:Boolean(row.enabled && (row.nextDueAt || row.intervalMinutes || row.accountEvents || row.eventKeys?.length))}));
  const reservations=read(execution,'reservations').filter(r=>r.active || ['reserved','pending','unknown'].includes(r.status));
  const unresolved={commands:orders.filter(o=>!o.terminal_witness).map(o=>o.id),runs:runs.filter(r=>!['completed','cancelled','canceled','failed','expired'].includes(r.status)).map(r=>r.id),
    scheduled:plans.filter(p=>p.scheduled).map(p=>p.id),reservations:reservations.map(r=>r.id)};
  return {format:'sesame.legacy-trading-archive/1',asOf:new Date().toISOString(),orders,runs,plans,unresolved};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [workspace,output]=process.argv.slice(2);
  if(!workspace)throw new Error('Usage: node scripts/trade-legacy-archive.mjs WORKSPACE [NEW_OUTPUT.json]');
  const archive=legacyArchive(workspace);
  if(!output)console.log(JSON.stringify(archive,null,2));
  else {writeFileSync(resolve(output),JSON.stringify(archive,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(JSON.stringify({orders:archive.orders.length,runs:archive.runs.length,plans:archive.plans.length,unresolved:archive.unresolved}));}
}
