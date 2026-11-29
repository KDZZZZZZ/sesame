import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { openNewsStore, publishFiles } from '../packages/news-stream/src/storage.js';
import { createWindows } from '../packages/news-stream/src/window.js';
import { sideData } from '../packages/backtrader/program-inputs.js';

const ref = (id) => ({ id, revision: 1 });
const source = ref('source'), channel = ref('alpha'), beta = ref('beta');
const event = (id, extra = {}) => ({ event: { providerEventId: id, kind: 'news', title: id, ...extra } });
const consumer = { scopeId: 'desk' };
const hash = b => 'sha256:' + createHash('sha256').update(b).digest('hex');
function hostFixture() {
  const staged=new Map(), outputs=new Map(), commands=new Map();
  let failures=0;
  const resources = {
    async create(input,{operationId}) {
      if (commands.has(operationId)) return commands.get(operationId);
      const item = {id:operationId,version:1};
      if (input.kind==='directory') staged.set(item.id,new Map());
      else staged.get(input.parent.id).set(input.name,Buffer.from(input.source.content,input.source.encoding));
      commands.set(operationId,item);
      return item;
    },
    async publish(root,manifest,{operationId}) {
      if (failures) { failures--; throw Object.assign(new Error('Test publication interruption'),{code:'RESOURCE_UNAVAILABLE'}); }
      if (!commands.has(operationId)) {
        const files=new Map(staged.get(root.id));
        const ref={id:operationId,revision:'1',digest:hash(Buffer.concat([...files.values()])),kind:manifest.kind,schemaVersion:manifest.schemaVersion};
        outputs.set(ref.id,{ref,manifest,files}); commands.set(operationId,{ref});
      }
      return commands.get(operationId);
    },
    async read(ref,{part,entry,offset=0,length=262144}) {
      const result=outputs.get(ref.id);
      if (part==='metadata') return {ref:result.ref};
      if (part==='manifest') return {...result.manifest,blobs:result.manifest.blobs.map(b=>({...b,size:result.files.get(b.entry).length}))};
      const all=result.files.get(entry), bytes=all.subarray(offset,offset+length);
      return {content:bytes.toString('base64'),total:all.length,length:bytes.length};
    },
  };
  return {resources,outputs,failNext() {failures++;}};
}
function setup(t, coverage) {
  const dir=mkdtempSync(join(tmpdir(),'news-window-'));
  const host=hostFixture();
  let now=100,store;
  const f={dir,host,calls:[],denied:new Set(),connections:[],now:n=>{now=n;}};
  const open=()=> {
    store=openNewsStore(dir,{clock:()=>now,host});
    f.store=store;
    f.windows=createWindows(store,{host,coverage,authorize(_refs,op) {
      f.calls.push(op);
      if (f.denied.has(op)) throw Object.assign(new Error('Denied in test'),{code:'PERMISSION_DENIED'});
    }});
  };
  open();
  f.reopen=()=>{store.close();open();};
  f.add=(envelopes,more={})=>store.ingestBatch({collectorId:'collector',sourceRef:source,channelRefs:[channel],ingestMode:'live',fence:()=>true,envelopes,...more});
  f.req=(more={})=>({channelRefs:[channel],window:{startAt:0,endAt:now},...more});
  f.query=(request=f.req(),other={})=>f.windows.query({action:'query',request,...other},undefined,consumer);
  f.freeze=(op,request=f.req(),budget,ctx=consumer)=>f.windows.query({action:'freeze',operation_id:op,request,budget},undefined,ctx);
  t.after(()=>{for (const connection of f.connections) connection.close();store.close();rmSync(dir,{recursive:true,force:true});});
  return f;
}

