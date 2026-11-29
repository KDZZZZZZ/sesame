import { conditionalGet } from '../transport.js';
import { profileFor, sourceOptions } from '../source-options.js';
import { compareWindow } from './rss.js';
import { canonical, digest, NewsError, requireThat, validateInput, withPinnedFetch } from './registry.js';

const feeds = new Map();
const str=(value) => typeof value==='string' && value.trim() ? value.trim() : null;
const at=(value) => {
  const result=typeof value==='number' ? value : Date.parse(value);
  return Number.isSafeInteger(result) && result>=0 ? result : null;
};
const article=(value) => {
  const url=URL.parse(value);
  return url && ['http:','https:'].includes(url.protocol) && !url.username && !url.password &&
    ![...url.searchParams.keys()].some(k=>/token|api.?key|signature|password/i.test(k)) ? url.href : null;
};
const objects=(items) => {
  requireThat(Array.isArray(items) && items.every(r=>r && typeof r==='object'),'CONTRACT_CHANGED','The news index did not return its expected list.');
  return items;
};
const select=(kind,fields={})=>({type:'object',additionalProperties:false,properties:{kind:{const:kind},...fields},required:['kind',...Object.keys(fields)]});
function credential(id,cfg) {
  const v=cfg?.[id];
  requireThat(typeof v==='string' && v.trim() && !/[\r\n\0]/.test(v),'MISSING_CONFIGURATION','Configure the required news source field.');
  return v.trim();
}
function providerError(payload) {
  if (payload?.error || payload?.error_code || payload?.['Error Message'] || payload?.Information || payload?.Note || payload?.detail) {
    const code=Number(payload.error_code ?? payload.error);
    const info=String(payload.Information ?? payload.Note ?? payload.error_message ?? payload['Error Message'] ?? payload.detail ?? payload.error ?? '');
    if (code===429 || /rate.limit|frequency|quota|too many requests|per (?:minute|day)/i.test(info)) throw new NewsError('RATE_LIMITED','The provider request quota was reached.',{retryable:true});
    if ([401,403].includes(code) || /key|token|authori|forbidden|subscri|premium|plan|entitlement/i.test(info)) throw new NewsError('PERMISSION_DENIED','The configured credential lacks the requested endpoint entitlement.');
    throw new NewsError('CONTRACT_CHANGED','The provider returned an application error instead of a news page.');
  }
}
function item(id,title,sourceUrl,publishedAt,options={}) {
  const providerEventId=typeof id==='string' ? str(id) : Number.isSafeInteger(id) ? String(id) : null;
  requireThat((providerEventId || options.identityKey) && str(title),'CONTRACT_CHANGED','The index item lacks its identity or headline.');
  const text=str(options.text);
  return {providerEventId,title,sourceUrl:article(sourceUrl),publishedAt:at(publishedAt),text,
    content:{status:text?'excerpt':'headline_only'},...options};
}

feeds.set('finnhub-news', {
  label:'Finnhub',language:'en',kind:'news',origin:'https://finnhub.io',minPoll:60000,
  schema:select('finnhub.market_news',{category:{enum:['general','forex','crypto','merger']}}),
  request:({category},cfg)=>({path:'/api/v1/news',query:{category},headers:{'X-Finnhub-Token':credential('finnhub_api_key',cfg)}}),
  parse:rows=>objects(rows).map(r=>{
    const link=article(r.url);
    const originalUrl=link && !/(?:^|\.)finnhub\.io$/i.test(new URL(link).hostname) ? link : null;
    return item(r.id,r.headline,link,typeof r.datetime==='number'?r.datetime*1000:null,
      {text:str(r.summary),namedSource:str(r.source),topics:[str(r.category)].filter(Boolean),originalUrl});
  }),
});

feeds.set('fred-releases', {
  label:'FRED',language:'en',kind:'macro_release',origin:'https://api.stlouisfed.org',minPoll:300000,
  schema:select('fred.release_dates'),
  request:(_s,cfg)=>({path:'/fred/releases/dates',query:{api_key:credential('fred_api_key',cfg),file_type:'json',order_by:'release_date',sort_order:'desc',limit:'100',include_release_dates_with_no_data:'false'}}),
  parse:body=>objects(body?.release_dates).map(r=>{
    requireThat(/^\d{4}-\d\d-\d\d$/.test(r.date) && /^\d+$/.test(String(r.release_id)),'CONTRACT_CHANGED','Invalid FRED release date.');
    return item(r.release_id+':'+r.date,r.release_name,'https://fred.stlouisfed.org/release?rid='+r.release_id,null,{
      sourceTime:{raw:r.date,timezone:null,precision:'day',parserVersion:'fred-release-date/1'},
      structuredFacts:[{name:'release_date',rawValue:r.date},{name:'release_id',rawValue:String(r.release_id)}],content:{status:'structured'}});
  }),
});

