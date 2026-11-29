import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CollectorController } from '../packages/news-stream/src/collector.js';
import { ConnectorRegistry } from '../packages/news-stream/src/connectors/registry.js';
import { createRssConnector } from '../packages/news-stream/src/connectors/rss.js';
import { openNewsStore } from '../packages/news-stream/src/storage.js';

const ok = result => {
  assert.equal(result.status, 'ok', JSON.stringify(result.errors));
  return result.data;
};
async function until(check, description) {
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for ' + description);
}
function feed(ids, etag) {
  const items = ids.map(id => '<item><guid isPermaLink="false">' + id + '</guid><title>Recorded RSS ' + id + '</title></item>').join('');
  return new Response('<rss version="2.0"><channel>' + items + '</channel></rss>', {headers:{ETag:etag}});
}

test('one RSS collector retains separate checkpoints and health through refusal and malformed XML', async t => {
  const routes = new Map([
    ['/feeds/press_all.xml', 'healthy'], ['/feeds/press_monetary.xml', 'refused'], ['/news/pressreleases.rss', 'malformed'],
  ]);
  const recoveryHeaders = new Map();
  let phase = 'initial', healthyCount = 0;
  const rss = createRssConnector({fetchImpl:async (url, request) => {
    const id = routes.get(url.pathname);
    assert.ok(id, 'Request escaped the three fixture feeds.');
    const validator = request.headers.get('If-None-Match');
    if (id === 'healthy') {
      healthyCount++;
      return feed(['anchor', 'healthy-' + healthyCount], '"healthy-' + healthyCount + '"');
    }
    const original = '"' + id + '-original"', restored = '"' + id + '-restored"';
    if (phase === 'broken') {
      const options = {status:id === 'refused' ? 403 : 200, headers:{ETag:'"invalid-response"'}};
      return new Response(id === 'refused' ? 'Refused' : '<html>Unexpected response</html>', options);
    }
    if (phase === 'repaired') {
      if (!recoveryHeaders.has(id)) recoveryHeaders.set(id, validator);
      return validator === restored ? new Response(null, {status:304}) : feed(['anchor', 'restored'], restored);
    }
    return validator === original ? new Response(null, {status:304}) : feed(['anchor'], original);
  }});
  const descriptor = rss.describe();
  assert.equal(descriptor.isolateSelectors, true);
  const registry = new ConnectorRegistry();
  registry.register({...rss, describe:() => ({...descriptor, minPollIntervalMs:8, maxRequestsPerMinute:60000})});
  const store = openNewsStore(':memory:');
  const controller = new CollectorController(store, {registry, leaseMs:600, requestTimeoutMs:300});
  t.after(async () => { await controller.dispose(); store.close(); });
  const source = ok(await controller.collect({action:'source_put', operation_id:'rss-source', source_id:'rss-source',
    source_spec:{connectorId:'rss',label:'Recorded public RSS',configurationProfileId:null}})).source;
  const refs = [];
  for (const [id, preset] of [['healthy','fed.press_all'], ['alias','fed.press_all'], ['refused','fed.monetary'], ['malformed','sec.press']]) {
    const channel = ok(await controller.collect({action:'channel_put', operation_id:'channel-' + id, channel_id:id,
      channel_spec:{label:id, state:'active', sourceRef:source.ref, selector:{kind:'rss.feed', feed:preset}}})).channel;
    refs.push(channel.ref);
  }
  ok(await controller.collect({action:'create', operation_id:'three-rss-presets', auto_start:true,
    spec:{mode:'poll',channelRefs:refs,poll:{intervalMs:12,maxBackoffMs:120},
      retention:{eventMs:60000,rawMs:60000,journalMs:60000},recovery:{backfillWhenSupported:false}}}));
  controller.activate();
  const members = store.db.prepare('SELECT COUNT(*) n FROM news_members WHERE channel=?');
  const count = id => members.get(id).n;
  const channelHealth = () => Object.fromEntries(ok(controller.discover({view:'channels',include_health:true})).items.map(c => [c.ref.id,c.health]));
  await until(() => count('healthy') && count('refused') && count('malformed'), 'both future failure paths to commit a real RSS window');
  const initial = channelHealth();
  phase = 'broken';
  await until(() => {
    const h = channelHealth();
    return h.refused.observedState === 'backing_off' && h.malformed.observedState === 'backing_off';
  }, 'independent channel backoffs');
  const before = count('healthy');
  await until(() => count('healthy') >= before + 2, 'additional healthy rows to commit while both other feeds are failing');
  const broken = channelHealth();
  assert.equal(broken.healthy.observedState, 'running');
  assert.deepEqual(broken.alias, broken.healthy);
  assert.equal(count('alias'), count('healthy'));
  for (const [id, code] of [['refused','SOURCE_UNAVAILABLE'], ['malformed','CONTRACT_CHANGED']]) {
    assert.equal(broken[id].lastSuccessfulReadAt, initial[id].lastSuccessfulReadAt);
    assert.ok(broken[id].errors.some(issue => issue.code === code), JSON.stringify(broken[id].errors));
    assert.equal(count(id), 1);
  }
  assert.match(broken.refused.errors.find(issue => issue.code === 'SOURCE_UNAVAILABLE').message, /refused/i);
  assert.ok(broken.healthy.lastSuccessfulReadAt > initial.healthy.lastSuccessfulReadAt);
  assert.equal(ok(controller.discover({view:'sources'})).items[0].access.collect.status, 'allowed');

  phase = 'repaired';
  await until(() => count('refused') === 2 && count('malformed') === 2, 'both recovered feeds to ingest from their own previous window');
  const repaired = channelHealth();
  for (const id of ['refused','malformed']) {
    assert.equal(recoveryHeaders.get(id), '"' + id + '-original"');
    assert.equal(repaired[id].observedState, 'running');
    assert.ok(repaired[id].lastSuccessfulReadAt > initial[id].lastSuccessfulReadAt);
    assert.ok(!repaired[id].errors.some(issue => ['SOURCE_UNAVAILABLE','CONTRACT_CHANGED'].includes(issue.code)));
  }
});

