import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { Value } from '@sesame/plugin-sdk/schema/value';
import { connectorRegistry } from '../packages/news-stream/src/connectors/registry.js';
import '../packages/news-stream/src/connectors/installed.js';

const hostRoot = process.env.SESAME_HOST_ROOT;
const expanded = process.env.SESAME_NEWS_EXTENDED === '1';
const legacy = [
  ...['wscn.articles','fed.press_all','fed.monetary','ecb.press','boe.news','sec.press']
    .map(feed => ({id:feed, connectorId:'rss', selector:{kind:'rss.feed',feed}})),
  {id:'wscn', connectorId:'wscn-public', selector:{kind:'wscn.live'}},
  {id:'eastmoney', connectorId:'eastmoney-public', selector:{kind:'eastmoney.flash'}},
  {id:'okx', connectorId:'okx-announcements', selector:{kind:'okx.announcements',locale:'en-US'}},
  {id:'bybit', connectorId:'bybit-announcements', selector:{kind:'bybit.announcements',locale:'en-US'}},
];

function configurationExample(id,schema) {
  const fields={
    'bls-api-v2':{seriesId:'CUUR0000SA0'},
    'blockbeats-pro':{feed:'newsflash'},
    'cftc-app-token':{marketCode:'088691'},
    'finnhub-news':{category:'forex'},
    'fmp-stock-news':{symbol:'AAPL'},
    'fred-observations':{seriesId:'CPIAUCSL'},
    'reddit-posts':{subreddit:'economics'},
    'sec-edgar':{cik:'320193'},
    'sec-market-index':{date:'2025-01-03'},
  };
  const selector={kind:schema.properties.kind.const,...fields[id]};
  assert.ok(Value.Check(schema,selector),'Update the configuration preflight selector for '+id+': '+JSON.stringify(selector));
  return selector;
}

test('every configured connector admits its offline preflight example',()=>{
  for(const {description,adapter} of connectorRegistry.list()) {
    if(description.configurationProfiles.length) {
      const selector=configurationExample(description.id,description.channelInputSchema);
      adapter.validateSelector?.(selector);
    }
  }
});

