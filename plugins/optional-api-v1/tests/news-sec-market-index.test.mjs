import test from 'node:test';
import assert from 'node:assert/strict';
import {createSecMarketIndexConnector} from '../packages/news-stream/src/connectors/sec-market-index.js';
import {createSecEdgarConnector} from '../packages/news-stream/src/connectors/sec-edgar.js';
import {ConnectorRegistry, validateInput} from '../packages/news-stream/src/connectors/registry.js';
import {prepareEnvelope} from '../packages/news-stream/src/normalize.js';

const day='2024-11-01', selector={kind:'sec.filing_index',date:day}, ref={id:'daily-filings',revision:1};
const identity='Sesame fixture contact@example.invalid';
const config={sec_user_agent:identity};
const input=(s=selector,extra={})=>({channels:[{ref,spec:{selector:s}}],configuration:config,...extra});
const heading='CIK|Company Name|Form Type|Date Filed|Filename';
// The filing identifiers and date are also published on the SEC filing-detail page
// /Archives/edgar/data/320193/000032019324000123/0000320193-24-000123-index.htm.
const apple='320193|Apple Inc.|10-K|20241101|edgar/data/320193/0000320193-24-000123.txt';
const coFiler='55555|Fixture Co|SC 13G/A|2024-11-01|edgar/data/320193/0000320193-24-000123.txt';
const document=(...rows)=>['Description: Master Index of EDGAR Dissemination Feed by CIK Number',heading,'---------------',...rows,''].join('\r\n');
const mock=(...queue)=>{
  const calls=[];
  return {calls,fetchImpl:async (url,init)=>{
    calls.push({url:new URL(url),init});
    assert.ok(queue.length,'Unexpected outbound SEC request');
    const value=queue.shift();
    return value instanceof Response ? value : new Response(value);
  }};
};

test('the whole-market index and the single-company submissions API share the same real-contact configuration',async()=>{
  const net=mock(), c=createSecMarketIndexConnector(net), d=c.describe();
  new ConnectorRegistry().register(c);
  assert.deepEqual(d.configurationProfiles,createSecEdgarConnector().describe().configurationProfiles);
  assert.equal(d.accessRequirements.identityHeaderRequired,true);
  validateInput(d.sourceInputSchema,{connectorId:'sec-market-index',label:'EDGAR index',configurationProfileId:'sec_identity'},'source');
  assert.equal(d.historyCapability.supported,false);
  for (const source of [{}, {sec_user_agent:'no contact address'}, {sec_user_agent:'Contact\r\nInjected: yes@example.invalid'}])
    await assert.rejects(c.poll(input(selector,{configuration:source})),{code:'MISSING_CONFIGURATION'});
  for (const date of ['2024-02-30','1994-06-30','2024/11/01','https://outside.invalid'])
    await assert.rejects(c.poll(input({kind:selector.kind,date})),{code:'INVALID_INPUT'});
  await assert.rejects(c.poll(input({...selector,cik:'320193'})),{code:'INVALID_INPUT'});
  assert.equal(net.calls.length,0);
});

test('one dated file covers all filers, preserves co-filer entries and has no acceptance timestamp or filing text',async()=>{
  const net=mock(new Response(document(apple,coFiler),{headers:{etag:'"1"'}}),new Response(null,{status:304}));
  const c=createSecMarketIndexConnector(net), first=await c.poll(input());
  assert.equal(net.calls[0].url.href,'https://www.sec.gov/Archives/edgar/daily-index/2024/QTR4/master.20241101.idx');
  assert.equal(net.calls[0].init.headers.get('user-agent'),identity);
  assert.equal(first.coverageEvidence.itemCount,2);
  assert.equal(first.coverageEvidence.terminalReason,'exhausted');
  const items=first.envelopes.map(e=>prepareEnvelope(e,{sourceRef:{id:'sec-market-index',revision:1},channelRefs:[ref]},Date.now()));
  const [filing,other]=items;
  assert.notEqual(filing.eventId,other.eventId);
  assert.equal(filing.publicData.publishedAt,null);
  assert.equal(filing.publicData.sourceTime.precision,'day');
  assert.equal(filing.publicData.sourceTime.raw,'20241101');
  assert.equal(filing.publicData.content.status,'structured');
  assert.equal(filing.publicData.attribution.namedSource.name,'Apple Inc.');
  assert.equal(filing.publicData.attribution.originalUrl,'https://www.sec.gov/Archives/edgar/data/320193/0000320193-24-000123.txt');
  assert.equal(filing.publicData.structuredFacts.find(x=>x.name==='cik').rawValue,'0000320193');
  assert.equal(filing.rights.useInModel,false);
  assert.equal(filing.raw,null);
  assert.equal(filing.text,null);
  assert.equal(JSON.stringify(first.nextCheckpoint).includes(identity),false);
  const second=await c.poll(input(selector,{checkpoint:first.nextCheckpoint}));
  assert.equal(net.calls[1].init.headers.get('if-none-match'),'"1"');
  assert.equal(second.notModified,true);
  assert.equal(second.envelopes.length,0);
});

test('archive date changes never reuse another day’s validator and historical filenames match SEC directory conventions',async()=>{
  const net=mock(new Response(document(apple),{headers:{etag:'"1"'}}),document());
  const c=createSecMarketIndexConnector(net),first=await c.poll(input());
  const older=await c.poll(input({...selector,date:'1996-01-02'},{checkpoint:first.nextCheckpoint}));
  assert.equal(net.calls[1].url.href,'https://www.sec.gov/Archives/edgar/daily-index/1996/QTR1/master.960102.idx');
  assert.equal(net.calls[1].init.headers.get('if-none-match'),null);
  assert.equal(older.nextCheckpoint.date,'1996-01-02');
  assert.equal(older.coverageEvidence.itemCount,0);
});

test('a missing day, rejection, throttling, oversized file, or malformed row cannot produce a partial success or checkpoint',async()=>{
  const net=mock(new Response(null,{status:404}),new Response(null,{status:403}),
    new Response(null,{status:429,headers:{'retry-after':'15'}}),new Response(null,{status:304}),
    document(apple),document(apple,'wrong row'),document(apple.replace('edgar/data/320193/','https://outside.invalid/')),
    '<html>Blocked</html>');
  const c=createSecMarketIndexConnector(net);
  await assert.rejects(c.poll(input()),{code:'SOURCE_UNAVAILABLE'});
  await assert.rejects(c.poll(input()),{code:'PERMISSION_DENIED'});
  await assert.rejects(c.poll(input()),error=>error.code==='RATE_LIMITED'&&error.retryAfterMs===15000);
  await assert.rejects(c.poll(input()),{code:'SOURCE_UNAVAILABLE'});
  await assert.rejects(c.poll(input(selector,{budget:{maxBytes:32,maxDurationMs:5000}})),{code:'RESOURCE_BUDGET'});
  for (let i=0;i<3;i++) await assert.rejects(c.poll(input()),{code:'CONTRACT_CHANGED'});
  assert.equal(net.calls.length,8);
});
