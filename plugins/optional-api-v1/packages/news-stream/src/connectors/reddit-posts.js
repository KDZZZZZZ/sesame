import { profileFor } from '../source-options.js';
import { conditionalGet } from '../transport.js';
import { canonical, digest, requireThat, validateInput, withPinnedFetch } from './registry.js';

const profile=profileFor('reddit-posts');
const origin='https://oauth.reddit.com';
const selector={type:'object',properties:{kind:{const:'reddit.new'},subreddit:{type:'string',pattern:'^[A-Za-z0-9_]{2,21}$'}},
  required:['kind','subreddit'],additionalProperties:false};
const rights={retain:{raw:false,text:false,provenance:false},freeze:false,useInModel:false};
const fullId=/^t3_[a-z0-9]{1,20}$/;
const allow=basis=>({status:'allowed',basis}), deny=basis=>({status:'denied',basis});
const declaration={id:'reddit-posts',version:'1',implementationState:'implemented',transports:['poll'],isolateSelectors:true,
  historyCapability:{supported:false,timeBases:[]},revisionCapability:{supported:true},contentKinds:['social_post'],
  configurationProfiles:[profile],minPollIntervalMs:60000,maxRequestsPerMinute:30,erasurePolicy:'provider_removable',
  accessRequirements:{registration:'required',authentication:'oauth',vendorFee:'unknown',extraClientInstall:false,vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:true,accessSurface:'official_api'},
  evidence:{checkedAt:null,kind:'documentation',endpointReachability:'untested',referenceUrls:['https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki','https://www.reddit.com/dev/api/#GET_api_info']},
  access:{collect:allow('An approved Reddit Data API application and OAuth read access are required.'),readStored:allow('Local revocable post index, rechecked against Reddit.'),
    freeze:deny('Reddit posts must remain erasable in the local store.'),useInModel:deny('No Reddit model-use authorization.')},
  sourceInputSchema:{type:'object',additionalProperties:false,properties:{connectorId:{const:'reddit-posts'},label:{type:'string',minLength:1},configurationProfileId:{const:profile.id}},required:['connectorId','label','configurationProfileId']},channelInputSchema:selector};
const removed=(id,reason,channelRefs)=>({event:{providerEventId:id,kind:'social_post',changeKind:'retracted'},rights,
  eraseOnRetraction:true,erasureDomain:'reddit-posts',erasureReason:reason,channelRefs});

export function createRedditConnector({fetchImpl,now=Date.now}={}) {
  return {describe:()=>structuredClone(declaration),async poll({channels,configuration,checkpoint,retainedIds=[],budget,signal}) {
    const selection=channels[0].spec.selector, channelRefs=channels.map(c=>c.ref);
    validateInput(selector,selection,'selector');
    requireThat(channels.every(ch=>canonical(ch.spec.selector)===canonical(selection)),'INVALID_INPUT','Select one subreddit at a time.');
    const token=configuration?.reddit_access_token, agent=configuration?.reddit_user_agent;
    requireThat(typeof token==='string' && token.length>0 && !/\s/.test(token) && typeof agent==='string' && /^[\x20-\x7e]{3,512}$/.test(agent),
      'MISSING_CONFIGURATION','Configure approved OAuth read access and an identifying Reddit User-Agent.');
    const scope=digest(selection), previous=checkpoint?.scope===scope?checkpoint:null;
    const ids=retainedIds.slice(0,50);
    requireThat(ids.every(id=>fullId.test(id)),'CONTRACT_CHANGED','The local Reddit identity index is invalid.');
    const audit=previous?.auditNext===true && ids.length>0;
    const url=new URL(audit?'/api/info':'/r/'+selection.subreddit+'/new',origin);
    if(audit) url.searchParams.set('id',ids.join(',')); else url.searchParams.set('limit','50');
    const page=await conditionalGet({url,allowedOrigins:[origin],fetchImpl,signal,timeoutMs:budget?.maxDurationMs,maxBytes:budget?.maxBytes,
      headers:{Accept:'application/json','User-Agent':agent,Authorization:'Bearer '+token}});
    let listing;
    try { listing=JSON.parse(page.bytes); } catch {}
    requireThat(listing?.kind==='Listing' && Array.isArray(listing.data?.children) && listing.data.children.length<=50,'CONTRACT_CHANGED','Expected one bounded Reddit Listing.');
    const seen=new Set(), envelopes=[];
    for(const entry of listing.data.children){
      const p=entry.data,id=p?.name;
      requireThat(entry.kind==='t3' && fullId.test(id) && !seen.has(id) && (audit?ids.includes(id):p.subreddit?.toLowerCase()===selection.subreddit.toLowerCase()),
        'CONTRACT_CHANGED','A Reddit listing returned an unexpected post identity.');
      seen.add(id);
      if(p.removed_by_category || p.author==='[deleted]' || ['[removed]','[deleted]'].includes(p.title) || ['[removed]','[deleted]'].includes(p.selftext)){
        envelopes.push(removed(id,p.removed_by_category || p.title==='[removed]' || p.selftext==='[removed]'?'provider_removed':'provider_deleted',channelRefs));
        continue;
      }
      requireThat(typeof p.title==='string' && p.title.length>0 && p.title.length<=2048 && Number.isFinite(p.created_utc) && p.created_utc>=0,'CONTRACT_CHANGED','A Reddit entry lacks an expected title or time.');
      envelopes.push({event:{providerEventId:id,title:p.title,kind:'social_post',sourceUrl:'https://www.reddit.com/comments/'+id.slice(3)+'/',
        publishedAt:Math.floor(p.created_utc*1000),publisher:{id:'reddit',name:'Reddit'},topics:['r/'+selection.subreddit]},
        channelRefs,rights,eraseOnRetraction:true,erasureDomain:'reddit-posts'});
    }
    if(audit) for(const id of ids) if(!seen.has(id)) envelopes.push(removed(id,'no_longer_available',channelRefs));
    const listingIds=audit?previous.listingIds:[...seen];
    const outside=!audit && previous?.listingIds?.length && seen.size && !previous.listingIds.some(id=>seen.has(id));
    return {envelopes,windowGap:Boolean(outside),bytesRead:page.bytes.length,checkpointAt:now(),nextCheckpoint:{scope,auditNext:!audit,listingIds:listingIds??[]},
      coverageEvidence:{channelRefs,itemCount:envelopes.length,providerTotal:null,upstreamCursor:null,terminalReason:'rolling_limit'}};
  }};
}
export const connector=withPinnedFetch(createRedditConnector());
