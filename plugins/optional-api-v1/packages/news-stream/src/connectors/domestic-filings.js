import { conditionalGet } from '../transport.js';
import { cnTime, upstreamId, visibleText } from './china-wire.js';
import { publicMetadata } from './public-metadata.js';
import { canonical, requireThat, validateInput } from './registry.js';
import { compareWindow } from './rss.js';

const cninfoOrigin = 'https://www.cninfo.com.cn';
const cninfoQuery = cninfoOrigin + '/new/hisAnnouncement/query';
const sseOrigin = 'https://www.sse.com.cn';
const sseListed = sseOrigin + '/disclosure/listedinfo/announcement/json/stock_bulletin_publish_order.json';
const sseGeneral = sseOrigin + '/disclosure/announcement/general/';
const shanghaiLaw = sseOrigin + '/home/legal/';

function feedContract(condition) {
  requireThat(condition, 'CONTRACT_CHANGED', 'The official disclosure index no longer matches its expected format.');
}

function json(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)); }
  catch { feedContract(false); }
}

// A filing can be signed by an adviser or shareholder. Its listed security is a subject,
// and only an explicitly named originator is credited as the source.
function issuerEvent({id, title, link, time, publisher, originator, code, issuer, market, topics, kind}) {
  feedContract(typeof title === 'string' && title.trim().length > 0);
  return {
    providerEventId: upstreamId(id), kind, language: 'zh-CN', title: visibleText(title), ...time,
    sourceUrl: link, publisher: {...publisher, verification:'source_reported'},
    entities: code ? [{namespace:market, id:code, rawLabel:issuer || null}] : [],
    topics: topics.filter(topic => typeof topic === 'string' && topic.trim()),
    attribution:{feedPublisher:publisher, namedSource:originator ? {name:originator, url:null} : null,
      authors:[], rightsNotices:[], contentType:'unknown', originalUrl:link},
    content:{status:'headline_only', mediaType:'text/plain', availabilityReason:'index_metadata_only',
      transformationVersion:publisher.id + '/1'},
  };
}

function publisherTime(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(value)) {
    return {publishedAt:cnTime(value + ':00').publishedAt,
      sourceTime:{raw:value, timezone:'Asia/Shanghai', precision:'minute', parserVersion:'1'}};
  }
  if (/^\d{4}-\d\d-\d\d$/.test(value)) {
    // The exchange supplies no release hour on this list.
    return {publishedAt:null, sourceTime:{raw:value, timezone:'Asia/Shanghai', precision:'day', parserVersion:'1'}};
  }
  return cnTime(value || null);
}

function epochMillis(value) {
  const raw = value == null ? null : String(value);
  const time = /^\d{13}$/.test(raw ?? '') ? Number(raw) : null;
  // CNINFO also encodes date-only announcements as midnight in China. This is
  // the only timestamp supplied for entire groups of unrelated Shanghai filings.
  const dateOnly = time !== null && (time + 8 * 3600000) % 86400000 === 0;
  const precision = dateOnly ? 'day' : time !== null && time % 1000 === 0 ? 'second' : 'millisecond';
  return {publishedAt:dateOnly ? null : time, sourceTime:{raw, timezone:dateOnly ? 'Asia/Shanghai' : 'UTC', precision, parserVersion:'1'}};
}

const cninfoPublisher = {id:'cninfo-public', name:'巨潮资讯网'};
const ssePublisher = {id:'sse-public', name:'上海证券交易所'};
const equities = {szse:{column:'szse',plate:'sz'}, sse:{column:'sse',plate:'sh'}};
const indexes = {
  cninfo:{
    publisher:cninfoPublisher, kind:'cninfo.filings', field:'market', options:Object.keys(equities), kinds:['filing'],
    references:[cninfoOrigin + '/', cninfoQuery],
    access:'Read the public issuer disclosure index for private research. The file contents are outside this connector.',
  },
  sse:{
    publisher:ssePublisher, kind:'sse.disclosures', field:'section', options:['listed','general'], kinds:['filing','exchange_announcement'],
    references:[sseOrigin + '/disclosure/listedinfo/announcement/', sseListed, sseGeneral, shanghaiLaw],
    access:'The exchange permits noncommercial browsing and downloading. This connector reads the local index for that purpose.',
  },
};

