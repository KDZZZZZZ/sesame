import { profileFor } from '../source-options.js';
import { digest, NewsError, publicValue, requireThat } from './registry.js';
import { publicQueryIndex } from './public-query-index.js';

const origin='https://financialmodelingprep.com';
const spec={id:'fmp-stock-news',kind:'fmp.stock_news',eventKind:'news',origin,profile:profileFor('fmp-stock-news'),
  fields:{symbol:{type:'string',pattern:'^[A-Z0-9][A-Z0-9.^-]{0,19}$'}},intervalMs:60000,rpm:3,
  querySchema:{type:'object',additionalProperties:false,properties:{page:{type:'integer',minimum:0,maximum:100},limit:{type:'integer',minimum:1,maximum:100}}},
  references:['https://site.financialmodelingprep.com/developer/docs/stable/search-stock-news','https://site.financialmodelingprep.com/pricing-plans'],
  access:'Private attributed news index for an FMP account entitled to this endpoint.',
  accessRequirements:{registration:'required',authentication:'api_key',vendorFee:'paid',extraClientInstall:false,vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:false,accessSurface:'official_api'},
  request(s,cfg,q){requireThat(typeof cfg?.fmp_api_key==='string'&&cfg.fmp_api_key.trim(),'MISSING_CONFIGURATION','Configure FMP_API_KEY.');
    const url=new URL('/stable/news/stock',origin);
    url.search=new URLSearchParams({symbols:s.symbol,limit:String(q.limit??50),page:String(q.page??0),apikey:cfg.fmp_api_key});
    return {url};},
  events(p,s,q){
    if(p?.['Error Message'] || p?.error) throw new NewsError('PERMISSION_DENIED','The FMP account lacks the selected endpoint entitlement.');
    requireThat(Array.isArray(p) && p.length<=(q.limit??50),'CONTRACT_CHANGED','Expected a bounded FMP news index.');
    return p.map(r=>{
      const url=typeof r?.url==='string'?URL.parse(r.url):null;
      requireThat(r.symbol===s.symbol && typeof r.title==='string' && r.title.trim() && url && ['https:','http:'].includes(url.protocol),'CONTRACT_CHANGED','Invalid FMP article identity.');
      publicValue(url.href);
      const name=typeof r.publisher==='string'?r.publisher:null;
      const raw=typeof r.publishedDate==='string'?r.publishedDate:null;
      const timestamp=raw && /(?:Z|[+-]\d\d:?\d\d)$/.test(raw)?Date.parse(raw):NaN;
      return {providerEventId:digest(url.href),sourceUrl:url.href,title:r.title,publisher:{id:null,name,verification:name?'upstream_credit':null},
        publishedAt:Number.isFinite(timestamp)?timestamp:null,sourceTime:{raw,timezone:null,precision:raw?'second':null,parserVersion:'fmp-stock-news/1'},
        topics:[s.symbol],entities:[{namespace:'ticker',id:s.symbol}],attribution:{feedPublisher:{id:'fmp',name:'Financial Modeling Prep'},
          namedSource:name?{name,url:null}:null,authors:[],rightsNotices:[],contentType:'unknown',originalUrl:null}};
    });
  },pageEvidence(_p,q,count){return {terminalReason:count===(q.limit??50)?'provider_cap':'rolling_limit'};}
};
export const createFmpStockNewsConnector=fetchImpl=>publicQueryIndex(spec,fetchImpl);
export const connector=createFmpStockNewsConnector();