test('news revisions become an authorized native Backtrader semantic DataRef with availability, retractions and coverage',async t=>{
  const f=setup(t),rights={collect:true,retain:true,readStored:true,freeze:true,useInModel:true};
  const write=(title,changeKind)=>f.add([{...event('issuer',{title,changeKind,publishedAt:5}),rights}]);
  await write('first','published');f.now(200);await write('amended','updated');f.now(300);await write('withdrawn','retracted');
  const request={action:'backtest',operation_id:'research-scope',request:f.req({dataCutoffAt:300,representation:'provider_payload'})};
  const run=()=>f.windows.query(request,undefined,consumer);
  const result=await run();assert.equal(result.status,'ok',JSON.stringify(result.errors));
  const data=await sideData(f.host,result.data.dataRef);
  assert.equal(data.ref.kind,'data');assert.equal(data.coverage.complete,false);
  assert.deepEqual(data.rows.map(r=>[Date.parse(r.availableAt),r.retracted]),[[100,false],[200,false],[300,true]]);
  assert.deepEqual(data.rows.map(r=>[r.sequence,r.journalSequence]),[[0,'1'],[1,'2'],[2,'3']]);
  assert.equal(new Set(data.rows.map(r=>r.id)).size,1);
  assert.deepEqual(f.host.outputs.get(data.ref.id).manifest.dependencies,[result.data.windowRef]);
  f.denied.add('useInModel');assert.equal((await run()).errors[0].code,'PERMISSION_DENIED');
});

test('same-time news uses exact journal order beyond 2^53 and upgrades immutable legacy replay references',async t=>{
  const f=setup(t);
  f.store.db.prepare('UPDATE news_state SET seq=?').run(9007199254740992n);
  await f.add([event('Z',{priority:1}),event('A',{priority:4})]);
  const request=f.req({revisionPolicy:'all_revisions',timeBasis:'availableAt'});
  const operation_id='legacy-replay';
  const frozen=await f.windows.query({action:'freeze',operation_id,request},undefined,{...consumer,purpose:'useInModel',replay:true});
  assert.equal(frozen.status,'ok',JSON.stringify(frozen.errors));
  const {windowRef}=frozen.data;
  const legacy=await publishFiles(f.host,{kind:'data',schemaVersion:'1.0.0',content:{},operation:'news-replay-'+windowRef.digest.slice(7),
    files:[{name:'rows.json',mediaType:'application/json',bytes:Buffer.from('[{"sequence":"9007199254740993"}]')}],dependencies:[windowRef]});
  const run=()=>f.windows.query({action:'backtest',operation_id,request},undefined,consumer);
  const result=await run();
  assert.equal(result.status,'ok',JSON.stringify(result.errors));
  const data=await sideData(f.host,result.data.dataRef);
  assert.deepEqual(result.data.windowRef,windowRef);
  assert.notEqual(data.ref.id,legacy.id);
  assert.equal(f.host.outputs.get(legacy.id).files.get('rows.json').toString(),'[{"sequence":"9007199254740993"}]');
  assert.deepEqual(data.rows.map(r=>[r.eventId,r.sequence,r.journalSequence]),[
    ['Z',0,'9007199254740993'],['A',1,'9007199254740994'],
  ]);
  assert.deepEqual((await run()).data.dataRef,data.ref);
});

test('a wider withdrawal grant cannot export an inherited restricted title from an existing SQLite journal',async t=>{
  const f=setup(t);
  const secret='restricted previous edition';
  await f.add([event('notice',{title:secret,text:'restricted body',sourceUrl:'https://example.org/private',
    rights:{readStored:{title:false,text:false,sourceUrl:false},useInModel:{title:false,text:false,sourceUrl:false}}})]);
  f.now(200);
  await f.add([{event:{providerEventId:'notice',changeKind:'retracted'},rights:{readStored:true,useInModel:true}}]);
  // Older journals carried a previous title into the stored bare retraction.
  f.store.db.prepare("UPDATE news_events SET payload=json_set(payload,'$.title',?) WHERE revision=2").run(secret);
  f.reopen();
  const result=await f.windows.query({action:'backtest',operation_id:'legacy-grants',request:f.req()},undefined,consumer);
  assert.equal(result.status,'ok',JSON.stringify(result.errors));
  const data=await sideData(f.host,result.data.dataRef);
  assert.deepEqual(data.rows.map(r=>[r.revision,r.title,r.content,r.retracted]),[[1,'',null,false],[2,'',null,true]]);
  const localRequest=f.req({revisionPolicy:'all_revisions'});
  const localRead=await f.query(localRequest);
  assert.equal(localRead.status,'ok',JSON.stringify(localRead.errors));
  assert.ok(localRead.data.items.every(({event})=>event.title===''));
  const localFreeze=await f.freeze('legacy-human-grants',localRequest);
  assert.equal(localFreeze.status,'ok',JSON.stringify(localFreeze.errors));
  for(const window of [result.data.windowRef,localFreeze.data.windowRef]) {
    for(const file of f.host.outputs.get(window.id).files.values()) {
      for(const marker of [secret,'restricted body','https://example.org/private']) assert.equal(file.includes(marker),false);
    }
  }
});

