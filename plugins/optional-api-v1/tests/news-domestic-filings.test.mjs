import test from 'node:test';
import assert from 'node:assert/strict';
import {createCninfoConnector, createSseConnector} from '../packages/news-stream/src/connectors/domestic-filings.js';
import {ConnectorRegistry, validateInput} from '../packages/news-stream/src/connectors/registry.js';
import {prepareEnvelope} from '../packages/news-stream/src/normalize.js';

const received = Date.UTC(2026,10,27,12);
const sz = {kind:'cninfo.filings',market:'szse'}, sh = {kind:'cninfo.filings',market:'sse'};
const sse = {kind:'sse.disclosures',section:'listed'}, general = {kind:'sse.disclosures',section:'general'};
const channel = (selector, id='alerts') => ({spec:{selector},ref:{id,revision:1}});
const options = (selector,checkpoint, id) => ({channels:[channel(selector,id)],checkpoint,budget:{maxBytes:1024*1024,maxDurationMs:3000}});

function mock(...pages) {
  const calls = [];
  return {calls, now:() => received, fetchImpl(url,init) {
    calls.push({url:new URL(url),init});
    assert.ok(pages.length, 'The adapter should only request the selected list');
    const page = pages.shift();
    return page instanceof Response ? page : new Response(typeof page === 'string' ? page : JSON.stringify(page));
  }};
}

const cnRow = (id='100', extra={}) => ({
  secCode:'000001',secName:'发行人甲',announcementId:id,announcementTitle:'<em>测试</em>公告',
  announcementTime:Date.UTC(2026,10,27,4,23,12),adjunctUrl:'finalpage/2026-11-27/' + id + '.PDF',
  pageColumn:'SZZB',orgName:null,announcementTypeName:'临时公告',announcementContent:'正文不应复制',...extra,
});
const cnPage = (rows,total=rows.length) => ({announcements:rows,totalAnnouncement:total});
const sseRow = (id, date='2026-11-27 07:34') => ({
  discloseId:id,discloseDate:date,bulletinTitle:'测试公告',bulletinClassic:'M_LC_BULLETIN',
  bulletinUrl:'/disclosure/listedinfo/announcement/c/new/2026-11-27/' + id + '.pdf',
  securityCode:'600001',securityAbbr:'被披露的公司',isHolderDisclose:'1',
});
const ssePage = (...rows) => ({publishStatus:1,publishData:rows});
const generalPage = '<div id="createPage" class="createPagegeneral"></div><dl><dd><span>2026-11-27</span>' +
  '<a target="_blank" href="/disclosure/announcement/general/types/c/c_20261127_511.shtml" title="测试">测试公开公告</a>' +
  '</dd></dl><a href="https://outside.invalid/unrelated">页脚广告</a>';
function stored(env,desc) {
  const batch={sourceRef:{id:desc.id,revision:1},channelRefs:env.channelRefs};
  return prepareEnvelope(env,batch,received);
}

test('official disclosure connectors declare closed selectors, local index access, and independent work for each index',async () => {
  for (const [create, selectors] of [[createCninfoConnector,[sz,sh]],[createSseConnector,[sse,general]]]) {
    const net=mock();
    const connector=create(net), description=connector.describe();
    new ConnectorRegistry().register(connector);
    assert.equal(description.isolateSelectors,true);
    assert.equal(description.accessRequirements.authentication,'none');
    assert.equal(description.access.useInModel.status,'unknown');
    assert.equal(description.historyCapability.supported,false);
    validateInput(description.sourceInputSchema,{connectorId:description.id,label:'本地披露索引',configurationProfileId:null},'source');
    for (const selector of selectors) validateInput(description.channelInputSchema,selector,'selector');
    await assert.rejects(connector.poll(options({...selectors[0],url:'https://outside.invalid'})),{code:'INVALID_INPUT'});
    await assert.rejects(connector.poll({channels:selectors.map(s=>channel(s))}),{code:'INVALID_INPUT'});
    assert.equal(net.calls.length,0);
  }
});

test('CNINFO posts the fixed read-only market form, retains source links and provenance, and ignores filing content',async () => {
  const midnight=Date.parse('2026-11-27T00:00:00+08:00');
  const net=mock(cnPage([cnRow()],120),cnPage([cnRow('101',{announcementTime:midnight,orgName:'单独署名的披露人'})],90));
  const c=createCninfoConnector(net);
  const input=options(sz);
  input.channels.push(channel(sz,'watch'));
  const result=await c.poll(input), second=await c.poll(options(sh,result.nextCheckpoint));
  assert.deepEqual(net.calls.map(x=>[x.url.href,x.init.method,x.init.body.get('column'),x.init.body.get('plate')]),[
    ['https://www.cninfo.com.cn/new/hisAnnouncement/query','POST','szse','sz'],
    ['https://www.cninfo.com.cn/new/hisAnnouncement/query','POST','sse','sh'],
  ]);
  assert.ok(net.calls.every(x=>x.init.body.get('pageSize')==='30' && !x.init.headers.has('authorization') && !x.init.headers.has('if-none-match')));
  assert.equal(result.coverageEvidence.providerTotal,120);
  assert.equal(result.coverageEvidence.itemCount,1);
  assert.equal(result.coverageEvidence.terminalReason,'rolling_limit');
  assert.equal(result.envelopes[0].channelRefs.length,2);
  const record=stored(result.envelopes[0],c.describe());
  assert.equal(record.publicData.title,'测试公告');
  assert.equal(record.publicData.kind,'filing');
  assert.equal(record.publicData.publisher.name,'巨潮资讯网');
  assert.equal(record.publicData.attribution.originalUrl,'https://static.cninfo.com.cn/finalpage/2026-11-27/100.PDF');
  assert.equal(record.publicData.attribution.namedSource,null);
  assert.deepEqual(record.publicData.entities,[{namespace:'szse',id:'000001',rawLabel:'发行人甲'}]);
  assert.equal(record.publicData.publishedAt,Date.UTC(2026,10,27,4,23,12));
  assert.equal(record.publicData.sourceTime.precision,'second');
  assert.equal(record.publicData.content.status,'headline_only');
  assert.equal(record.raw,null);
  assert.equal(record.text,null);
  assert.equal(record.rights.useInModel,false);
  assert.equal(second.windowGap,false);
  const change=stored(second.envelopes[0],c.describe()).publicData;
  assert.equal(change.publishedAt,null);
  assert.equal(change.sourceTime.raw,String(midnight));
  assert.equal(change.sourceTime.precision,'day');
  assert.equal(change.attribution.namedSource.name,'单独署名的披露人');
});