test('a publisher 429 pauses its own RSS feeds while another publisher continues',async t=>{
  let fedCalls=0,secCalls=0;
  const rss=createRssConnector({fetchImpl:async url=>{
    if(url.hostname==='www.federalreserve.gov'){
      fedCalls++;
      return new Response('Rate limited',{status:429,headers:{'Retry-After':'30'}});
    }
    assert.equal(url.hostname,'www.sec.gov');
    secCalls++;
    return feed(['healthy-'+secCalls],'"ok-'+secCalls+'"');
  }});
  const registry=new ConnectorRegistry(), spec=rss.describe();
  registry.register({...rss,describe:()=>({...spec,minPollIntervalMs:5,maxRequestsPerMinute:60000})});
  const store=openNewsStore(':memory:'), controller=new CollectorController(store,{registry,leaseMs:1000,requestTimeoutMs:300});
  t.after(async()=>{await controller.dispose();store.close();});
  const source=ok(await controller.collect({action:'source_put',operation_id:'ss',source_id:'rss',
    source_spec:{label:'rss',connectorId:'rss',configurationProfileId:null}})).source;
  const refs=[];
  for(const id of ['fed.monetary','fed.press_all','sec.press']){
    refs.push(ok(await controller.collect({action:'channel_put',operation_id:'ch-'+id,channel_id:id,
      channel_spec:{label:id,state:'active',sourceRef:source.ref,selector:{kind:'rss.feed',feed:id}}})).channel.ref);
  }
  ok(await controller.collect({action:'create',operation_id:'start',spec:{mode:'poll',channelRefs:refs,poll:{intervalMs:8,maxBackoffMs:30},
    retention:{eventMs:60000,rawMs:60000,journalMs:60000},recovery:{backfillWhenSupported:false}}}));
  controller.activate();
  await until(()=>secCalls>=2,'unrelated RSS domain to continue during Retry-After');
  assert.equal(fedCalls,1);
  const health=ok(controller.discover({view:'channels',include_health:true})).items;
  assert.equal(health.find(c=>c.ref.id==='sec.press').health.observedState,'running');
  for(const channel of health.filter(c=>c.ref.id.startsWith('fed.'))) assert.ok(channel.health.errors.some(e=>e.code==='RATE_LIMITED'));
});

test('multiple versions of one GUID on a newest-first page enter the journal oldest first',async()=>{
  const fixed=id=>'<item><guid isPermaLink="false">same</guid><title>Report</title><link>https://www.newsquawk.com/a</link><pubDate>'+id+'</pubDate></item>';
  const dates=['Fri, 27 Nov 2026 12:00:00 GMT','Fri, 27 Nov 2026 11:00:00 GMT','Fri, 27 Nov 2026 10:00:00 GMT'];
  const rss=createRssConnector({fetchImpl:async()=>new Response('<rss version="2.0"><channel>'+dates.map(fixed).join('')+'</channel></rss>')});
  const ref={id:'headlines',revision:1};
  const batch=await rss.poll({channels:[{ref,spec:{selector:{kind:'rss.feed',feed:'newsquawk.delayed_headlines'}}}]});
  assert.deepEqual(batch.envelopes.map(e=>e.event.publishedAt),dates.map(Date.parse).reverse());
  assert.equal(new Set(batch.envelopes.map(e=>e.event.providerEventId)).size,1);
});
