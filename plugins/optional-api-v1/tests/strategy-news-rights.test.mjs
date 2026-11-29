import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '@sesame/plugin-sdk/protocol';
import { activateDecisions, decisionService, disposeDecisions, loadDecisionInputs } from '../../api-v1/packages/strategy-authoring/lib/decision-service.js';

const author = 'sesame/strategy-authoring', news = 'sesame/news-stream';
const sourceRevision = digest('installed news package'), model = {provider:'fixture',id:'fixed',configurationDigest:digest('model')};
const channelRefs = [{id:'licensed-news',revision:4}], at = time => ({basis:'utc',unixMs:time});
function fixture(t) {
  const entries = new Map(), reads = new Map(), queries = [], modelCalls = [];
  const cutoff = Date.now()-100, grant = {channelRefs,dataCutoffAt:cutoff,sourceRevision};
  const directory = mkdtempSync(join(tmpdir(),'sesame-news-use-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f={permitted:true,afterRead:null};
  const host={context:{storageRoot:directory},data:{query:async()=>({items:[model]})},events:{emit(){}},
    resources:{async read(ref,{part,entry,offset=0,length=262144}) {
      const record=entries.get(ref.id); assert.deepEqual(record.ref,ref);
      const key=part+'/'+ref.id; reads.set(key,(reads.get(key)??0)+1);
      if(part==='metadata') return {ref,producer:record.producer};
      if(part==='manifest') return record.manifest;
      const bytes=record.files[entry],end=Math.min(offset+length,bytes.length);
      return {total:bytes.length,content:bytes.subarray(offset,end).toString('base64'),...(end<bytes.length?{nextOffset:end}:{})};
    }},
    capabilities:{async invoke(target,input) {
      if(target==='host.model.complete') {
        modelCalls.push(input);
        return {type:'result',value:{model,text:JSON.stringify({direction:'flat',reason:'fixture',evidence:[input.input.inputs[0].ref]}),
          usage:{input:1,output:1},modelRevisionVerified:false}};
      }
      assert.deepEqual(target,{id:news+'#news_query',revision:sourceRevision});
      const result=f.permitted ? {status:'ok',data:{items:[]}} : {status:'blocked',data:null,errors:[{code:'PERMISSION_DENIED'}]};
      queries.push({target,input});f.afterRead?.();return {type:'result',value:result};
    }}};
  function add(id,{type='generic',producer='fixture/data',revision='package-v1',deps=[],content={},files={},kind='resource',schemaVersion='1.0.0'}={}) {
    const bytes=Object.fromEntries(Object.entries(files).map(([k,v])=>[k,Buffer.from(typeof v==='string'?v:JSON.stringify(v))]));
    const ref={id,revision:'fixed',kind,schemaVersion,digest:digest(id)};
    entries.set(id,{ref,producer:{id:producer,digest:revision},manifest:{kind,schemaVersion,dependencies:deps,content:{type,...content},
      blobs:Object.entries(bytes).map(([path,b])=>({path,size:b.length,digest:digest(b),mediaType:'application/json'}))},files:bytes});
    return ref;
  }
  const raw=add('raw',{type:'news.evidence.parts',producer:news,revision:sourceRevision});
  function window(id='fixed-window',options={}) {
    return add(id,{kind:'news.window',schemaVersion:'sesame.news.window/1',type:'news.window',producer:news,revision:sourceRevision,
      deps:[raw],content:{channelRefs,dataCutoffAt:cutoff},...options});
  }
  const fixed=window(), clean=add('indicator',{type:'bars',content:{close:'10'}});
  function wrap(id,options={}) {
    return add(id,{type:'strategy-program-window',producer:author,deps:[clean,fixed],content:{newsAccess:grant},
      files:{'window.json':{news:{windowRef:fixed,rows:[{title:'Approved',content:'Materialized text'}]}}},...options});
  }
  const approved=wrap('approved');
  const request=(ref,paths=[])=>({schemaVersion:'1.0.0',requestId:'intent',mode:'live',channel:'alpha',
    scope:{strategyId:'scope',runId:'one',account:{connectionId:'fixture',accountId:'one'},instrument:{sourceId:'market',instrumentId:'test'}},
    triggeredAt:at(cutoff),dataCutoffAt:at(cutoff),inputs:[{ref,availableAt:at(cutoff),paths}],
    program:{id:'alpha',version:'1',role:'signal',feedback:'market',model,prompt:'Read the supplied evidence.',ttlMs:60_000,maxInputAgeMs:60_000,
      maxTokens:64,timeoutMs:10000,failurePolicy:'halt_new_risk'}});
  return Object.assign(f,{add,window,wrap,approved,clean,raw,fixed,entries,reads,queries,modelCalls,host,request,grant,cutoff});
}

test('generic decisions reject raw windows, raw attachments and identifiable transitive or embedded news without reading their bodies', async t=>{
  const f=fixture(t), mid=f.add('ordinary-wrapper',{deps:[f.raw]}), outer=f.add('unlicensed-report',{deps:[mid]});
  const indirect=f.add('foreign-provenance',{content:{source:{ref:f.fixed}}});
  const attachment=f.add('unlicensed-attachment',{files:{'body.json':{evidence:[mid]}}});
  const unsigned=f.wrap('fake-window',{producer:'unrelated/plugin'});
  for(const ref of [f.fixed,f.raw,mid,outer,indirect,unsigned,f.add('rewrapped-approved',{deps:[f.approved]})])
    await assert.rejects(loadDecisionInputs(f.host,f.request(ref)),{code:'PERMISSION_DENIED'});
  await assert.rejects(loadDecisionInputs(f.host,f.request(attachment,['body.json'])),{code:'PERMISSION_DENIED'});
  assert.equal(f.reads.get('content/'+f.raw.id),undefined);assert.equal(f.queries.length,0);
});

test('only the producing package revision, exact grant, retained window and admissible cutoff can authorize model input',async t=>{
  const f=fixture(t);
  for (const ref of [
    f.wrap('absent',{deps:[f.clean]}),
    f.wrap('mismatch',{content:{newsAccess:{...f.grant,channelRefs:[{id:'public',revision:1}]}}}),
    f.wrap('changed-clock',{content:{newsAccess:{...f.grant,dataCutoffAt:f.cutoff-1}}}),
    f.wrap('changed-package',{content:{newsAccess:{...f.grant,sourceRevision:'replacement'}}}),
    f.wrap('another-source',{deps:[f.window('forged',{producer:'incorrect/source'})]}),
    f.wrap('two-sources',{deps:[f.fixed,f.window('second')]}),
    f.wrap('mislabelled',{deps:[f.fixed,f.raw]}),
  ]) await assert.rejects(loadDecisionInputs(f.host,f.request(ref)),{code:'PERMISSION_DENIED'});
  const backdated=f.request(f.approved);
  backdated.inputs[0].availableAt=at(f.cutoff-1);
  await assert.rejects(loadDecisionInputs(f.host,backdated),{code:'PERMISSION_DENIED'});
  f.permitted=false;
  await assert.rejects(loadDecisionInputs(f.host,f.request(f.approved,['window.json'])),{code:'PERMISSION_DENIED'});
  assert.equal(f.reads.get('content/'+f.approved.id),undefined);
  f.permitted=true;
  const input=(await loadDecisionInputs(f.host,f.request(f.approved,['window.json'])))[0];
  assert.match(input.files[0].content,/Materialized text/);
  assert.deepEqual(f.queries.at(-1).input.request.channelRefs,channelRefs);
  const mixed=f.wrap('unexpected-raw-file',{files:{'window.json':{allowed:f.fixed,raw:f.raw}}});
  await assert.rejects(loadDecisionInputs(f.host,f.request(mixed,['window.json'])),{code:'PERMISSION_DENIED'});
});

test('ordinary decision inputs retain their payload and shared dependency manifests are fetched only once per admission',async t=>{
  const f=fixture(t), a=f.add('ordinary-a',{deps:[f.clean]}), b=f.add('ordinary-b',{deps:[f.clean],content:{n:5}});
  const request=f.request(a);request.inputs.push({ref:b,availableAt:at(f.cutoff)});
  const values=await loadDecisionInputs(f.host,request);
  assert.equal(values[1].content.n,5);assert.equal(f.reads.get('manifest/indicator'),1);assert.equal(f.queries.length,0);
});

test('legacy immutable window scopes can be verified from window.json',async t=>{
  const f=fixture(t), old=f.window('old-window',{content:{},files:{'window.json':{manifest:f.grant,items:[]}}});
  const ref=f.wrap('checked-legacy',{deps:[old],files:{'window.json':{news:{windowRef:old,rows:[]}}}});
  const [data]=await loadDecisionInputs(f.host,f.request(ref,['window.json']));
  assert.equal(data.ref.id,ref.id);assert.equal(f.reads.get('content/old-window'),1);
});

test('a queued generic submit rechecks its pinned current model-use right before sending any data to the provider',async t=>{
  const f=fixture(t);
  activateDecisions(f.host);
  try {
    f.afterRead=()=>{f.permitted=false;};
    const service=decisionService(f.host), submitted=await service.submit(f.request(f.approved,['window.json']));
    const terminal=await service.wait(submitted.id);
    assert.equal(terminal.status,'failed');assert.equal(terminal.error.code,'PERMISSION_DENIED');
    assert.equal(f.queries.length,2);assert.equal(f.modelCalls.length,0);
  } finally {await disposeDecisions(f.host);}
});

test('an authorized projected news decision reaches one provider call with materialized input after both rights checks',async t=>{
  const f=fixture(t);
  activateDecisions(f.host);
  try {
    const service=decisionService(f.host), submitted=await service.submit(f.request(f.approved,['window.json']));
    const terminal=await service.wait(submitted.id);
    assert.equal(terminal.status,'completed',JSON.stringify(terminal.error));assert.equal(f.queries.length,2);assert.equal(f.modelCalls.length,1);
    assert.match(f.modelCalls[0].input.inputs[0].files[0].content,/Materialized text/);
  } finally {await disposeDecisions(f.host);}
});