test('SSE uses the publisher’s static file, revalidates its representation and never invents a release hour',async () => {
  const rows=ssePage(sseRow('101'),sseRow('102','2026-11-27'),sseRow('103','2026-02-30 25:71'));
  const net=mock(new Response(JSON.stringify(rows),{headers:{etag:'"v1"'}}),new Response(null,{status:304}));
  const c=createSseConnector(net);
  const first=await c.poll(options(sse)),unchanged=await c.poll(options(sse,first.nextCheckpoint));
  assert.equal(net.calls[0].url.pathname,'/disclosure/listedinfo/announcement/json/stock_bulletin_publish_order.json');
  assert.equal(net.calls[1].init.headers.get('if-none-match'),'"v1"');
  assert.equal(unchanged.notModified,true);
  assert.equal(unchanged.nextCheckpoint.window,first.nextCheckpoint.window);
  const [a,b,invalid]=first.envelopes.map(e=>stored(e,c.describe()).publicData);
  assert.equal(a.publishedAt,Date.parse('2026-11-27T07:34:00+08:00'));
  assert.equal(a.sourceTime.precision,'minute');
  assert.equal(a.attribution.namedSource,null);
  assert.equal(a.sourceUrl,'https://static.sse.com.cn/disclosure/listedinfo/announcement/c/new/2026-11-27/101.pdf');
  assert.equal(b.publishedAt,null);
  assert.deepEqual(b.sourceTime,{raw:'2026-11-27',timezone:'Asia/Shanghai',precision:'day',parserVersion:'1'});
  assert.equal(invalid.publishedAt,null);
  const [notice,overview]=[new Response(null,{status:304}),'<body>verify access</body>'];
  await assert.rejects(createSseConnector(mock(notice)).poll(options(sse)),{code:'SOURCE_UNAVAILABLE'});
  await assert.rejects(createSseConnector(mock(overview)).poll(options(general)),{code:'CONTRACT_CHANGED'});
});

test('SSE general announcements are exchange-authored, dated links from the public notices section',async () => {
  const net=mock(generalPage), c=createSseConnector(net);
  const page=await c.poll(options(general)), [record]=page.envelopes.map(e=>stored(e,c.describe()));
  assert.equal(net.calls[0].url.href,'https://www.sse.com.cn/disclosure/announcement/general/');
  assert.equal(page.envelopes.length,1);
  assert.equal(record.publicData.kind,'exchange_announcement');
  assert.equal(record.publicData.attribution.namedSource.name,'上海证券交易所');
  assert.equal(record.publicData.attribution.originalUrl,'https://www.sse.com.cn/disclosure/announcement/general/types/c/c_20261127_511.shtml');
  assert.equal(record.publicData.title,'测试公开公告');
  assert.equal(record.publicData.sourceTime.precision,'day');
  assert.equal(record.publicData.publishedAt,null);
  assert.equal(record.rights.useInModel,false);
  assert.equal(record.raw,null);
});

test('bad index records and denials do not advance the checkpoint; an empty observation keeps the previous overlap window',async () => {
  const net=mock(cnPage([cnRow('1')]),{announcements:null,totalAnnouncement:0},{changed:[]},
    new Response(null,{status:403}),cnPage([cnRow('2',{adjunctUrl:'https://outside.invalid/paywalled.pdf'})]),
    cnPage([cnRow('2')]));
  const c=createCninfoConnector(net);
  const first=await c.poll(options(sz)), empty=await c.poll(options(sz,first.nextCheckpoint));
  assert.equal(empty.windowGap,false);
  assert.equal(empty.nextCheckpoint.window,first.nextCheckpoint.window);
  await assert.rejects(c.poll(options(sz,empty.nextCheckpoint)),{code:'CONTRACT_CHANGED'});
  await assert.rejects(c.poll(options(sz,empty.nextCheckpoint)),{code:'PERMISSION_DENIED'});
  const resumed=await c.poll(options(sz,empty.nextCheckpoint));
  assert.equal(resumed.windowGap,true);
  assert.equal(stored(resumed.envelopes[0],c.describe()).publicData.sourceUrl,null);
  const overlapping=await c.poll(options(sz,resumed.nextCheckpoint));
  assert.equal(overlapping.windowGap,false);
});
