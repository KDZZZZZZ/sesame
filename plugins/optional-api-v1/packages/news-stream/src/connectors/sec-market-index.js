import { conditionalGet } from '../transport.js';
import { publicMetadata } from './public-metadata.js';
import { canonical, requireThat, validateInput } from './registry.js';
import { secIdentityProfile, secUserAgent } from './sec-edgar.js';

const id = 'sec-market-index', kind = 'sec.filing_index', origin = 'https://www.sec.gov';
const instructions = origin + '/search-filings/edgar-search-assistance/accessing-edgar-data';
const indexRoot = origin + '/Archives/edgar/daily-index/';
const publisher = {id:'sec-edgar',name:'SEC EDGAR'};
const datePattern = '^\\d{4}-\\d{2}-\\d{2}$';
const channelInputSchema = {type:'object',additionalProperties:false,required:['kind','date'],
  properties:{kind:{const:kind},date:{type:'string',pattern:datePattern}}};
const declaration = {
  id, version:'1', implementationState:'implemented', transports:['poll'], isolateSelectors:true,
  historyCapability:{supported:false,timeBases:[]}, revisionCapability:{supported:true}, contentKinds:['filing'],
  minPollIntervalMs:3600000, maxRequestsPerMinute:3, configurationProfiles:[secIdentityProfile], channelInputSchema,
  sourceInputSchema:{type:'object',additionalProperties:false,required:['connectorId','label','configurationProfileId'],
    properties:{connectorId:{const:id},label:{type:'string',minLength:1},configurationProfileId:{const:secIdentityProfile.id}}},
  ...publicMetadata({surface:'official_feed',references:[instructions,indexRoot],identityHeaderRequired:true}),
  access:{collect:{status:'allowed',basis:'The SEC provides public daily filing indexes for free and requires automated clients to identify themselves.'},
    readStored:{status:'allowed',basis:'Private reading of the public filing index metadata.'},
    freeze:{status:'allowed',basis:'Private snapshot of the selected filing index fields.'},
    useInModel:{status:'unknown',basis:'No model-use permission is inferred for registrants’ submissions.'}},
};

function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const ms=Date.parse(value+'T00:00:00Z');
  return Number.isSafeInteger(ms) && new Date(ms).toISOString().slice(0,10) === value;
}

function fileFor(day) {
  requireThat(validDay(day) && day >= '1994-07-01','INVALID_INPUT','Select an EDGAR index date from 1994 Q3 onward.');
  const year=day.slice(0,4), quarter=Math.ceil(Number(day.slice(5,7))/3);
  const digits=day.replaceAll('-','');
  return indexRoot+year+'/QTR'+quarter+'/master.'+(Number(year)<2000 ? digits.slice(2) : digits)+'.idx';
}

function format(condition) {
  requireThat(condition,'CONTRACT_CHANGED','SEC returned an unrecognized daily master index.');
}

function parseIndex(bytes, indexDate, channelRefs) {
  // The archive includes historical single-byte company names and contemporary UTF-8.
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { text=new TextDecoder('windows-1252').decode(bytes); }
  const lines=text.split(/\r?\n/);
  const header=lines.findIndex((line,i)=>i<40 && /^CIK\s*\|\s*Company Name\s*\|\s*Form Type\s*\|\s*Date Filed\s*\|\s*File\s*Name\s*$/i.test(line.trim()));
  format(header >= 0);
  const envelopes=[];
  for (let n=header+1;n<lines.length;n++) {
    const line=lines[n].trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    requireThat(envelopes.length<25000,'RESOURCE_BUDGET','The selected EDGAR index exceeds the filing-count limit.');
    const columns=line.split('|');
    format(columns.length >= 5);
    const [form,rawDate,file]=columns.slice(-3).map(s=>s.trim());
    const cik=columns[0].trim(), filer=columns.slice(1,-3).join('|').trim();
    const path=/^edgar\/data\/[1-9]\d{0,9}\/(\d{10}-\d{2}-\d{6})\.txt$/i.exec(file);
    const filingDate=/^\d{8}$/.test(rawDate) ? rawDate.slice(0,4)+'-'+rawDate.slice(4,6)+'-'+rawDate.slice(6,8) : rawDate;
    format(/^(?!0+$)\d{1,10}$/.test(cik) && filer.length>0 && Boolean(form) && validDay(filingDate) && path);
    const accession=path[1], paddedCik=cik.padStart(10,'0'), sourceUrl=origin+'/Archives/'+file;
    envelopes.push({channelRefs,rights:{retain:{raw:false,text:false},useInModel:false},event:{
      providerEventId:paddedCik+':'+accession,kind:'filing',language:'en',title:filer+' — '+form+' ('+filingDate+')',
      publisher:{...publisher,verification:'source_reported'},sourceUrl,publishedAt:null,
      sourceTime:{raw:rawDate,timezone:'America/New_York',precision:'day',parserVersion:'1'},
      entities:[{namespace:'sec-cik',id:paddedCik,rawLabel:filer}],topics:[form],
      structuredFacts:[{name:'cik',rawValue:paddedCik},{name:'form',rawValue:form},{name:'filing_date',rawValue:filingDate},
        {name:'index_date',rawValue:indexDate},{name:'accession_number',rawValue:accession}],
      attribution:{feedPublisher:publisher,namedSource:{name:filer,url:null},authors:[],rightsNotices:[],
        contentType:'unknown',originalUrl:sourceUrl},
      content:{status:'structured',mediaType:'text/plain',transformationVersion:'sec-daily-index/1',
        availabilityReason:'filing_index_metadata_only'},
    }});
  }
  return envelopes;
}

export function createSecMarketIndexConnector({fetchImpl,now=Date.now}={}) {
  return {describe:()=>structuredClone(declaration),async poll({channels,configuration,checkpoint,budget,signal}) {
    const selector=channels?.[0]?.spec?.selector;
    validateInput(channelInputSchema,selector,'selector');
    requireThat(channels.every(ch=>canonical(ch.spec.selector)===canonical(selector)),'INVALID_INPUT','Select a single SEC filing day per poll.');
    const url=fileFor(selector.date), identity=secUserAgent(configuration), channelRefs=channels.map(ch=>ch.ref);
    const prior=checkpoint?.date===selector.date ? checkpoint : null;
    const page=await conditionalGet({url,allowedOrigins:[origin],headers:{'User-Agent':identity,Accept:'text/plain, application/octet-stream'},
      checkpoint:prior?.http,maxBytes:Math.min(budget?.maxBytes??4*1024*1024,4*1024*1024),
      timeoutMs:budget?.maxDurationMs,signal,fetchImpl,now});
    const nextCheckpoint={date:selector.date,http:page.nextCheckpoint};
    if (page.notModified) requireThat(prior?.http?.etag || prior?.http?.lastModified,'SOURCE_UNAVAILABLE',
      'SEC returned an unchanged file without a previously recorded representation.',{retryable:true});
    // A fixed-date selector only revalidates its own daily file. EDGAR publishes it after the close.
    const envelopes=page.notModified ? [] : parseIndex(page.bytes,selector.date,channelRefs);
    return {envelopes,notModified:page.notModified,bytesRead:page.bytes.length,windowGap:false,nextCheckpoint,
      coverageEvidence:{channelRefs,itemCount:envelopes.length,providerTotal:null,upstreamCursor:null,terminalReason:page.notModified?null:'exhausted'}};
  }};
}

export const connector=createSecMarketIndexConnector();