function cninfoEntries(bytes, market) {
  const data = json(bytes);
  feedContract(data && Number.isSafeInteger(data.totalAnnouncement) && data.totalAnnouncement >= 0 &&
    (Array.isArray(data.announcements) || (data.announcements === null && data.totalAnnouncement === 0)));
  const events = (data.announcements ?? []).map(row => {
    feedContract(row && typeof row.secCode === 'string' && /^[0-9A-Z]{4,12}$/.test(row.secCode));
    const file = row.adjunctUrl;
    const link = typeof file === 'string' && /^finalpage\/\d{4}-\d{2}-\d{2}\/[\w.-]+\.[a-z\d]+$/i.test(file)
      ? 'https://static.cninfo.com.cn/' + file : null;
    return issuerEvent({id:row.announcementId, title:row.announcementTitle, link, time:epochMillis(row.announcementTime),
      publisher:cninfoPublisher, originator:row.orgName, code:row.secCode, issuer:row.secName, market,
      topics:[row.announcementTypeName, row.pageColumn], kind:'filing'});
  });
  return {events, total:data.totalAnnouncement};
}

function listedEntries(bytes) {
  const data = json(bytes);
  feedContract(data && Array.isArray(data.publishData));
  const events = data.publishData.map(row => {
    feedContract(row && typeof row.securityCode === 'string');
    const file = row.bulletinUrl;
    const link = typeof file === 'string' && /^\/disclosure\/listedinfo\/announcement\/[\w./-]+$/i.test(file) &&
      !file.split('/').includes('..') ? 'https://static.sse.com.cn' + file : null;
    return issuerEvent({id:row.discloseId, title:row.bulletinTitle, link, time:publisherTime(row.discloseDate),
      publisher:ssePublisher, code:row.securityCode, issuer:row.securityAbbr, market:'sse',
      topics:[row.bulletinClassic], kind:'filing'});
  });
  return {events, total:null};
}

