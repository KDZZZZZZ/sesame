import { makeFlashConnector, restricted } from './china-flash.js';
import { checkBusinessStatus, contract, cursorId, headline, unixSeconds, upstreamId, visibleText } from './china-wire.js';

const origin = 'https://api-one-wscn.awtmt.com';
const endpoint = origin + '/apiv1/content/lives';

function record(row) {
  const id = upstreamId(row.id);
  contract(Object.hasOwn(row, 'display_time') && ['title', 'content', 'content_text', 'content_more', 'images'].some(k => Object.hasOwn(row, k)));
  const hidden = restricted(row.is_priced);
  const title = visibleText(row.title);
  const lead = hidden ? '' : visibleText(row.content) || visibleText(row.content_text);
  const extra = hidden ? '' : visibleText(row.content_more);
  let text = lead;
  if (extra && !lead.endsWith(extra)) text = extra.startsWith(lead) ? extra : lead + '\n\n' + extra;
  const status = text ? 'full_text' : title ? 'headline_only' : 'unavailable';
  return {hidden, event: {
    providerEventId: id, ...unixSeconds(row.display_time), title: headline(title, text), text: text || null,
    sourceUrl: 'https://wallstreetcn.com/livenews/' + encodeURIComponent(id),
    content: {status, transformationVersion: 'wscn-public/1',
      availabilityReason: hidden ? 'subscription_required' : status === 'unavailable' ? 'no_public_text' : null},
  }};
}

export const createWscnConnector = options => makeFlashConnector({
  id: 'wscn-public', kind: 'wscn.live', publisher: '华尔街见闻', origin, paged: true, path: ['data', 'items'],
  references: [endpoint + '?channel=global-channel&limit=30', 'https://wallstreetcn.com/live/global'],
  url(cursor) {
    const url = new URL(endpoint);
    url.searchParams.set('channel', 'global-channel');
    url.searchParams.set('limit', '30');
    if (cursor) url.searchParams.set('cursor', cursor);
    return url;
  },
  metadata(payload) {
    checkBusinessStatus(payload?.code, 20000);
    contract(payload.data && Array.isArray(payload.data.items));
    return {next: cursorId(payload.data.next_cursor), total: null};
  },
  record,
}, options);

export const connector = createWscnConnector();
