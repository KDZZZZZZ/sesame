import { profileFor } from '../source-options.js';
import { publicQueryIndex } from './public-query-index.js';
import { NewsError, requireThat } from './registry.js';

const origin = 'https://api.bls.gov';
const publisher = {id:'bls', name:'U.S. Bureau of Labor Statistics'};
const docs = 'https://www.bls.gov/developers/api_signature';
const policy = 'https://www.bls.gov/opub/copyright-information.htm';
const fields = {seriesId:{type:'string',pattern:'^[A-Z][A-Z0-9_#-]{2,29}$'}};

function observations(body, {seriesId}) {
  if (body?.status !== 'REQUEST_SUCCEEDED') {
    const message = Array.isArray(body?.message) ? body.message.join(' ') : '';
    if (/limit|quota|threshold/i.test(message)) throw new NewsError('RATE_LIMITED','BLS daily request limit reached.',{retryable:true});
    if (/registration|key/i.test(message)) throw new NewsError('PERMISSION_DENIED','BLS rejected the registration key.');
    throw new NewsError('CONTRACT_CHANGED','BLS did not return the requested series.');
  }
  const series = Array.isArray(body.Results) ? body.Results.flatMap(group=>group.series ?? []) : body.Results?.series;
  const result = Array.isArray(series) && series.find(row=>row.seriesID===seriesId);
  requireThat(result && Array.isArray(result.data),'CONTRACT_CHANGED','BLS omitted the requested series.');
  return result.data.map(row=>{
    requireThat(/^\d{4}$/.test(row.year) && /^[A-Z]\d{2}$/.test(row.period) && typeof row.value==='string' && row.value.length,
      'CONTRACT_CHANGED','Invalid BLS observation.');
    const period = row.year+'-'+row.period;
    const fact = {name:'value',rawValue:row.value,period};
    if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(row.value)) fact.numericValue=row.value;
    const footnotes = Array.isArray(row.footnotes) ? row.footnotes.filter(f=>typeof f?.text==='string' && f.text.trim())
      .map(f=>({name:'footnote',rawValue:f.text,period})) : [];
    return {providerEventId:seriesId+'/'+period, publisher,language:'en', publishedAt:null,
      title:(result.catalog?.series_title || seriesId)+' · '+period,
      sourceUrl:'https://data.bls.gov/timeseries/'+encodeURIComponent(seriesId),
      content:{status:'structured'},topics:['BLS',seriesId],structuredFacts:[fact,...footnotes]};
  });
}
const base = {kind:'bls.series',eventKind:'macro_release',origin,fields,intervalMs:3600000,rpm:1,
  access:'Read published series observations from the BLS public data API.',
  statisticsPolicy:'BLS places its published statistical data in the public domain. Use the series name, link and reported values with BLS attribution.',
  events:observations};

export const createBlsConnector = (id='bls-series',fetchImpl) => {
  requireThat(id==='bls-series' || id==='bls-api-v2','INVALID_INPUT','Unknown BLS API.');
  if (id==='bls-series') return publicQueryIndex({...base,id,references:[docs+'.htm',policy],
    request:({seriesId})=>({url:new URL('/publicAPI/v1/timeseries/data/'+encodeURIComponent(seriesId),origin)})},fetchImpl);
  const profile = profileFor(id);
  return publicQueryIndex({...base,id,profile,references:[docs+'_v2.htm',policy],
    accessRequirements:{registration:'required',authentication:'api_key',vendorFee:'free_tier',extraClientInstall:false,
      vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:false,accessSurface:'official_api'},
    request:({seriesId},configuration)=>{
      const key=configuration[profile.fieldIds[0]];
      requireThat(typeof key==='string' && key.trim(),'MISSING_CONFIGURATION','Configure the BLS registration key.');
      return {url:new URL('/publicAPI/v2/timeseries/data/',origin),jsonBody:{seriesid:[seriesId],registrationkey:key,catalog:true}};
    }},fetchImpl);
};
export const blsSeries=createBlsConnector();
export const blsRegistered=createBlsConnector('bls-api-v2');
