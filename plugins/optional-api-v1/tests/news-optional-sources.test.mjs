import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createBlsConnector} from '../packages/news-stream/src/connectors/bls-series.js';
import {createCftcTokenConnector} from '../packages/news-stream/src/connectors/cftc-cot.js';
import {connector as telegram} from '../packages/news-stream/src/connectors/telegram-posts.js';
import {connector as jin10} from '../packages/news-stream/src/connectors/jin10-public.js';
import {configurationFields,sourceOptions} from '../packages/news-stream/src/source-options.js';
import {ConnectorRegistry} from '../packages/news-stream/src/connectors/registry.js';
import {createCapabilities} from '../packages/news-stream/index.js';
import {CollectorController} from '../packages/news-stream/src/collector.js';
import {openNewsStore} from '../packages/news-stream/src/storage.js';

const ref={id:'gov-series',revision:1};
const input=selector=>({channels:[{ref,spec:{selector}}]});
const setup=(id,connectorId,profile,selector)=>({action:'setup',operation_id:'setup-'+id,
  source_id:'s-'+id,source_spec:{label:id,connectorId,configurationProfileId:profile},
  channel_id:id,channel_spec:{label:id,selector,state:'active'},collector_id:'collector-'+id});

test('the YAML, public settings, and installed connector profiles agree without exposing values',async t=>{
  const host={context:{storageRoot:':memory:'}};
  const capabilities=Object.fromEntries(createCapabilities(host).map(c=>[c.name,c.execute]));
  t.after(()=>capabilities.news_dispose());
  const result=await capabilities.news_channels({view:'connectors',access_profile:'any',page_size:200});
  assert.equal(result.status,'ok');
  const installed=new Map(result.data.items.map(c=>[c.id,c]));
  const settings=configurationFields();
  const manifest=JSON.parse(readFileSync(new URL('../packages/news-stream/plugin.yaml',import.meta.url)));
  assert.deepEqual(manifest['x-sesame'].contributions.configuration.fields,settings);
  assert.ok(manifest['x-sesame'].resources.includes('source-options.yaml'));
  assert.equal(new Set(settings.map(f=>f.id)).size,settings.length);
  const prompt=readFileSync(new URL('../packages/news-stream/instructions.md',import.meta.url),'utf8');
  for(const [id,option] of Object.entries(sourceOptions)){
    if(option.status!=='adapter'){assert.ok(!installed.has(id),id);continue;}
    const profile=installed.get(id)?.configurationProfiles.find(p=>p.id===option.profile);
    assert.ok(profile,id);
    assert.deepEqual(profile.fieldIds,Object.keys(option.fields));
    assert.equal(typeof profile.configured,'boolean');
    assert.ok(prompt.includes(id),'missing optional channel '+id);
    for(const [field,env] of Object.entries(option.fields)){
      assert.deepEqual(settings.find(f=>f.id===field).binding,{type:'environment',name:env});
      assert.equal(settings.find(f=>f.id===field).schema.writeOnly,true);
    }
  }
  for(const item of installed.values()) if(item.configurationProfiles.length) assert.ok(sourceOptions[item.id],item.id);
});