test('a clean Sesame host collects public upstream pages and queries every committed channel', {
  skip: process.env.SESAME_NEWS_LIVE !== '1' || !hostRoot, timeout: 320_000,
}, async t => {
  const fromHost = path => import(pathToFileURL(join(hostRoot,path)));
  const { Runtime } = await fromHost('modules/agent/runtime.js');
  const { Store } = await fromHost('modules/agent/store.js');
  const { createHostContextV2 } = await fromHost('modules/plugins/host-v2/context.js');
  const dir = await mkdtemp(join(tmpdir(),'sesame-news-public-'));
  const state = new Store(join(dir,'state'));
  const runtime = await new Runtime(state,{piDir:join(dir,'pi'),officialPluginsDirectory:join(dir,'empty')}).init();
  t.after(async () => {
    try { await runtime.close(); } finally { state.close(); await rm(dir,{recursive:true,force:true,maxRetries:8}); }
  });
  const session = 'conv_main', workspace = runtime.workspaces.root(session);
  for (const [suite,name] of [['optional-api-v1','news-stream'],['api-v1','strategy-authoring']]) {
    const draft = join(workspace,name);
    await cp(new URL('../../'+suite+'/packages/'+name+'/',import.meta.url),draft,{recursive:true});
    const checked = await runtime.plugins.manager.test(session,{path:draft});
    assert.equal(checked.passed,true,JSON.stringify(checked.diagnostics));
    const installed = await runtime.plugins.manager.install(session,{path:draft,digest:checked.digest});
    assert.equal(installed.runtime_status,'ready',JSON.stringify(installed.diagnostics));
    runtime.plugins.activate(session,'sesame/'+name);
  }
  const host = createHostContextV2(runtime,runtime.capabilities.hostEntry,session);
  const call = (name,input) => invokeValue(host,'sesame/news-stream#'+name,input);
  const strategy = createHostContextV2(runtime,runtime.plugins.entry('sesame/strategy-authoring'),session);
  const catalog = await call('news_channels',{view:'connectors',access_profile:'anonymous_no_fee',include_schemas:true});
  assert.equal(catalog.status,'ok',JSON.stringify(catalog.errors));
  const byId = new Map(catalog.data.items.map(row=>[row.id,row]));
  const presets = byId.get('rss').channelInputSchema.properties.feed.enum;
  const candidates = expanded ? [
    ...presets.map(feed=>({id:feed,connectorId:'rss',selector:{kind:'rss.feed',feed}})),
    ...legacy.filter(row=>row.connectorId!=='rss'),
    ...['AAPL','MSFT'].map(symbol=>({id:'yahoo.'+symbol,connectorId:'yahoo-finance',selector:{kind:'yahoo.ticker_news',symbol}})),
    {id:'bls-cpi',connectorId:'bls-series',selector:{kind:'bls.series',seriesId:'CUUR0000SA0'}},
    {id:'cftc-gold',connectorId:'cftc-cot',selector:{kind:'cftc.disaggregated_futures',marketCode:'088691'}},
    {id:'gdelt-energy',connectorId:'gdelt-doc',selector:{kind:'gdelt.articles',query:'energy'}},
    ...['szse','sse'].map(market=>({id:'cninfo.'+market,connectorId:'cninfo-public',selector:{kind:'cninfo.filings',market}})),
    ...['listed','general'].map(section=>({id:'sse.'+section,connectorId:'sse-public',selector:{kind:'sse.disclosures',section}})),
  ] : legacy;
  const selected = process.env.SESAME_NEWS_CHANNELS?.split(',').filter(Boolean);
  const channels = selected ? candidates.filter(row=>selected.includes(row.id)) : candidates;
  if (selected) assert.deepEqual(channels.map(row=>row.id).sort(),[...new Set(selected)].sort());
  const full = await call('news_channels',{view:'connectors',access_profile:'any',include_schemas:true,page_size:200});
  assert.equal(full.status,'ok',JSON.stringify(full.errors));
  const profiles = full.data.items.filter(row=>row.configurationProfiles.length).map(row=>({connectorId:row.id,profiles:row.configurationProfiles}));
  if (expanded) {
    for (const entry of profiles) {
      const absent=entry.profiles.find(profile=>!profile.configured);
      if (!absent) continue;
      const row=full.data.items.find(item=>item.id===entry.connectorId);
      const id='preflight-'+entry.connectorId;
      const guarded=await call('news_collect',{action:'setup',operation_id:id,collector_id:id,auto_start:false,source_id:id,
        source_spec:{label:id,connectorId:entry.connectorId,configurationProfileId:absent.id},channel_id:id,
        channel_spec:{label:id,state:'active',selector:configurationExample(entry.connectorId,row.channelInputSchema)}});
      assert.equal(guarded.status,'ok',id+' '+JSON.stringify(guarded.errors));
      assert.deepEqual(guarded.data.checks.map(c=>c.code),['MISSING_CONFIGURATION'],id);
      entry.preflight={status:'MISSING_CONFIGURATION',missingFields:guarded.data.checks[0].fieldErrors.map(error=>error.path)};
    }
  }
  const observed = [];
  const startAt = Date.now()-1;
  const minute = 60_000, day = 86_400_000;
  for (const {id,connectorId,selector} of channels) {
    assert.ok(catalog.data.items.some(entry => entry.id === connectorId));
    const setup = await call('news_collect',{action:'setup',operation_id:'start-'+id,collector_id:id,source_id:'source-'+id,
      source_spec:{connectorId,label:id,configurationProfileId:null},channel_id:id,channel_spec:{label:id,selector,state:'active'},
      ...(expanded ? {} : {collector_spec:{mode:'poll',poll:{intervalMs:minute,maxBackoffMs:2*minute},retention:{eventMs:day,rawMs:day,journalMs:day},
        recovery:{backfillWhenSupported:false}}})});
    assert.equal(setup.status,'ok',id+': '+JSON.stringify(setup.errors));
  }
  const pending = new Set(channels.map(item => item.id));
  const lastError = new Map();
  const deadline = Date.now()+(expanded ? 280_000 : 240_000);
  while (pending.size && Date.now()<deadline) {
    const list = await call('news_channels',{view:'channels',include_health:true});
    assert.equal(list.status,'ok',JSON.stringify(list.errors));
    for (const channel of list.data.items) {
      const id = channel.ref.id, health = channel.health;
      if (!pending.has(id)) continue;
      if (health.lastSuccessfulReadAt === null) {
        const upstream = health.errors.filter(error => error.code!=='RUNTIME_NOT_RESIDENT' &&
          (error.code!=='RATE_LIMITED' || expanded && !/shared source quota|publisher requested a pause/i.test(error.message)));
        if (upstream.length) {
          lastError.set(id,upstream.map(e=>({code:e.code,message:e.message})));
          if (upstream.some(e=>!e.retryable) || expanded && upstream.some(e=>['SOURCE_UNAVAILABLE','RATE_LIMITED'].includes(e.code))) {
            observed.push({id,errors:lastError.get(id)});
            pending.delete(id);
            await call('news_collect',{action:'set_state',operation_id:'pause-error-'+id,collector_id:id,desired_state:'paused'});
          }
        }
        continue;
      }
      const read = await call('news_collect',{action:'read',collector_id:id});
      assert.equal(read.status,'ok',JSON.stringify(read.errors));
      const req = {channelRefs:[channel.ref],window:{startAt,endAt:Date.now()},revisionPolicy:'all_revisions'};
      const result = await call('news_query',{action:'query',request:req,page_size:200});
      assert.equal(result.status,'ok',id+': '+JSON.stringify(result.errors));
      const items = [...result.data.items];
      let cursor = result.data.nextCursor;
      while (cursor) {
        const more = await call('news_query',{action:'query',cursor,page_size:200});
        assert.equal(more.status,'ok',JSON.stringify(more.errors));
        items.push(...more.data.items);
        cursor = more.data.nextCursor;
      }
      const collector = read.data.runtime;
      assert.equal(items.length,collector.metrics.insertedVersionCount,id);
      const statuses = {};
      for (const {event} of items) statuses[event.content.status]=(statuses[event.content.status]??0)+1;
      const modelEligible = ['fed.press_all','fed.monetary','sec.press','bls-cpi','cftc-gold'].includes(id);
      const modelQuery = await invokeValue(strategy,'sesame/news-stream#news_query',{action:'query',request:req,page_size:1});
      if (modelEligible) {
        assert.equal(modelQuery.status,'ok',id+': '+JSON.stringify(modelQuery.errors));
        assert.ok(modelQuery.data.items.some(item => item.event.title && item.event.sourceUrl));
        assert.equal(modelQuery.data.items[0].event.content.rawRef,null);
        if (id==='bls-cpi' || id==='cftc-gold') assert.ok(modelQuery.data.items[0].event.structuredFacts.length);
        if (id==='fed.monetary') {
          const frozen = await invokeValue(strategy,'sesame/news-stream#news_query',{action:'freeze',operation_id:'model-fed-window',request:req});
          assert.equal(frozen.status,'ok',JSON.stringify(frozen.errors));
          const file = await host.resources.read(frozen.data.windowRef,{part:'content',entry:'rows.json',encoding:'base64'});
          const rows = JSON.parse(Buffer.from(file.content,'base64').toString('utf8'));
          assert.ok(rows.some(row=>row.content && row.content===row.title && row.publisher && row.sourceUrl?.startsWith('https://www.federalreserve.gov/')));
        }
      } else {
        assert.equal(modelQuery.status,'blocked',id);
        assert.equal(modelQuery.errors[0].code,'PERMISSION_DENIED',id);
      }
      observed.push({id,queried:items.length,rejected:collector.metrics.rejectedCount,failedRequests:collector.metrics.failedRequests,contentStatuses:statuses,
        withAttribution:items.filter(row=>row.event.attribution?.feedPublisher?.name).length,
        strategyQuery:modelQuery.status,page:collector.lastPageEvidence});
      const paused = await call('news_collect',{action:'set_state',operation_id:'pause-'+id,collector_id:id,desired_state:'paused'});
      assert.equal(paused.status,'ok',JSON.stringify(paused.errors));
      pending.delete(id);
    }
    if (pending.size) await delay(650);
  }
  for (const id of pending) observed.push({id,errors:lastError.get(id) ?? [{code:'DEADLINE',message:'No first page before the live check ended.'}]});
  const report = {startedAt:new Date(startAt).toISOString(),finishedAt:new Date().toISOString(),...(expanded?{profiles}:{}),
    packageDigest:runtime.plugins.entry('sesame/news-stream').digest,channels:observed.sort((a,b)=>a.id.localeCompare(b.id))};
  if (process.env.SESAME_NEWS_REPORT) await writeFile(process.env.SESAME_NEWS_REPORT,JSON.stringify(report,null,2)+'\n');
  for (const row of report.channels) t.diagnostic(row.id+' '+(row.errors ? JSON.stringify(row.errors) : row.queried+' queried, '+row.rejected+' rejected'));
  if (!expanded) assert.deepEqual(observed.filter(row=>!row.queried || row.rejected!==0 || !row.page).map(row=>row.id),[]);
  else {
    assert.equal(report.channels.length,channels.length);
    assert.ok(observed.some(row=>row.queried>0),'expected at least one real queried item');
    if (!selected) {
      assert.ok(observed.some(row=>row.id.startsWith('yahoo.') && row.queried>0));
      assert.ok(observed.some(row=>!legacy.some(old=>old.id===row.id) && presets.includes(row.id) && row.queried>0));
    }
    assert.ok(observed.every(row=>row.errors ? row.errors.every(e=>['SOURCE_UNAVAILABLE','RATE_LIMITED','DEADLINE'].includes(e.code)) : row.rejected===0 && row.page));
  }
});