test('native Python semantic windows reveal only matching and subsequently authorized revisions at the recorded times',async t=>{
  const f=setup(t,()=>({state:'observed',gaps:[],truncated:false}));
  f.now(50);
  await f.add([event('issuer',{title:'before topic match',topics:['energy'],publishedAt:5})]);
  f.now(100);
  await f.add([event('issuer',{title:'Initial headline',topics:['rates'],publishedAt:5,text:'licensed to read only',
    rights:{useInModel:{title:true,text:false,sourceUrl:false,provenance:false}}}),event('other',{topics:['energy'],text:'outside selection'})]);
  f.now(200);
  await f.add([event('issuer',{title:'Corrected headline',text:'Newly released body',publishedAt:5,changeKind:'enriched',
    sourceUrl:'https://example.org/correction',publisher:{id:'issuer',name:'Issuer'},
    attribution:{feedPublisher:{id:'issuer',name:'Issuer'},authors:['Reporter']}})]);
  f.now(300);
  await f.add([{event:{providerEventId:'issuer',changeKind:'retracted'}}]);
  const result=await f.windows.query({action:'backtest',operation_id:'native-filtered',request:f.req({filter:{topics:['rates']},representation:'full_text'})},undefined,consumer);
  assert.equal(result.status,'ok',JSON.stringify(result.errors));
  const data=await sideData(f.host,result.data.dataRef);
  assert.equal(result.data.manifest.coverage.state,'observed');
  assert.deepEqual(data.rows.map(r=>[r.eventId,r.revision]),[['issuer',2],['issuer',3],['issuer',4]]);
  assert.equal(f.host.outputs.get(data.ref.id).manifest.content.columns.some(column=>column.key==='attribution'),true);
  const body=JSON.stringify(data.rows);
  for(const excluded of ['before topic match','licensed to read only','outside selection']) assert.equal(body.includes(excluded),false);

  const times=[99,100,199,200,299,300];
  const interpreter=process.env.PYTHON || (process.platform==='win32'?'python':'python3');
  const native=spawnSync(interpreter,['-B','-X','utf8',fileURLToPath(new URL('./news-replay-native.py',import.meta.url))],{
    input:JSON.stringify({rows:data.rows,coverage:data.coverage,times}),encoding:'utf8',timeout:20000,windowsHide:true});
  if(!process.env.PYTHON && (native.error?.code==='ENOENT' || native.status===77)) {
    return t.skip('Native Python with the optional Backtrader package is unavailable');
  }
  assert.equal(native.status,0,native.stderr || String(native.error));
  const windows=JSON.parse(native.stdout);
  assert.deepEqual(windows.map(w=>w.rows.map(r=>[r.revision,r.title,r.content])),[
    [],[[2,'Initial headline',null]],[[2,'Initial headline',null]],
    [[3,'Corrected headline','Newly released body']],[[3,'Corrected headline','Newly released body']],[],
  ]);
  assert.equal(windows[1].rows[0].sourceUrl,undefined);
  assert.equal(windows[2].rows[0].attribution,undefined);
  assert.deepEqual(windows[3].rows[0].attribution.authors,['Reporter']);
  assert.equal(windows[3].rows[0].sourceUrl,'https://example.org/correction');
  assert.ok(windows.every(w=>w.complete===false));
});