feeds.set('cryptopanic', {
  label:'CryptoPanic',language:null,kind:'news',origin:'https://cryptopanic.com',minPoll:21600000,
  schema:select('cryptopanic.posts'),
  request:(_s,cfg)=>({path:'/api/developer/v2/posts/',query:{auth_token:credential('cryptopanic_token',cfg),public:'true',kind:'news'}}),
  parse:body=>objects(body?.results).map(r=>{
    const originalUrl=article(r.original_url), link=originalUrl ?? article(r.url);
    const slug=str(r.slug), publishedAt=at(r.published_at);
    // Plan-specific records may omit IDs and URLs. A title slug alone is not a source identifier.
    const identityKey=link ?? (slug && publishedAt!==null ? 'cryptopanic:'+digest([slug,publishedAt]) : null);
    return item(r.id,r.title,link,publishedAt,{
      identityKey,namedSource:str(r.source?.title) ?? str(r.source?.domain),originalUrl,text:str(r.description)});
  }),
});

export function createCredentialFeed(id,{fetchImpl,now=Date.now}={}) {
  const feed=feeds.get(id);
  requireThat(feed,'UNSUPPORTED_CONNECTOR','No news adapter for this source.');
  const row=sourceOptions[id], profile=profileFor(id);
  const declaration={id,version:'1',implementationState:'implemented',transports:['poll'],isolateSelectors:true,
    historyCapability:{supported:false,timeBases:[]},revisionCapability:{supported:true},configurationProfiles:[profile],
    contentKinds:[feed.kind],minPollIntervalMs:feed.minPoll,maxRequestsPerMinute:1,
    accessRequirements:{registration:'required',authentication:id==='cryptopanic'?'bearer':'api_key',
      vendorFee:row.fee==='free_tier'?'free_tier':'unknown',extraClientInstall:false,vendorSdkRequired:false,runtimeDependency:'sesame',
      identityHeaderRequired:false,accessSurface:'official_api'},
    evidence:{checkedAt:null,kind:'documentation',endpointReachability:'untested',referenceUrls:[row.docs]},
    access:{collect:{status:'allowed',basis:'Use only a configured personal or approved API entitlement for this endpoint.'},
      readStored:{status:'allowed',basis:'Read the permitted local index, with its publisher and source link.'},
      freeze:{status:'allowed',basis:'Local index evidence only.'},
      useInModel:{status:'unknown',basis:'No model-use permission has been verified for this API profile.'}},
    sourceInputSchema:{type:'object',properties:{connectorId:{const:id},label:{type:'string',minLength:1,maxLength:512},configurationProfileId:{const:profile.id}},
      required:['connectorId','label','configurationProfileId'],additionalProperties:false},channelInputSchema:feed.schema};
  return {describe:()=>structuredClone(declaration),async poll({channels,configuration,checkpoint,signal,budget}) {
    const selector=channels[0]?.spec.selector, channelRefs=channels.map(c=>c.ref);
    validateInput(feed.schema,selector,'selector');
    requireThat(channels.every(c=>canonical(c.spec.selector)===canonical(selector)),
      'INVALID_INPUT','Expected one isolated news selector.');
    const scope=digest(selector), previous=checkpoint?.scope===scope ? checkpoint : {};
    const req=feed.request(selector,configuration), url=new URL(req.path,feed.origin);
    url.search=new URLSearchParams(req.query).toString();
    let httpStatus;
    const page=await conditionalGet({url:url.href,allowedOrigins:[feed.origin],now,signal,checkpoint:previous,
      fetchImpl:async (address,options)=>{
        const response=await (fetchImpl ?? fetch)(address,options);
        httpStatus=response.status;
        // FRED returns HTTP 400 with its JSON error envelope for invalid or unregistered keys.
        return id==='fred-releases' && httpStatus===400 ? new Response(response.body,{status:200,headers:response.headers}) : response;
      },
      timeoutMs:budget?.maxDurationMs,maxBytes:budget?.maxBytes,headers:{Accept:'application/json',...req.headers}});
    requireThat(!page.notModified || previous.etag || previous.lastModified,'SOURCE_UNAVAILABLE','The provider returned 304 without a retained index.',{retryable:true});
    let envelopes=[];
    if (!page.notModified) {
      let payload;
      try { payload=JSON.parse(page.bytes); } catch { throw new NewsError('CONTRACT_CHANGED','The news API did not return JSON.'); }
      providerError(payload);
      requireThat(httpStatus===200,'SOURCE_UNAVAILABLE','The provider rejected the index request.');
      envelopes=feed.parse(payload).map(row=>{
        const {namedSource,originalUrl,authors,contentType,...event}=row;
        const publisher={id,name:feed.label};
        const originalPublisher=namedSource ? {id:null,name:namedSource,verification:'upstream_credit'} : id==='fred-releases' ? publisher : {id:null,name:null};
        return {event:{...event,kind:feed.kind,language:feed.language,publisher:originalPublisher,
          attribution:{feedPublisher:publisher,namedSource:namedSource?{name:namedSource,url:null}:null,originalUrl:originalUrl??null,
            authors:authors??[],rightsNotices:[],contentType:contentType??'unknown'}},
          channelRefs,mediaType:'application/json',rights:{retain:{raw:false},useInModel:false}};
      });
    }
    const {window,gap}=compareWindow(envelopes,previous.window);
    return {envelopes,notModified:page.notModified,windowGap:gap,checkpointAt:now(),nextCheckpoint:{scope,...page.nextCheckpoint,window:window??null},
      coverageEvidence:{channelRefs,itemCount:envelopes.length,providerTotal:null,upstreamCursor:null,terminalReason:page.notModified?null:'rolling_limit'}};
  }};
}
export const credentialFeeds=Array.from(feeds.keys(),id=>withPinnedFetch(createCredentialFeed(id)));
