import { profileFor } from '../source-options.js';
import { requireThat } from './registry.js';
import { publicQueryIndex } from './public-query-index.js';

const origin='https://api.stlouisfed.org';
const date={type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'};
const selector={type:'object',additionalProperties:false,required:['kind','seriesId'],properties:{kind:{const:'fred.observations'},
  seriesId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,80}$'},realtime_start:date,realtime_end:date,observation_start:date,observation_end:date}};
const day=s=>typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s+'T00:00:00Z')) && new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const querySchema={type:'object',additionalProperties:false,properties:{offset:{type:'integer',minimum:0,maximum:10000000},limit:{type:'integer',minimum:1,maximum:500}}};
const spec={id:'fred-observations',kind:'fred.observations',eventKind:'macro_release',origin,profile:profileFor('fred-observations'),
  fields:{},channelInputSchema:selector,querySchema,intervalMs:300000,rpm:10,references:['https://fred.stlouisfed.org/docs/api/fred/series_observations.html','https://fred.stlouisfed.org/docs/api/terms_of_use.html'],
  access:'Configured FRED API key for private access to the selected series. Underlying series rights may differ.',
  accessRequirements:{registration:'required',authentication:'api_key',vendorFee:'free_tier',extraClientInstall:false,vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:false,accessSurface:'official_api'},
  validateSelector(s) {
    for (const key of ['realtime_start','realtime_end','observation_start','observation_end']) if(s[key]!==undefined) requireThat(day(s[key]),'INVALID_INPUT','FRED requires valid calendar dates.');
    for (const prefix of ['realtime','observation']) requireThat(!(s[prefix+'_start'] && s[prefix+'_end']) || s[prefix+'_start']<=s[prefix+'_end'],'INVALID_INPUT','FRED date bounds are reversed.');
    requireThat(Boolean(s.realtime_start)===Boolean(s.realtime_end),'INVALID_INPUT','Pin both endpoints of a vintage period.');
  },
  request(s,cfg,q) {
    requireThat(typeof cfg?.fred_api_key==='string' && cfg.fred_api_key.trim(),'MISSING_CONFIGURATION','Configure FRED_API_KEY.');
    const url=new URL('/fred/series/observations',origin);
    url.search=new URLSearchParams({file_type:'json',series_id:s.seriesId,api_key:cfg.fred_api_key,output_type:'1',sort_order:'desc',limit:String(q.limit??100),offset:String(q.offset??0)});
    for(const key of ['realtime_start','realtime_end','observation_start','observation_end']) if(s[key]) url.searchParams.set(key,s[key]);
    return {url};
  },
  events(p,s,q) {
    requireThat(Array.isArray(p?.observations) && Number.isSafeInteger(p.count) && p.count>=0 && p.offset===(q.offset??0) && p.observations.length<=(q.limit??100),'CONTRACT_CHANGED','Invalid FRED observation page.');
    return p.observations.map(r=>{
      requireThat(day(r.date) && day(r.realtime_start) && day(r.realtime_end) && typeof r.value==='string','CONTRACT_CHANGED','FRED returned an invalid observation or vintage.');
      const vintage=s.realtime_start ? r.realtime_start : 'current';
      return {providerEventId:[s.seriesId,r.date,vintage].join(':'),title:s.seriesId+' · '+r.date+' · '+r.value,
        publisher:{id:'fred',name:'FRED'},sourceUrl:'https://fred.stlouisfed.org/series/'+s.seriesId,language:'en',countries:[],topics:[s.seriesId],
        sourceTime:{raw:r.date,precision:'day',timezone:null,parserVersion:'fred-observation/1'},
        structuredFacts:[{name:'series_id',rawValue:s.seriesId},{name:'observation_date',rawValue:r.date},
          {name:'value',rawValue:r.value,numericValue:/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(r.value)?r.value:null},
          {name:'realtime_start',rawValue:r.realtime_start},{name:'realtime_end',rawValue:r.realtime_end}]};
    });
  },
  pageEvidence(p,q,count){const next=(q.offset??0)+count;return {providerTotal:p.count,terminalReason:next<p.count?'provider_cap':'exhausted',upstreamCursor:next<p.count?next:null};}
};
export const createFredObservationsConnector=fetchImpl=>publicQueryIndex(spec,fetchImpl);
export const connector=createFredObservationsConnector();