test('SQLite WAL atomically fences revisions, checkpoint, journal and the caller receipt',async t=>{
  const f=setup(t), begin=f.store.barrier();
  assert.equal(f.store.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  let valid=true;
  await assert.rejects(f.add([event('reject')],{checkpoint:{n:1},fence:()=>valid,onCommit(){valid=false;}}),{code:'FENCE_LOST'});
  assert.deepEqual(f.store.barrier(),begin);
  assert.equal(f.store.checkpoint('collector'),null);
  await assert.rejects(f.add([event('one'),event('two',{kind:'unknown'})]),{code:'INVALID_EVENT'});
  assert.equal(f.store.scanJournal(begin).length,0);
  const accepted=await f.add([event('one')],{checkpoint:{n:1}});
  assert.equal(accepted.insertedVersionCount,1);
  const dup=await f.add([event('one')],{checkpoint:{n:2}});
  assert.equal(dup.duplicateCount,1);
  f.reopen();assert.deepEqual(f.store.checkpoint('collector'),{n:2});
  assert.deepEqual(f.store.barrier(),accepted.lastCommittedPosition);
  const logged=f.store.scanJournal(begin);
  assert.deepEqual(logged.map(e=>[e.title,e.revision,e.receivedAt,e.availableAt]),[['one',1,100,100]]);
  const db=f.store.db;
  db.prepare('UPDATE news_state SET seq=?').run(9007199254740992n);
  await f.add([event('bigseq')]);assert.equal(f.store.barrier().seq,'9007199254740993');
  assert.equal(f.store.scanJournal({...begin,seq:'9007199254740992'})[0].logPosition.seq,'9007199254740993');
});

test('revisions, tombstones, late supplements, historical knowledge and stable source identity',async t=>{
  const f=setup(t);
  const initial=event('A',{title:'First',publishedAt:10,providerRevision:'1',topics:['macro']});
  await f.add([initial,event('B',{title:'First',publishedAt:10})]);
  f.now(200);await f.add([event('A',{title:'Correction',publishedAt:10,providerRevision:'2',topics:['macro']})]);
  f.now(300);await f.add([event('A',{changeKind:'retracted',providerRevision:'3'})]);
  assert.deepEqual((await f.query()).data.items.map(({event})=>event.eventId),['B']);
  assert.equal((await f.add([initial])).duplicateCount,1);
  const previous=await f.query(f.req({window:{startAt:0,endAt:10},timeBasis:'publishedAt',dataCutoffAt:200}));
  assert.deepEqual(previous.data.items.map(i=>i.event.title),['Correction','First']);
  const chain=(await f.query(f.req({revisionPolicy:'all_revisions',filter:{changeKinds:['retracted']}}))).data.items;
  assert.deepEqual(chain.map(x=>[x.inclusion,x.event.supersedesRevision]),[['revision',2]]);
  f.now(400);await f.add([event('history',{publishedAt:5})],{ingestMode:'backfill'});
  assert.deepEqual((await f.query(f.req({window:{startAt:0,endAt:6},dataCutoffAt:300,timeBasis:'publishedAt'}))).data.items,[]);
  const history=await f.query(f.req({window:{startAt:0,endAt:6},timeBasis:'publishedAt'}));
  assert.equal(history.data.items[0].event.availableAt,400);
  assert.equal(history.data.manifest.knowledgeMode,'historical_reconstruction');
  f.now(500);await f.add([event('B',{title:'First',publishedAt:10,changeKind:'enriched',text:'Full article'})]);
  assert.equal((await f.query(f.req({window:{startAt:400,endAt:500}}))).data.items[0].event.changeKind,'enriched');
});

test('cursor pins barrier, cutoff and scope across writes/restarts, and fails closed after retention',async t=>{
  const f=setup(t),initial=f.store.barrier();
  await f.add(['A','B','C'].map(id=>event(id,{countries:['US'],topics:id==='C'?['rates']:['macro'],entities:[{namespace:'asset',id:'EUR',rawLabel:'EUR'}]})));
  const query=f.req({filter:{topics:['rates','macro'],countries:['US'],instruments:[{namespace:'asset',id:'EUR'}]}});
  const first=await f.query(query,{page_size:1});assert.equal(first.data.items[0].event.title,'A');
  await f.add([event('AA')]);f.reopen();f.now(200);
  const request={action:'query',cursor:first.data.nextCursor,page_size:2};
  assert.equal((await f.windows.query(request,undefined,{scopeId:'different'})).errors[0].code,'CURSOR_MISMATCH');
  assert.equal((await f.windows.query({...request,request:query},undefined,consumer)).errors[0].code,'INVALID_ARGUMENT');
  const second=await f.windows.query(request,undefined,consumer);
  assert.deepEqual(second.data.items.map(i=>i.event.title),['B','C']);
  assert.equal(second.data.nextCursor,null);
  assert.deepEqual(second.data.manifest,first.data.manifest);
  assert.equal(f.store.historyRange(channel).startAt,100);
  f.store.prune({channelRefs:[channel],eventBefore:101});
  assert.equal(f.store.historyRange(channel),null);
  assert.equal((await f.windows.query(request,undefined,consumer)).errors[0].code,'CURSOR_EXPIRED');
  assert.throws(()=>f.store.scanJournal(initial),{code:'CURSOR_EXPIRED'});
  assert.equal((await f.query()).data.items.length,0);
});

test('freeze retries use identical immutable, byte-budgeted content with field and source rights',async t=>{
  const f=setup(t),strategy={scopeId:'plan',purpose:'useInModel'};
  const text='来源的完整消息。'.repeat(12);
  await f.add([event('A',{text,priority:3}),event('B',{excerpt:'Only a preview',priority:1}),event('C',{text:'secret',rights:{useInModel:{text:false,title:false}},priority:2})]);
  const request=f.req({representation:'full_text'}),maxBytes=4096;
  const blocked=await f.freeze('budget-block',request,{maxBytes:300},strategy);
  assert.equal(blocked.errors[0].code,'MODEL_INPUT_BUDGET');
  const stats=blocked.errors[0].statistics;
  assert.equal(stats.observedEligibleCount,3);
  assert.equal(stats.omittedRefs.length,3-stats.materializedCount);
  assert.ok(stats.omittedRefs.some(ref=>ref.eventId==='A'));
  assert.equal(f.host.outputs.size,0);
  f.host.failNext();
  assert.equal((await f.freeze('immutable',request,{maxBytes},strategy)).status,'blocked');
  await f.add([event('Later',{text:'After the pinned barrier',priority:9})]);
  f.reopen();f.now(120);
  const done=await f.freeze('immutable',request,{maxBytes},strategy);
  assert.equal(done.status,'ok',JSON.stringify(done.errors));
  const {manifest,windowRef,byteLength}=done.data;
  assert.equal(manifest.materialization.observedEligibleCount,3);
  assert.deepEqual(manifest.barriers.map(p=>p.seq),['3']);
  const result=f.host.outputs.get(windowRef.id);
  const bytes=result.files.get('rows.json'),rows=JSON.parse(bytes);
  assert.ok(byteLength===bytes.length && byteLength<=maxBytes);
  assert.equal(rows[0].content,text);
  assert.ok(!bytes.includes('secret') && !bytes.includes('preview'));
  assert.equal(result.manifest.content.recordSetDigest,manifest.materialization.recordSetDigest);
  assert.equal(manifest.materialization.trimmedCount,3-rows.length);
  assert.ok(f.calls.includes('readStored') && f.calls.includes('useInModel') && f.calls.includes('freeze'));
  assert.deepEqual((await f.freeze('immutable',request,{maxBytes},strategy)).data,done.data);
  assert.equal((await f.freeze('immutable',request,{maxBytes:32},strategy)).errors[0].code,'IDEMPOTENCY_CONFLICT');
  f.denied.add('useInModel');
  assert.equal((await f.freeze('immutable',request,{maxBytes},strategy)).errors[0].code,'PERMISSION_DENIED');
  const local=await f.freeze('local',request,{maxBytes:4096});
  const localRows=JSON.parse(f.host.outputs.get(local.data.windowRef.id).files.get('rows.json'));
  assert.equal(localRows.find(r=>r.ref.eventId==='C').content,'secret');
  assert.equal(localRows.find(r=>r.ref.eventId==='B').content,null);
  assert.equal(local.data.manifest.materialization.missingContent[0].reason,'full_text_unavailable');
});

test('large content uses actual resource bytes; retention and field grants never expose unlicensed raw attachments',async t=>{
  const f=setup(t),text='α'.repeat(36000),raw=Buffer.from(text);
  await f.add([{...event('large',{text}),rawBytes:raw,mediaType:'text/plain'}]);
  assert.equal(f.host.outputs.size,1);
  const publicEvent=(await f.query()).data.items[0].event;
  assert.equal(publicEvent.content.digest,hash(raw));
  assert.deepEqual(publicEvent.content.textRef,publicEvent.content.rawRef);
  const freeze=await f.freeze('large',f.req({representation:'full_text'}),{maxBytes:1024*1024});
  assert.equal(freeze.status,'ok',JSON.stringify(freeze.errors));
  assert.equal(JSON.parse(f.host.outputs.get(freeze.data.windowRef.id).files.get('rows.json'))[0].content,text);
  await f.add([{...event('restricted',{text,rights:{retain:{text:false},useInModel:{title:false}}}),rawBytes:raw,channelRefs:[channel,beta]}],{channelRefs:[channel,beta]});
  const stored=f.store.db.prepare("SELECT raw_value,text_value,text_artifact,raw_artifact FROM news_events WHERE event_id='restricted'").get();
  assert.deepEqual(Object.values(stored),[null,null,null,null]);
  f.store.prune({channelRefs:[channel],eventBefore:200});
  assert.deepEqual((await f.query()).data.items.map(i=>i.event.eventId),['restricted']);
});

test('a second SQLite connection committing in the same millisecond cannot change a pinned 125-event window',async t=>{
  const f=setup(t), other=openNewsStore(f.dir,{clock:()=>100,host:f.host});
  f.connections.push(other);
  const body='精确的长文本'.repeat(80);
  await f.add(Array.from({length:125},(_,i)=>event('news-'+String(i).padStart(3,'0'),{text:body})));
  const request=f.req(), first=await f.query(request);
  assert.equal(first.data.items.length,100);
  const original=f.host.resources.create;
  let write;
  f.host.resources.create=async (...args)=>{
    write ??= other.ingestBatch({collectorId:'writer',sourceRef:source,channelRefs:[channel],ingestMode:'live',envelopes:[event('later-same-ms')],fence:()=>true});
    await write;
    return original(...args);
  };
  const frozen=await f.freeze('point-in-time',request);
  assert.equal(frozen.data.manifest.barriers[0].seq,'125');
  assert.equal(frozen.data.revisionCount,125);
  const rows=JSON.parse(f.host.outputs.get(frozen.data.windowRef.id).files.get('rows.json'));
  assert.ok(rows.every(row=>row.content===body));
  assert.equal(f.store.barrier().seq,'126');
  f.reopen();
  const second=await f.windows.query({action:'query',cursor:first.data.nextCursor},undefined,consumer);
  assert.equal(second.data.items.length,25);
  assert.equal(second.data.manifest.materialization.recordSetDigest,frozen.data.manifest.materialization.recordSetDigest);
  const fresh=await f.query(request);
  assert.equal(fresh.data.manifest.materialization.observedEligibleCount,126);
  assert.deepEqual((await f.query(f.req({window:{startAt:0,endAt:99}}))).data.items,[]);
  assert.ok(f.store.windowStats({startAt:100,endAt:100,action:'freeze',channelRefs:[channel]}).groups.some(g=>
    g.samples===1 && g.succeeded===1 && g.trimmedCount===0 && g.meanDurationMs>0 && g.materializedCount===125));
});

test('revoking the grant during host staging prevents publication and authorization is checked on resume',async t=>{
  const f=setup(t),strategy={scopeId:'strategy',purpose:'useInModel'};
  await f.add([event('A',{text:'Full body'})]);
  const original=f.host.resources.create;
  f.host.resources.create=async (input,opts)=>{
    const result=await original(input,opts);
    if (input.name==='rows.json') f.denied.add('useInModel');
    return result;
  };
  const request=f.req();
  const blocked=await f.freeze('checked-before-publish',request,{},strategy);
  assert.equal(blocked.errors[0].code,'PERMISSION_DENIED');
  assert.equal(f.host.outputs.size,0);
  const stats=f.store.windowStats({action:'freeze'}).groups;
  assert.equal(stats.length,1);
  assert.equal(stats[0].blocked,1);
  f.denied.clear();f.host.resources.create=original;f.reopen();
  assert.equal((await f.freeze('checked-before-publish',request,{},strategy)).status,'ok');
  assert.equal(f.host.outputs.size,1);
});

test('slow mounted content respects the duration budget and returns the already materialized prefix',async t=>{
  const f=setup(t),long='x'.repeat(70000);
  await f.add([event('first',{text:'ready',priority:2}),event('second',{text:long,priority:1})]);
  f.host.resources.read=()=>new Promise(()=>{});
  const result=await f.freeze('slow',f.req({representation:'full_text'}),{maxBytes:1_000_000,maxDurationMs:100});
  assert.equal(result.status,'ok',JSON.stringify(result.errors));
  assert.equal(result.data.revisionCount,1);
  assert.equal(result.data.manifest.materialization.trimmedCount,1);
  assert.deepEqual(JSON.parse(f.host.outputs.get(result.data.windowRef.id).files.get('rows.json')).map(r=>r.ref.eventId),['first']);
});

test('an actual SQLite page limit rejects the whole batch and its checkpoint, then the identical batch succeeds after space is restored',async t=>{
  const f=setup(t);
  await f.add([event('committed')],{checkpoint:'previous'});
  const before=f.store.barrier(),db=f.store.db;
  const original=db.prepare('PRAGMA max_page_count').get().max_page_count;
  const used=db.prepare('PRAGMA page_count').get().page_count;
  db.exec('PRAGMA max_page_count='+used);
  const batch=Array.from({length:4},(_,i)=>event('pending-'+i,{text:String(i).repeat(55_000)}));
  let acknowledged=0;
  const deliver=async ()=>{
    const result=await f.add(batch,{checkpoint:'next'});
    acknowledged++;
    return result;
  };
  await assert.rejects(deliver(),error=>error.code==='STORAGE_FULL' && error.cause.errcode===13);
  assert.equal(acknowledged,0);
  assert.deepEqual(f.store.barrier(),before);
  assert.equal(f.store.checkpoint('collector'),'previous');
  assert.deepEqual(f.store.scanJournal(before),[]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM news_deliveries').get().n,1);
  db.exec('PRAGMA max_page_count='+original);
  assert.equal((await deliver()).insertedVersionCount,4);
  assert.equal(acknowledged,1);
  assert.equal(f.store.checkpoint('collector'),'next');
  assert.deepEqual(f.store.scanJournal(before).map(e=>e.revision),[1,1,1,1]);
});

test('future cutoffs fail for new reads, while retries retain the original observed cutoff after clock rollback',async t=>{
  const f=setup(t);
  await f.add([event('A')]);
  const future=f.req({dataCutoffAt:101});
  assert.equal((await f.query(future)).errors[0].code,'INVALID_WINDOW');
  assert.equal((await f.freeze('future',future)).errors[0].code,'INVALID_WINDOW');
  assert.equal(f.host.outputs.size,0);
  const request=f.req(),first=await f.freeze('recorded',request);
  f.now(90);f.reopen();
  assert.equal((await f.query(request)).errors[0].code,'INVALID_WINDOW');
  assert.deepEqual((await f.freeze('recorded',request)).data,first.data);
});

test('raw evidence above the host size ceiling is pinned as ordered verifiable parts',async t=>{
  const f=setup(t),limit=32*1024*1024;
  const bytes=Buffer.alloc(limit+51,0xdb);
  await f.add([{...event('archive'),rawBytes:bytes,mediaType:'application/octet-stream'}]);
  const [item]=(await f.query()).data.items;
  const index=f.host.outputs.get(item.event.content.rawRef.id);
  const parts=JSON.parse(index.files.get('parts.json'));
  assert.equal(index.manifest.content.digest,hash(bytes));
  assert.deepEqual(parts.map(p=>[p.offset,p.byteLength]),[[0,limit],[limit,51]]);
  for (const p of parts) assert.equal(hash(f.host.outputs.get(p.ref.id).files.get('content.bin')),p.digest);
});

test('a published host artifact survives a lost acknowledgment and restarts with exactly the same ArtifactRef', {
  skip:!process.env.SESAME_HOST_ROOT,timeout:90000,
}, async t=>{
  const hostModule = path => import(pathToFileURL(join(process.env.SESAME_HOST_ROOT,path)));
  const [{Runtime},{Store},{createHostContextV2}] = await Promise.all([
    hostModule('modules/agent/runtime.js'),hostModule('modules/agent/store.js'),hostModule('modules/plugins/host-v2/context.js'),
  ]);
  const dir=mkdtempSync(join(tmpdir(),'news-host-receipt-'));
  const state=new Store(join(dir,'runtime'));
  const runtime=await new Runtime(state,{piDir:join(dir,'pi'),officialPluginsDirectory:join(dir,'empty')}).init();
  let store;
  t.after(async ()=>{store?.close();await runtime.close();state.close();rmSync(dir,{recursive:true,force:true,maxRetries:8});});
  const session='conv_main',draft=join(runtime.workspaces.root(session),'test-news');
  await cp(new URL('../packages/news-stream/',import.meta.url),draft,{recursive:true});
  const tested=await runtime.plugins.manager.test(session,{path:draft});
  assert.equal(tested.passed,true,JSON.stringify(tested));
  await runtime.plugins.manager.install(session,{path:draft,digest:tested.digest});
  const entry=runtime.plugins.entry('sesame/news-stream');
  const first=createHostContextV2(runtime,entry,session);
  let lost;
  const interrupted={resources:{...first.resources,async publish(...args) {
    const result=await first.resources.publish(...args);
    if (result.ref.kind==='news.window' && !lost) {
      lost=result.ref;
      throw Object.assign(new Error('Connection lost after durable host publication'),{code:'RESOURCE_UNAVAILABLE'});
    }
    return result;
  }}};
  const second=createHostContextV2(runtime,entry,session);
  const root=join(dir,'news'),text='long original '.repeat(6000);
  const input={action:'freeze',operation_id:'after-publish',request:{channelRefs:[channel],window:{startAt:0,endAt:100},representation:'full_text'}};
  store=openNewsStore(root,{clock:()=>100,host:interrupted});
  await store.ingestBatch({collectorId:'journal',sourceRef:source,channelRefs:[channel],ingestMode:'live',fence:()=>true,envelopes:[event('original',{text})]});
  const windows=createWindows(store,{host:interrupted,authorize:()=>true});
  assert.equal((await windows.query(input,undefined,consumer)).status,'blocked');
  assert.equal(lost?.kind,'news.window');
  store.close();
  store=openNewsStore(root,{clock:()=>200,host:second});
  const recovered=await createWindows(store,{host:second,authorize:()=>true}).query(input,undefined,consumer);
  assert.equal(recovered.status,'ok',JSON.stringify(recovered.errors));
  assert.deepEqual(recovered.data.windowRef,lost);
  const file=await second.resources.read(lost,{part:'content',entry:'rows.json',encoding:'utf8'});
  assert.equal(JSON.parse(file.content)[0].content,text);
  const replay=await createWindows(store,{host:second,authorize:()=>true}).query({...input,action:'backtest',operation_id:'native-replay'},undefined,consumer);
  assert.equal(replay.status,'ok',JSON.stringify(replay.errors));
  const native=await sideData(second,replay.data.dataRef);
  assert.equal(native.rows.length,1);assert.equal(native.rows[0].content,text);assert.equal(native.coverage.complete,false);
});
