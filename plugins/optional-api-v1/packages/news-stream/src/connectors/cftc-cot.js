import {requireThat} from './registry.js';
import {publicQueryIndex} from './public-query-index.js';
import {profileFor} from '../source-options.js';

const origin = 'https://publicreporting.cftc.gov';
const endpoint = origin + '/resource/72hh-3qpy.json';
const positionColumns = ['open_interest_all', 'prod_merc_positions_long', 'prod_merc_positions_short',
  'swap_positions_long_all', 'swap__positions_short_all', 'm_money_positions_long_all', 'm_money_positions_short_all'];
const spec = {
  id: 'cftc-cot', kind: 'cftc.disaggregated_futures', eventKind: 'macro_release', origin,
  fields: {marketCode: {type: 'string', pattern: '^[0-9A-Z]{6}$'}},
  intervalMs: 3600000, rpm: 6, checkedAt: Date.parse('2026-11-27T06:02:31Z'),
  references: [origin + '/Commitments-of-Traders/Disaggregated-Futures-Only/72hh-3qpy',
    origin + '/stories/s/Public-Reporting-FAQ/inwp-fmhz/', 'https://www.cftc.gov/MarketReports/CommitmentsofTraders/index.htm',
    'https://www.cftc.gov/WebPolicy/index.htm'],
  access: 'CFTC publishes Disaggregated Futures Only positions through its public reporting API, including anonymous queries.',
  statisticsPolicy: 'CFTC public-domain government information. Use only the reported market, week, source link and aggregate position counts.',
  request({marketCode}) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({cftc_contract_market_code: marketCode,
      $order: 'report_date_as_yyyy_mm_dd DESC', $limit: '24'});
    return {url};
  },
  events(rows, {marketCode}) {
    requireThat(Array.isArray(rows) && rows.length <= 24, 'SOURCE_UNAVAILABLE', 'Invalid CFTC report list.');
    return rows.map(row => {
      const day = row?.report_date_as_yyyy_mm_dd?.slice(0, 10);
      requireThat(typeof row?.id === 'string' && row.id.length > 0 && row.cftc_contract_market_code === marketCode
        && typeof row.market_and_exchange_names === 'string' && /^\d{4}-\d\d-\d\d$/.test(day),
      'SOURCE_UNAVAILABLE', 'Invalid CFTC market identity or observation date.');
      const facts = [{name: 'report_date_as_yyyy_mm_dd', rawValue: day, role: 'observation_date'},
        {name: 'cftc_contract_market_code', rawValue: marketCode}];
      for (const name of positionColumns) {
        const raw = row[name];
        if (raw == null || raw === '') continue;
        requireThat(typeof raw === 'string' && /^\d+$/.test(raw), 'SOURCE_UNAVAILABLE', 'Invalid CFTC position count.');
        facts.push({name, rawValue: raw, numericValue: raw, unit: 'contracts', period: day});
      }
      requireThat(facts.some(f => f.name === 'open_interest_all'), 'SOURCE_UNAVAILABLE', 'Missing CFTC open interest.');
      const url = new URL(endpoint);
      url.searchParams.set('id', row.id);
      return {providerEventId: '72hh-3qpy/' + marketCode + '/' + day, title: row.market_and_exchange_names + ' — COT ' + day,
        sourceUrl: url.href, publisher: {id: 'cftc', name: 'Commodity Futures Trading Commission'}, language: 'en',
        publishedAt: null, topics: ['Commitments of Traders', 'Disaggregated Futures Only'], structuredFacts: facts};
    });
  },
};

export const createCftcConnector = fetchImpl => publicQueryIndex(spec, fetchImpl);
export const connector = createCftcConnector();

export function createCftcTokenConnector(fetchImpl) {
  const profile=profileFor('cftc-app-token');
  return publicQueryIndex({...spec,id:'cftc-app-token',profile,checkedAt:null,
    accessRequirements:{registration:'required',authentication:'api_key',vendorFee:'free_tier',extraClientInstall:false,
      vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:false,accessSurface:'official_api'},
    request(selector,configuration) {
      const token=configuration[profile.fieldIds[0]];
      requireThat(typeof token==='string' && token.trim() && !/[\r\n]/.test(token),'MISSING_CONFIGURATION','Configure the Socrata app token.');
      return {...spec.request(selector),headers:{'X-App-Token':token}};
    }},fetchImpl);
}
export const tokenConnector=createCftcTokenConnector();
