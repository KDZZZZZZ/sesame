import test from 'node:test';
import assert from 'node:assert/strict';
import {createCftcConnector} from '../packages/news-stream/src/connectors/cftc-cot.js';
import {createGdeltConnector} from '../packages/news-stream/src/connectors/gdelt-doc.js';
import {createSecEdgarConnector} from '../packages/news-stream/src/connectors/sec-edgar.js';
import {ConnectorRegistry} from '../packages/news-stream/src/connectors/registry.js';
import {prepareEnvelope} from '../packages/news-stream/src/normalize.js';

const ref = {id: 'index-channel', revision: 1};
const sourceRef = {id: 'index-source', revision: 1};
const input = selector => ({channels: [{ref, spec: {selector}}], budget: {maxDurationMs: 5000, maxBytes: 4 * 1024 * 1024}});
const json = (payload, headers) => Response.json(payload, {headers});
const company = {kind: 'sec.submissions', cik: '320193'};
const market = {kind: 'cftc.disaggregated_futures', marketCode: '088691'};
const query = {kind: 'gdelt.articles', query: '"oil prices" OR copper'};
const cot = (day, interest = '12345') => ({id: day + '-088691-F', report_date_as_yyyy_mm_dd: day + 'T00:00:00.000',
  market_and_exchange_names: 'GOLD - COMMODITY EXCHANGE INC.', cftc_contract_market_code: '088691', open_interest_all: interest});
const normalize = envelope => prepareEnvelope(envelope, {sourceRef, channelRefs: [ref]}, Date.now());

test('public indices expose their credential, access and bounded-coverage contracts', () => {
  const registry = new ConnectorRegistry();
  for (const adapter of [createCftcConnector(), createSecEdgarConnector(), createGdeltConnector()]) {
    registry.register(adapter);
    const description = registry.get(adapter.describe().id).description;
    assert.equal(description.accessRequirements.registration, 'none');
    assert.equal(description.accessRequirements.authentication, 'none');
    assert.equal(description.access.useInModel.status, description.id === 'cftc-cot' ? 'allowed' : 'unknown');
    assert.equal(description.historyCapability.supported, false);
  }
  const sec = registry.get('sec-edgar').description;
  assert.equal(sec.accessRequirements.identityHeaderRequired, true);
  assert.deepEqual(sec.configurationProfiles[0].fieldIds, ['sec_user_agent']);
});

test('CFTC scopes data to the selected market and keeps observation and publication distinct across revisions', async () => {
  let rows = [cot('2026-11-17')];
  const connector = createCftcConnector(async url => {
    assert.equal(url.origin, 'https://publicreporting.cftc.gov');
    assert.equal(url.searchParams.get('cftc_contract_market_code'), '088691');
    assert.equal(url.searchParams.get('$limit'), '24');
    return json(rows);
  });
  const first = await connector.poll(input(market));
  const original = normalize(first.envelopes[0]);
  assert.equal(original.publicData.publishedAt, null);
  assert.equal(original.publicData.structuredFacts.find(f => f.name === 'open_interest_all').unit, 'contracts');
  assert.equal(original.rights.useInModel.structuredFacts, true);
  assert.equal(original.rights.useInModel.raw, false);
  rows = [cot('2026-11-17', '23456')];
  const update = await connector.poll({...input(market), checkpoint: first.nextCheckpoint});
  const revised = normalize(update.envelopes[0]);
  assert.equal(revised.eventId, original.eventId);
  assert.notEqual(revised.semanticHash, original.semanticHash);
  assert.equal(update.windowGap, false);
  rows = [cot('2026-11-24')];
  assert.equal((await connector.poll({...input(market), checkpoint: first.nextCheckpoint})).windowGap, true);
  rows[0].cftc_contract_market_code = '000001';
  await assert.rejects(connector.poll(input(market)), {code: 'SOURCE_UNAVAILABLE'});
});

test('GDELT sends a bounded discovery query and retains publisher attribution without claiming an article release time', async () => {
  let calls = 0;
  const connector = createGdeltConnector(async (url, {headers}) => {
    calls++;
    assert.equal(url.origin, 'https://api.gdeltproject.org');
    assert.equal(url.searchParams.get('query'), query.query);
    assert.equal(url.searchParams.get('maxrecords'), '250');
    if (calls === 2) {
      assert.equal(headers.get('if-none-match'), '"seen"');
      return new Response(null, {status: 304});
    }
    return json({articles: [{title: 'Energy update', url: 'https://example.org/report', domain: 'example.org',
      language: 'English', sourcecountry: 'United States', seendate: '20261126T120000Z'}]}, {etag: '"seen"'});
  });
  const first = await connector.poll(input(query));
  const entry = normalize(first.envelopes[0]);
  assert.equal(entry.publicData.publishedAt, null);
  assert.equal(entry.publicData.attribution.namedSource.name, 'example.org');
  assert.equal(entry.publicData.attribution.feedPublisher.id, 'gdelt');
  assert.equal(entry.publicData.structuredFacts[0].rawValue, '20261126T120000Z');
  assert.equal(entry.rights.useInModel, false);
  assert.equal(first.coverageEvidence.terminalReason, 'rolling_limit');
  assert.equal((await connector.poll({...input(query), checkpoint: first.nextCheckpoint})).notModified, true);
  await assert.rejects(connector.poll(input({...query, query: 'line\nbreak'})), {code: 'INVALID_INPUT'});
  assert.equal(calls, 2);
});

test('SEC requires configured identification before transport and restricts filings to the requested CIK', async () => {
  const contact = 'Sesame fixture test@example.invalid';
  let calls = 0;
  const data = {cik: '0000320193', name: 'Example issuer', filings: {recent: {
    accessionNumber: ['0000320193-26-000001'], form: ['10-Q'], filingDate: ['2026-11-20'],
    acceptanceDateTime: ['2026-11-20T16:01:00Z'], primaryDocument: ['../forbidden']} }};
  const connector = createSecEdgarConnector(async (url, {headers}) => {
    calls++;
    assert.equal(url.href, 'https://data.sec.gov/submissions/CIK0000320193.json');
    assert.equal(headers.get('user-agent'), contact);
    return json(data);
  });
  await assert.rejects(connector.poll(input(company)), {code: 'MISSING_CONFIGURATION'});
  assert.equal(calls, 0);
  const args = {...input(company), configuration: {sec_user_agent: contact}};
  const batch = await connector.poll(args);
  const event = normalize(batch.envelopes[0]);
  assert.equal(event.publicData.sourceUrl, 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/0000320193-26-000001-index.html');
  assert.equal(event.publicData.publishedAt, null);
  assert.equal(event.publicData.structuredFacts.find(f => f.name === 'acceptance_datetime').rawValue, '2026-11-20T16:01:00Z');
  assert.ok(!JSON.stringify(batch).includes(contact));
  data.cik = '1';
  await assert.rejects(connector.poll(args), {code: 'SOURCE_UNAVAILABLE'});
});
