import { conditionalGet } from '../transport.js';
import { publicMetadata } from './public-metadata.js';
import { requireThat, validateInput } from './registry.js';
import { compareWindow } from './rss.js';
import { parseFeedDocument } from './rss-xml.js';

const id = 'yahoo-finance', kind = 'yahoo.ticker_news';
const origin = 'https://feeds.finance.yahoo.com';
const symbolPattern = '^(?:[A-Z0-9][A-Z0-9.-]{0,19}|\\^[A-Z0-9][A-Z0-9.-]{0,18})(?:=[A-Z]{1,3})?$';
const symbolRe = new RegExp(symbolPattern);
const example = origin + '/rss/2.0/headline?s=AAPL&region=US&lang=en-US';
const terms = 'https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html';
const declaration = {
  id, version:'1', implementationState:'implemented', transports:['poll'], isolateSelectors:true,
  historyCapability:{supported:false,timeBases:[]}, revisionCapability:{supported:true}, contentKinds:['news'],
  minPollIntervalMs:60000, maxRequestsPerMinute:6, configurationProfiles:[],
  access:{
    collect:{status:'allowed',basis:'Read the selected company feed as an individual feed reader.'},
    readStored:{status:'allowed',basis:'Display the supplied preview with Yahoo Finance attribution and its original article link.'},
    freeze:{status:'allowed',basis:'A local personal reader snapshot retains the feed attribution and article link.'},
    useInModel:{status:'denied',basis:'Display permission for the Yahoo RSS feed does not grant use as model input.'},
  },
  ...publicMetadata({surface:'official_feed',references:[example,terms],checkedAt:Date.parse('2026-11-27T06:01:45Z'),reachability:'reachable'}),
  sourceInputSchema:{type:'object',properties:{connectorId:{const:id},label:{type:'string',minLength:1,maxLength:512},
    configurationProfileId:{type:'null'}},additionalProperties:false,required:['connectorId','label','configurationProfileId']},
  channelInputSchema:{type:'object',properties:{kind:{const:kind},symbol:{type:'string',pattern:symbolPattern}},
    additionalProperties:false,required:['kind','symbol']},
};

export function createYahooConnector({fetchImpl,now=Date.now}={}) {
  return {describe:()=>structuredClone(declaration),async poll({channels,checkpoint,budget,signal}) {
    requireThat(Array.isArray(channels) && channels.length,'INVALID_INPUT','Select a Yahoo ticker channel.');
    for (const channel of channels) validateInput(declaration.channelInputSchema,channel.spec?.selector,'selector');
    const symbol=channels[0].spec.selector.symbol;
    requireThat(symbol===symbol.trim() && symbolRe.test(symbol) && channels.every(c => c.spec.selector.symbol===symbol),
      'INVALID_INPUT','Select one Yahoo Finance stock symbol per poll.');
    const channelRefs=channels.map(c=>c.ref), url=new URL('/rss/2.0/headline',origin);
    url.search = new URLSearchParams({s:symbol,region:'US',lang:'en-US'}).toString();
    const prior=checkpoint?.symbol===symbol ? checkpoint : {};
    const response=await conditionalGet({url:url.href,allowedOrigins:[origin],checkpoint:prior,headers:{Accept:'application/rss+xml, application/xml'},
      maxBytes:budget?.maxBytes,timeoutMs:budget?.maxDurationMs,signal,fetchImpl,now});
    requireThat(!response.notModified || prior.etag || prior.lastModified,'SOURCE_UNAVAILABLE','Yahoo returned 304 without a retained ticker feed.',{retryable:true});
    const preset={id:'yahoo.'+symbol,publisherId:'yahoo-finance',publisher:'Yahoo Finance',language:'en-US',kind:'news',
      aggregator:true,summaryOnly:true,contentType:'mixed',url:url.href};
    const parsed=response.notModified ? {entries:[],ttlMs:prior.ttlMs ?? 0} : parseFeedDocument(response.bytes,preset);
    const envelopes=parsed.entries.map(({event,mediaType})=>{
      // A ticker feed expresses relevance assigned by the distributor, not an Article author or a confirmed holding.
      event.entities=[{namespace:'yahoo.symbol',id:symbol,rawLabel:symbol}];
      requireThat(event.sourceUrl && event.title,'CONTRACT_CHANGED','Yahoo preview requires a headline and an article link.');
      // Keep the supplied description for personal display. Never request the linked article.
      if(event.content.status==='full_text') event.content.status='excerpt';
      return {event,mediaType,channelRefs,rights:{retain:{raw:false},useInModel:false}};
    });
    const {window,gap}=compareWindow(envelopes,prior.window);
    return {envelopes,notModified:response.notModified,windowGap:gap,checkpointAt:now(),
      nextCheckpoint:{symbol,...response.nextCheckpoint,window:window ?? null,ttlMs:parsed.ttlMs},nextIntervalMs:parsed.ttlMs,
      coverageEvidence:{channelRefs,itemCount:envelopes.length,providerTotal:null,upstreamCursor:null,terminalReason:response.notModified?null:'rolling_limit'}};
  }};
}
export const connector=createYahooConnector();
