import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCapabilities } from '../packages/news-stream/index.js';

test('a fresh install lists its public connectors and keeps legacy extensions outside the anonymous filter',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'news-registered-')),previous=process.env.SESAME_NEWS_CONNECTOR_MODULES;
  const host={context:{storageRoot:dir}};
  const ops=Object.fromEntries(createCapabilities(host).map(cap=>[cap.name,cap.execute]));
  t.after(async()=>{await ops.news_dispose();if(previous===undefined) delete process.env.SESAME_NEWS_CONNECTOR_MODULES;else process.env.SESAME_NEWS_CONNECTOR_MODULES=previous;rmSync(dir,{recursive:true,force:true});});
  delete process.env.SESAME_NEWS_CONNECTOR_MODULES;
  await ops.news_activate({});
  const publicIds=['bls-series','bybit-announcements','cftc-cot','cninfo-public','eastmoney-public','gdelt-doc',
    'okx-announcements','rss','sec-edgar','sec-market-index','sse-public','wscn-public','yahoo-finance'];
  const all=await ops.news_channels({view:'connectors',access_profile:'anonymous_no_fee',include_schemas:true});
  assert.equal(all.status,'ok',JSON.stringify(all.errors));
  assert.deepEqual(all.data.items.map(x=>x.id),publicIds);
  for(const item of all.data.items) {
    assert.equal(item.channelInputSchema.additionalProperties,false);
    assert.equal(item.accessRequirements.authentication,'none');
    assert.ok(item.evidence.referenceUrls.every(url=>url.startsWith('https://')));
  }
  assert.deepEqual((await ops.news_channels({view:'channels'})).data.items,[]);
  await ops.news_dispose();
  const path=join(dir,'trusted-fixture.mjs');
  const descriptor={id:'test.installed',version:'1',implementationState:'implemented',transports:['poll'],
    historyCapability:{supported:false,timeBases:[]},revisionCapability:{supported:false},contentKinds:['news'],configurationProfiles:[],
    sourceInputSchema:{type:'object'},channelInputSchema:{type:'object',properties:{},additionalProperties:false}};
  writeFileSync(path,'export const connector={describe:()=>('+JSON.stringify(descriptor)+'),poll:async()=>({envelopes:[]})};');
  process.env.SESAME_NEWS_CONNECTOR_MODULES=JSON.stringify([path]);
  await ops.news_activate({});
  const result=await ops.news_channels({view:'connectors',ids:['test.installed'],include_schemas:true});
  const legacy=result.data.items[0];
  assert.equal(legacy.id,'test.installed');
  assert.equal(legacy.channelInputSchema.additionalProperties,false);
  assert.equal(legacy.accessRequirements.registration,'unknown');
  assert.equal(legacy.accessRequirements.extraClientInstall,null);
  assert.equal(legacy.evidence.endpointReachability,'untested');
  const first=await ops.news_channels({view:'connectors',access_profile:'anonymous_no_fee',page_size:1});
  const more=await ops.news_channels({cursor:first.data.nextCursor,page_size:100});
  assert.deepEqual([...first.data.items,...more.data.items].map(i=>i.id),publicIds);
  assert.equal((await ops.news_channels({cursor:first.data.nextCursor,access_profile:'any'})).status,'blocked');
  assert.equal((await ops.news_channels({view:'channels',access_profile:'anonymous_no_fee'})).status,'blocked');
});
