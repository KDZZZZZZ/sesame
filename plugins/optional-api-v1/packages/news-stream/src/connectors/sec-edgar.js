import {profileFor} from '../source-options.js';
import {requireThat} from './registry.js';
import {publicQueryIndex} from './public-query-index.js';
import {conditionalGet} from '../transport.js';

export const secIdentityProfile = profileFor('sec-edgar');
export function secUserAgent(configuration) {
  const identity = configuration?.[secIdentityProfile.fieldIds[0]];
  requireThat(typeof identity === 'string' && identity.length <= 512 && /^[\x20-\x7e]+$/.test(identity)
    && /[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+/.test(identity),
  'MISSING_CONFIGURATION', 'Configure a real application and contact email for the SEC User-Agent.');
  return identity;
}
const origin = 'https://data.sec.gov';
const tickerOrigin='https://www.sec.gov';
const cikField={type:'string',pattern:'^(?!0+$)[0-9]{1,10}$'};
const tickerField={type:'string',pattern:'^[A-Z0-9][A-Z0-9.-]{0,15}$'};
const channelInputSchema={type:'object',additionalProperties:false,properties:{kind:{const:'sec.submissions'},cik:cikField,ticker:tickerField},
  required:['kind'],oneOf:[{required:['cik']},{required:['ticker']}]};

function resolveTicker(fetchImpl) {
  let cache;
  return async (selector,{configuration,signal,budget,reserveAdditional})=>{
    if(selector.cik) return selector;
    if(!cache || Date.now()-cache.at>86400000) {
      const page=await conditionalGet({url:tickerOrigin+'/files/company_tickers.json',allowedOrigins:[tickerOrigin],fetchImpl,signal,
        headers:{Accept:'application/json','User-Agent':secUserAgent(configuration)},timeoutMs:budget?.maxDurationMs,maxBytes:budget?.maxBytes});
      let rows;
      try{rows=JSON.parse(page.bytes);}catch{}
      requireThat(rows && !Array.isArray(rows) && typeof rows==='object','CONTRACT_CHANGED','SEC did not return its company ticker mapping.');
      const index=new Map();
      for(const row of Object.values(rows)) {
        requireThat(typeof row.ticker==='string' && Number.isSafeInteger(row.cik_str) && row.cik_str>0,'CONTRACT_CHANGED','SEC ticker mapping has an invalid entry.');
        const k=row.ticker.toUpperCase(), v=String(row.cik_str);
        if(index.has(k) && index.get(k)!==v) index.set(k,null); else if(!index.has(k)) index.set(k,v);
      }
      cache={at:Date.now(),index};
      await reserveAdditional?.(signal);
    }
    const cik=cache.index.get(selector.ticker);
    requireThat(cik,'CONTENT_UNAVAILABLE','The SEC ticker is absent or ambiguous. Use the official CIK.');
    return {...selector,cik};
  };
}
const spec = {
  id: 'sec-edgar', kind: 'sec.submissions', eventKind: 'filing', origin, profile:secIdentityProfile,
  fields:{},channelInputSchema,querySchema:{type:'object',additionalProperties:false,properties:{offset:{type:'integer',minimum:0,maximum:10000},limit:{type:'integer',minimum:1,maximum:100}}},intervalMs:60000,rpm:6,
  references: ['https://www.sec.gov/search-filings/edgar-application-programming-interfaces',
    'https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data'],
  access: 'SEC submissions are public without a key and SEC asks automated clients to identify their application and contact.',
  request({cik}, configuration) {
    return {url: new URL('/submissions/CIK' + cik.padStart(10, '0') + '.json', origin), headers: {'User-Agent': secUserAgent(configuration)}};
  },
  events(payload, {cik,ticker}, query) {
    const recent = payload?.filings?.recent;
    const columns = ['accessionNumber', 'filingDate', 'acceptanceDateTime', 'form', 'primaryDocument'];
    requireThat(String(payload?.cik).padStart(10, '0') === cik.padStart(10, '0') && typeof payload?.name === 'string'
      && columns.every(key => Array.isArray(recent?.[key]) && recent[key].length === recent.accessionNumber.length),
    'SOURCE_UNAVAILABLE', 'SEC returned a different company or inconsistent filing columns.');
    const offset=query.offset??0;
    return recent.accessionNumber.slice(offset,offset+(query.limit??100)).map((accession, pageIndex) => {
      const index=offset+pageIndex;
      const {form, filingDate, acceptanceDateTime, primaryDocument} = Object.fromEntries(columns.slice(1).map(k => [k, recent[k][index]]));
      requireThat(typeof accession === 'string' && /^\d{10}-\d{2}-\d{6}$/.test(accession) && typeof form === 'string' && form
        && /^\d{4}-\d\d-\d\d$/.test(filingDate), 'SOURCE_UNAVAILABLE', 'SEC returned an invalid filing identity.');
      const document = typeof primaryDocument === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(primaryDocument)
        ? primaryDocument : accession + '-index.html';
      const sourceUrl = 'https://www.sec.gov/Archives/edgar/data/' + Number(cik) + '/' + accession.replaceAll('-', '') + '/' + document;
      const facts = [{name: 'cik', rawValue: cik.padStart(10, '0')}, {name: 'form', rawValue: form},
        {name: 'filing_date', rawValue: filingDate}, {name: 'accession_number', rawValue: accession}];
      for(const key of ['reportDate','primaryDocument','primaryDocDescription','fileNumber','filmNumber','items','act','size','isXBRL','isInlineXBRL']) {
        const value=recent[key]?.[index];
        if(typeof value==='string' && value || Number.isSafeInteger(value)) facts.push({name:key,rawValue:String(value)});
      }
      if(ticker) facts.push({name:'selected_ticker',rawValue:ticker});
      if(Array.isArray(payload.tickers)) for(const value of payload.tickers) if(typeof value==='string' && value) facts.push({name:'issuer_ticker',rawValue:value});
      if(Array.isArray(payload.exchanges)) for(const value of payload.exchanges) if(typeof value==='string' && value) facts.push({name:'issuer_exchange',rawValue:value});
      facts.push({name:'issuer_name',rawValue:payload.name});
      if (typeof acceptanceDateTime === 'string' && acceptanceDateTime) facts.push({name: 'acceptance_datetime', rawValue: acceptanceDateTime});
      return {providerEventId: accession, title: payload.name + ' — ' + form + ' (' + filingDate + ')',
        sourceUrl, publishedAt: null, language: 'en', publisher: {id: 'sec-edgar', name: 'SEC EDGAR'}, structuredFacts: facts};
    });
  },
  pageEvidence(payload,query,count) {
    const recent=payload.filings.recent.accessionNumber.length;
    const older=Array.isArray(payload.filings.files) && payload.filings.files.length>0;
    return {providerTotal:older?null:recent,terminalReason:older || (query.offset??0)+count<recent?'provider_cap':'exhausted'};
  },
};
export const createSecEdgarConnector = fetchImpl => publicQueryIndex({...spec,resolve:resolveTicker(fetchImpl)}, fetchImpl);
export const connector = createSecEdgarConnector();