function generalEntries(bytes) {
  const source = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  const list = /class=["'][^"']*\bcreatePagegeneral\b[^"']*["'][\s\S]*?<dl\b[^>]*>([\s\S]*?)<\/dl>/i.exec(source);
  feedContract(list);
  const events = [...list[1].matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)].map(([, entry]) => {
    const date = /<span\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/span>/i.exec(entry);
    const anchor = /<a\b[^>]*\bhref=["'](\/disclosure\/announcement\/general\/(?:[\w-]+\/)?c\/c_\d{8}_(\d+)\.shtml)["'][^>]*>([\s\S]*?)<\/a>/i.exec(entry);
    feedContract(date && anchor);
    return issuerEvent({id:'general-' + anchor[2], title:anchor[3], link:sseOrigin + anchor[1],
      time:publisherTime(date[1]), publisher:ssePublisher, originator:ssePublisher.name,
      topics:['一般公告'], kind:'exchange_announcement'});
  });
  feedContract(events.length || !list[1].trim());
  return {events, total:null};
}

function filingConnector(config, {fetchImpl=fetch, now=Date.now}={}) {
  const id = config.publisher.id;
  const channelInputSchema = {type:'object',additionalProperties:false,required:['kind',config.field],
    properties:{kind:{const:config.kind},[config.field]:{enum:config.options}}};
  const description = {
    id, version:'1', implementationState:'implemented', transports:['poll'], isolateSelectors:true,
    historyCapability:{supported:false,timeBases:[]}, revisionCapability:{supported:true}, contentKinds:config.kinds,
    configurationProfiles:[], minPollIntervalMs:120000, maxRequestsPerMinute:3,
    sourceInputSchema:{type:'object',additionalProperties:false,required:['connectorId','label','configurationProfileId'],
      properties:{connectorId:{const:id},label:{type:'string',minLength:1},configurationProfileId:{type:'null'}}},
    channelInputSchema, ...publicMetadata({surface:'public_web',references:config.references,
      checkedAt:Date.UTC(2026,10,27,6,15),reachability:'reachable'}),
    access:{collect:{status:'allowed',basis:config.access}, readStored:{status:'allowed',basis:'Private reading of the filing index and document links.'},
      freeze:{status:'allowed',basis:'Private snapshot of the retained index fields.'},
      useInModel:{status:'unknown',basis:'Model use of publisher and third-party filing content is unverified.'}},
  };
  return {
    describe:() => structuredClone(description),
    async poll({channels,checkpoint,budget,signal}) {
      const selector = channels?.[0]?.spec?.selector;
      validateInput(channelInputSchema,selector,'selector');
      requireThat(channels.every(ch => canonical(ch.spec.selector) === canonical(selector)), 'INVALID_INPUT',
        'Select one disclosure index for this poll.');
      const channelRefs = channels.map(ch => ch.ref);
      const key = selector[config.field];
      const prior = checkpoint?.key === key ? checkpoint : {};
      const isForm = config === indexes.cninfo;
      const url = isForm ? cninfoQuery : key === 'listed' ? sseListed : sseGeneral;
      // CNINFO's anonymous search is a read-only HTML form. Conditional POST requests have different semantics.
      const request = isForm ? (target, init) => fetchImpl(target, {...init, method:'POST', body:new URLSearchParams({
        pageNum:'1',pageSize:'30',tabName:'fulltext',...equities[key],stock:'',searchkey:'',secid:'',category:'',
        trade:'',seDate:'',sortName:'',sortType:'',isHLtitle:'true',
      })}) : fetchImpl;
      const response = await conditionalGet({url, allowedOrigins:[isForm ? cninfoOrigin : sseOrigin],
        checkpoint:isForm ? {} : prior.http, maxBytes:budget?.maxBytes, timeoutMs:budget?.maxDurationMs, signal, fetchImpl:request, now});
      if (response.notModified) {
        requireThat(!isForm && (prior.http?.etag || prior.http?.lastModified), 'SOURCE_UNAVAILABLE',
          'Unchanged response without a previous index representation.', {retryable:true});
        return {envelopes:[],notModified:true,windowGap:false,nextCheckpoint:{...prior,http:response.nextCheckpoint},
          coverageEvidence:{channelRefs,itemCount:0,providerTotal:null,upstreamCursor:null,terminalReason:null}};
      }
      const {events,total} = isForm ? cninfoEntries(response.bytes,key) :
        key === 'listed' ? listedEntries(response.bytes) : generalEntries(response.bytes);
      const envelopes = events.map(event => ({channelRefs,event,rights:{retain:{raw:false,text:false},useInModel:false}}));
      const {window,gap} = compareWindow(envelopes,prior.window);
      // Keep a bounded overlap sample even when a reporting-day file has thousands of entries.
      // All entries in the new file are delivered and compared with the previous sample.
      const saved = window ? Buffer.from(window,'base64').subarray(0,16 * 2048).toString('base64') : null;
      return {envelopes, bytesRead:response.bytes.length, windowGap:gap,
        nextCheckpoint:{key,http:isForm ? {} : response.nextCheckpoint,window:saved},
        coverageEvidence:{channelRefs,itemCount:envelopes.length,providerTotal:total,upstreamCursor:null,
          terminalReason:'rolling_limit'}};
    },
  };
}

export const createCninfoConnector = options => filingConnector(indexes.cninfo,options);
export const createSseConnector = options => filingConnector(indexes.sse,options);
export const cninfoConnector = createCninfoConnector();
export const sseConnector = createSseConnector();
