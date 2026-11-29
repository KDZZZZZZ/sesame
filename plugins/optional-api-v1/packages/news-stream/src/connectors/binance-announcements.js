import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { profileFor } from '../source-options.js';
import { boundedCall } from '../transport.js';
import { canonical, NewsError, requireThat, validateInput } from './registry.js';

const id = 'binance-announcements';
const bridge = fileURLToPath(new URL('./binance-news-stream.py',import.meta.url));
const selectorSchema = {type:'object',additionalProperties:false,required:['kind'],properties:{kind:{const:'binance.cms.en'}}};
const sourceSchema = {type:'object',additionalProperties:false,required:['connectorId','label','configurationProfileId'],
  properties:{connectorId:{const:id},label:{type:'string',minLength:1,maxLength:512},configurationProfileId:{const:'binance_news'}}};
const runtimeMessage = 'Binance announcements require a Python interpreter with websocket-client. Select it with SESAME_NEWS_BINANCE_PYTHON; run the bridge with --check to verify it locally.';
const errors = {
  RUNTIME_UNAVAILABLE:['MISSING_CONFIGURATION',runtimeMessage],
  MISSING_CONFIGURATION:['MISSING_CONFIGURATION','Configure the independent announcement API key and signing secret.'],
  PERMISSION_DENIED:['PERMISSION_DENIED','Binance rejected the announcement subscription or its signed authorization.'],
  RATE_LIMITED:['RATE_LIMITED','The Binance announcement connection reached its rate limit.'],
  CONTRACT_CHANGED:['CONTRACT_CHANGED','The announcement protocol returned an unexpected message.'],
  SOURCE_UNAVAILABLE:['SOURCE_UNAVAILABLE','The announcement connection ended. No upstream replay cursor is available.'],
};

function failure(code) {
  const [type,message] = Object.hasOwn(errors,code) ? errors[code] : errors.SOURCE_UNAVAILABLE;
  return new NewsError(type,message,{retryable:['RATE_LIMITED','SOURCE_UNAVAILABLE'].includes(type)});
}

function childEnvironment(environment) {
  const allowed = new Set(['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','LANG','LC_ALL','SSL_CERT_FILE','SSL_CERT_DIR']);
  return Object.fromEntries(Object.entries(environment).filter(([name]) => allowed.has(name.toUpperCase())));
}

async function* readRecords(stdout) {
  let pending = '';
  stdout.setEncoding('utf8');
  for await (const chunk of stdout) {
    pending += chunk;
    let end;
    while ((end=pending.indexOf('\n')) >= 0) {
      requireThat(end <= 128*1024,'RESOURCE_BUDGET','The announcement bridge exceeded its record budget.');
      let record;
      try { record=JSON.parse(pending.slice(0,end)); } catch { throw failure('CONTRACT_CHANGED'); }
      pending = pending.slice(end+1);
      yield record;
    }
    requireThat(pending.length <= 128*1024,'RESOURCE_BUDGET','The announcement bridge exceeded its record budget.');
  }
  if (pending.length) throw failure('CONTRACT_CHANGED');
}

function envelope(row,channelRefs) {
  requireThat(Number.isSafeInteger(row.publishDate) && row.publishDate > 0 && Number.isSafeInteger(row.catalogId) && row.catalogId >= 0 &&
    typeof row.title==='string' && row.title.trim() && [...row.title].length<=8192 &&
    typeof row.catalogName==='string' && row.catalogName.length>0 && [...row.catalogName].length<=512,
    'CONTRACT_CHANGED','The announcement lacks its expected headline or catalog metadata.');
  const publisher={id:'binance',name:'Binance'};
  const event = {kind:'exchange_announcement',title:row.title,sourceUrl:null,language:'en',publisher,publishedAt:row.publishDate,
    // catalogId identifies a section; the announcement protocol does not provide an item ID or article URL.
    identityKey:canonical([row.catalogId,row.publishDate,row.title]),topics:[row.catalogName],
    sourceTime:{raw:String(row.publishDate),timezone:'UTC',precision:'millisecond',parserVersion:'binance-cms/1'},
    structuredFacts:[{name:'catalog_id',rawValue:String(row.catalogId),numericValue:String(row.catalogId)}],
    attribution:{feedPublisher:publisher,namedSource:null,authors:[],rightsNotices:[],originalUrl:null,contentType:'reporting'},
    content:{status:'headline_only',transformationVersion:'binance-cms/1'}};
  return {event,channelRefs,rights:{retain:{raw:false,text:false},useInModel:false}};
}