test('BLS preserves the observation period, handles registered POSTs, and stops on upstream quota',async()=>{
  const sample={status:'REQUEST_SUCCEEDED',Results:{series:[{seriesID:'CUUR0000SA0',
    data:[{year:'2025',period:'M03',value:'318.023',footnotes:[{text:'Revised.'}]}]}]}};
  const selector=input({kind:'bls.series',seriesId:'CUUR0000SA0'}),credential='fixture-registration-key';
  const v1=createBlsConnector('bls-series',async(url,options)=>{
    assert.equal(url.pathname,'/publicAPI/v1/timeseries/data/CUUR0000SA0');
    assert.equal(options.body,undefined);return Response.json(sample);
  });
  const page=await v1.poll(selector), row=page.envelopes[0];
  assert.equal(row.event.publishedAt,null);assert.equal(row.event.structuredFacts[0].numericValue,'318.023');
  assert.equal(row.event.structuredFacts[0].period,'2025-M03');
  assert.equal(row.rights.useInModel.structuredFacts,true);
  let calls=0;
  const v2=createBlsConnector('bls-api-v2',async(url,options)=>{
    calls++;assert.equal(url.search,'');assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body),{seriesid:['CUUR0000SA0'],registrationkey:credential,catalog:true});
    return Response.json(calls===1?sample:{status:'REQUEST_NOT_PROCESSED',message:['Daily threshold exceeded']});
  });
  await assert.rejects(v2.poll(selector),{code:'MISSING_CONFIGURATION'});assert.equal(calls,0);
  const cfg={...selector,configuration:{bls_registration_key:credential}};
  const response=await v2.poll(cfg);assert.ok(!JSON.stringify(response).includes(credential));
  await assert.rejects(v2.poll(cfg),{code:'RATE_LIMITED'});
  const cftc=createCftcTokenConnector(async(url,options)=>{
    assert.equal(url.searchParams.has('app_token'),false);
    assert.equal(options.headers.get('X-App-Token'),credential);
    return Response.json([]);
  });
  const market=input({kind:'cftc.disaggregated_futures',marketCode:'088691'});
  await assert.rejects(cftc.poll(market),{code:'MISSING_CONFIGURATION'});
  assert.ok(!JSON.stringify(await cftc.poll({...market,configuration:{cftc_app_token:credential}})).includes(credential));
});

test('one Telegram bot has one durable collector and a rotated credential can retry a rejected profile',async t=>{
  const registry=new ConnectorRegistry(); registry.register(telegram);
  const store=openNewsStore(':memory:'), configuration={telegram_bot_token:'test-value-one'};
  const c=new CollectorController(store,{registry,configuration});
  t.after(async()=>{await c.dispose();store.close();});
  const selector={kind:'telegram.channel_posts'};
  const first=await c.collect({...setup('one','telegram-posts','telegram_bot',selector),auto_start:false});
  assert.equal(first.status,'ok',JSON.stringify(first.errors));
  const second=setup('two','telegram-posts','telegram_bot',selector);
  assert.equal((await c.collect(second)).errors[0].code,'SOURCE_CONFLICT');
  assert.equal(c.catalog.find('channel','two'),null);
  const source=first.data.source, defaultAccess=c.catalog.sourceAccess(source);
  c.catalog.setAccess(source,{...defaultAccess,collect:{status:'denied',basis:'Rejected token.'}},configuration);
  assert.equal(c.catalog.sourceAccess(source).collect.status,'denied');
  configuration.telegram_bot_token='test-value-two';
  assert.equal(c.catalog.sourceAccess(source).collect.status,defaultAccess.collect.status);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM news_catalog_meta').all()).includes('test-value'));
  await c.collect({action:'set_state',operation_id:'retire-one',collector_id:'collector-one',desired_state:'retired'});
  assert.equal((await c.collect(second)).status,'ok');
});

test('a legacy Jin10 source loses its stored read grant when the local reference is withdrawn',async t=>{
  const registry=new ConnectorRegistry(); registry.register(jin10);
  const store=openNewsStore(':memory:'), configuration={};
  const c=new CollectorController(store,{registry,configuration});
  t.after(async()=>{await c.dispose();store.close();});
  const {data}=await c.collect({...setup('licensed','jin10-public',null,{kind:'jin10.public_flash'}),auto_start:false});
  assert.equal(data.checks[0].code,'MISSING_CONFIGURATION');
  configuration.jin10_grant_reference='fixture-only local grant';
  const {access}=await jin10.checkAccess({configuration});
  c.catalog.setAccess(data.source,access,configuration);
  assert.equal(c.catalog.accessFor(data.channel.ref).readStored.status,'allowed');
  delete configuration.jin10_grant_reference;
  assert.equal(c.catalog.accessFor(data.channel.ref).readStored.status,'unknown');
  assert.throws(()=>c.catalog.resolveAccess([data.channel.ref],'freeze'),{code:'PERMISSION_DENIED'});
});
