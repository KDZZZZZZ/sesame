import { conditionalGet } from '../transport.js';
import { profileFor } from '../source-options.js';
import { compareWindow } from './rss.js';
import { parseFeedDocument } from './rss-xml.js';
import { canonical, NewsError, requireThat, validateInput } from './registry.js';

const id = 'blockbeats-pro';
const origin = 'https://api-pro.theblockbeats.info';
const feeds = {newsflash:'flash', article:'news'};
const selectorSchema = {type:'object', additionalProperties:false, required:['kind','feed'],
  properties:{kind:{const:'blockbeats.rss'}, feed:{enum:Object.keys(feeds)}}};
const sourceSchema = {type:'object', additionalProperties:false, required:['connectorId','label','configurationProfileId'],
  properties:{connectorId:{const:id}, label:{type:'string', minLength:1, maxLength:512}, configurationProfileId:{const:'blockbeats'}}};

function checkApiResponse(bytes) {
  const prefix = bytes.toString('utf8',0,8192);
  let status, message='';
  if (/^\s*\{/.test(prefix)) {
    try {
      const error = JSON.parse(prefix);
      status = error.status;
      if (typeof error.message === 'string') message = error.message;
    } catch { /* An unidentified application response cannot prove an empty feed. */ }
  } else if (/^\s*(?:<\?xml\b[^>]*\?>\s*)?<response(?:\s[^>]*)?>/i.test(prefix)) {
    status = Number(/<status>(\d+)<\/status>/i.exec(prefix)?.[1]);
    message = /<message>([^<]{0,512})<\/message>/i.exec(prefix)?.[1] ?? '';
  } else return;
  if (status === 429 || /限流|频率|配额|quota|rate.?limit/i.test(message))
    throw new NewsError('RATE_LIMITED','The BlockBeats API quota was reached.',{retryable:true});
  if (status === 401 || status === 403 || /api[ _-]?key|密钥|权限|未授权|unauthor|forbidden/i.test(message))
    throw new NewsError('PERMISSION_DENIED','The BlockBeats API key lacks access to this feed.');
  throw new NewsError('CONTRACT_CHANGED','BlockBeats returned an application response instead of its documented RSS format.');
}

export function createBlockBeatsConnector({fetchImpl, now=Date.now}={}) {
  return {
    describe() {
      return {id, version:'1', implementationState:'implemented', transports:['poll'], isolateSelectors:true,
        contentKinds:['flash','news'], historyCapability:{supported:false,timeBases:[]}, revisionCapability:{supported:true},
        minPollIntervalMs:300000, maxRequestsPerMinute:1, configurationProfiles:[profileFor(id)], sourceInputSchema:sourceSchema,
        channelInputSchema:selectorSchema, accessRequirements:{registration:'required',authentication:'api_key',vendorFee:'free_tier',
          extraClientInstall:false,vendorSdkRequired:false,runtimeDependency:'sesame',identityHeaderRequired:false,accessSurface:'official_feed'},
        access:{collect:{status:'allowed',basis:'Access the official feed with the user’s entitled API key.'},
          readStored:{status:'allowed',basis:'Private reading of attributed index metadata.'},
          freeze:{status:'allowed',basis:'Local index evidence only.'},
          useInModel:{status:'unknown',basis:'An API key does not establish permission to use publisher content in a model.'}},
        evidence:{checkedAt:Date.parse('2026-11-27T06:36:35.386Z'),kind:'http_probe',endpointReachability:'blocked',
          referenceUrls:['https://www.theblockbeats.info/apiDoc',origin+'/v1/rss/newsflash',origin+'/v1/rss/article']}};
    },
    async poll({channels, checkpoint, configuration={}, budget, signal}) {
      const selector = channels?.[0]?.spec.selector;
      validateInput(selectorSchema,selector,'selector');
      requireThat(channels.every(c => canonical(c.spec.selector) === canonical(selector)),
        'INVALID_INPUT','Each BlockBeats poll accepts one feed.');
      const key = configuration.blockbeats_api_key;
      requireThat(typeof key === 'string' && key.trim() && !/[\r\n\0]/.test(key),'MISSING_CONFIGURATION','Configure the BlockBeats news API key.');
      const feed = selector.feed;
      const channelRefs = channels.map(c => c.ref);
      const previous = checkpoint?.feed === feed ? checkpoint : {};
      const url = new URL('/v1/rss/'+feed,origin);
      url.searchParams.set('page','1');
      url.searchParams.set('size','50');
      const page = await conditionalGet({url:url.href,allowedOrigins:[origin],headers:{'api-key':key.trim(),Accept:'application/rss+xml, application/xml'},
        checkpoint:previous, maxBytes:budget?.maxBytes,timeoutMs:budget?.maxDurationMs,signal,fetchImpl,now});
      const preset = {id:id+'.'+feed,url:url.href,publisherId:'blockbeats',publisher:'BlockBeats',language:'zh-CN',kind:feeds[feed],
        headlinesOnly:true,contentType:feed==='newsflash'?'reporting':'mixed'};
      let entries = [], ttlMs = previous.ttlMs ?? 0;
      if (!page.notModified) {
        checkApiResponse(page.bytes);
        const parsed = parseFeedDocument(page.bytes,preset);
        entries = parsed.entries;
        ttlMs = parsed.ttlMs;
      } else {
        requireThat(previous.etag || previous.lastModified,'CONTRACT_CHANGED','Received a 304 without a prior feed validator.');
      }
      const envelopes = entries.map(({event,mediaType})=>({event,mediaType,channelRefs,
        rights:{retain:{text:false,raw:false},useInModel:false}}));
      const {window,gap} = compareWindow(envelopes,previous.window);
      return {envelopes,windowGap:gap,notModified:page.notModified,checkpointAt:now(),nextIntervalMs:ttlMs,
        nextCheckpoint:{feed,...page.nextCheckpoint,window:window??null,ttlMs},coverageEvidence:{channelRefs,itemCount:entries.length,
          providerTotal:null,upstreamCursor:null,terminalReason:page.notModified?null:'rolling_limit'}};
    },
  };
}

export const connector = createBlockBeatsConnector();