export function createBinanceAnnouncementsConnector({spawnImpl=spawn,environment=process.env}={}) {
  return {
    describe() {
      return {id,version:'1',implementationState:'implemented',transports:['push'],
        historyCapability:{supported:false,timeBases:[]},revisionCapability:{supported:false},contentKinds:['exchange_announcement'],
        heartbeatTimeoutMs:65000,connectionLifetimeMs:24*60*60*1000,maxRequestsPerMinute:1,configurationProfiles:[profileFor(id)],
        channelInputSchema:selectorSchema,sourceInputSchema:sourceSchema,
        accessRequirements:{registration:'required',authentication:'signed_key',vendorFee:'unknown',extraClientInstall:true,
          vendorSdkRequired:false,runtimeDependency:'local_python',identityHeaderRequired:true,accessSurface:'official_api'},
        access:{collect:{status:'allowed',basis:'A dedicated entitled key subscribes solely to the official English public announcement topic.'},
          readStored:{status:'allowed',basis:'Local reading of attributed announcement index metadata.'},
          freeze:{status:'allowed',basis:'Private local evidence of retained index fields.'},
          useInModel:{status:'unknown',basis:'No verified permission for model input.'}},
        evidence:{kind:'documentation',checkedAt:null,endpointReachability:'untested',referenceUrls:[
          'https://developers.binance.com/en/docs/products/announcements/general-info',
          'https://github.com/binance/binance-connector-go/tree/main/clients/cms']}};
    },
    async openStream({channels,configuration={},signal,streamSignal}) {
      requireThat(channels?.length,'INVALID_INPUT','Select the English announcement topic.');
      for (const channel of channels) validateInput(selectorSchema,channel.spec.selector,'selector');
      const {binance_news_key:key,binance_news_secret:secret}=configuration;
      if (![key,secret].every(v=>typeof v==='string' && v.length>0 && v.length<=8192 && !/[^\x21-\x7e]/.test(v))) throw failure('MISSING_CONFIGURATION');
      const configured = environment.SESAME_NEWS_BINANCE_PYTHON;
      if (configured && !isAbsolute(configured)) throw failure('RUNTIME_UNAVAILABLE');
      signal?.throwIfAborted();
      streamSignal?.throwIfAborted();
      const child=spawnImpl(configured || (process.platform==='win32'?'python.exe':'python3'),['-I',bridge],
        {stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,env:childEnvironment(environment)});
      let launchFailed=false, closed=false;
      child.once('error',()=>{launchFailed=true;child.stdout.destroy();});
      child.stdin.on('error',()=>{});
      const close = () => {
        if (closed) return;
        closed=true;
        streamSignal?.removeEventListener('abort',close);
        child.stdout.destroy();
        if (child.exitCode===null && child.signalCode==null) child.kill();
      };
      streamSignal?.addEventListener('abort',close,{once:true});
      const reader = readRecords(child.stdout);
      const next = async () => {
        const entry=await reader.next();
        if (entry.done) throw failure(launchFailed?'RUNTIME_UNAVAILABLE':'SOURCE_UNAVAILABLE');
        if (entry.value?.type==='error') throw failure(entry.value.code);
        return entry.value;
      };
      try {
        child.stdin.end(JSON.stringify({key,secret})+'\n');
        const ready=await boundedCall(next,signal,15000);
        if (ready?.type!=='ready') throw failure('CONTRACT_CHANGED');
      } catch (error) { close(); throw error; }
      const channelRefs=channels.map(channel=>channel.ref);
      async function* events() {
        try {
          while (!closed) {
            const record=await next();
            if (record.type==='heartbeat') yield {type:'heartbeat'};
            else if (record.type==='announcement') yield {envelopes:[envelope(record,channelRefs)],nextCheckpoint:null};
            else throw failure('CONTRACT_CHANGED');
          }
        } finally { close(); }
      }
      return {events:events(),close};
    },
  };
}

export const connector=createBinanceAnnouncementsConnector();
