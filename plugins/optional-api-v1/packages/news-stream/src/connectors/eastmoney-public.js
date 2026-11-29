import { makeFlashConnector } from './china-flash.js';
import { checkBusinessStatus, cnTime, contract, cursorId, headline, upstreamId, visibleText } from './china-wire.js';

const origin = 'https://np-weblist.eastmoney.com';
const endpoint = origin + '/comm/web/getFastNewsList';

function record(row) {
  const id = upstreamId(row.code);
  contract(Object.hasOwn(row, 'showTime') && (Object.hasOwn(row, 'title') || Object.hasOwn(row, 'summary')));
  const title = visibleText(row.title), text = visibleText(row.summary);
  const status = text ? 'excerpt' : title ? 'headline_only' : 'unavailable';
  return {event: {
    providerEventId: id, ...cnTime(row.showTime), title: headline(title, text), text: text || null,
    sourceUrl: 'https://finance.eastmoney.com/a/' + encodeURIComponent(id) + '.html',
    content: {status, transformationVersion: 'eastmoney-public/1',
      availabilityReason: status === 'unavailable' ? 'no_public_text' : null},
  }};
}

export const createEastmoneyConnector = options => makeFlashConnector({
  id: 'eastmoney-public', kind: 'eastmoney.flash', publisher: '东方财富网', origin, paged: true, path: ['data', 'fastNewsList'],
  references: ['https://kuaixun.eastmoney.com/', endpoint, 'https://about.eastmoney.com/home/legal'],
  url(cursor, now) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({client: 'web', biz: 'web_724', fastColumn: '102', sortEnd: cursor ?? '',
      pageSize: '200', req_trace: String(now)}).toString();
    return url;
  },
  metadata(payload) {
    checkBusinessStatus(payload?.code, 1);
    contract(payload.data && Array.isArray(payload.data.fastNewsList));
    const rawTotal = payload.data.total;
    const total = rawTotal == null ? null : Number(rawTotal);
    contract(total === null || (/^\d+$/.test(String(rawTotal)) && Number.isSafeInteger(total) && total >= 0));
    return {next: cursorId(payload.data.sortEnd), total};
  },
  record,
}, options);

export const connector = createEastmoneyConnector();
