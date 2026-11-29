import { NewsError, requireThat } from './registry.js';
import { exchangeConnector, timestampFact } from './exchange-announcements.js';

const endpoint = 'https://api.bybit.com/v5/announcements/index';
const spec = {
  id: 'bybit-announcements', kind: 'bybit.announcements', publisher: 'Bybit', site: 'bybit.com', endpoint,
  references: ['https://bybit-exchange.github.io/docs/v5/announcement', 'https://bybit-exchange.github.io/docs/v5/enum#announcementtype',
    'https://www.bybit.com/common-static/compliance/legal/BYBIT/df1923006718fbba8ba70d7d762b9866.pdf', endpoint],
  checkedAt: Date.parse('2026-11-27T04:28:31Z'),
  locales: ['en-US', 'zh-TW'],
  categories: ['new_crypto', 'latest_bybit_news', 'delistings', 'latest_activities', 'product_updates', 'maintenance_updates', 'new_fiat_listings', 'other'],
  request(selector, number, pageSize) {
    const url = new URL(endpoint);
    url.searchParams.set('locale', selector.locale);
    url.searchParams.set('page', number);
    url.searchParams.set('limit', pageSize);
    if (selector.category) url.searchParams.set('type', selector.category);
    return {url, headers: {accept: 'application/json'}};
  },
  page(payload, pageSize) {
    if ([10006, 429].includes(payload?.retCode)) throw new NewsError('RATE_LIMITED', 'The announcement request limit was reached.', {retryable: true});
    if ([10003, 10005, 10009, 10010].includes(payload?.retCode)) throw new NewsError('PERMISSION_DENIED', 'The announcement index rejected access.');
    const result = payload?.result;
    requireThat(payload?.retCode === 0 && Number.isSafeInteger(result?.total) && result.total >= 0,
      'SOURCE_UNAVAILABLE', 'The Bybit announcement index returned an error.');
    return {list: result.list, lastPage: Math.ceil(result.total / pageSize), total: result.total};
  },
  fields(row) {
    const category = row.type?.key;
    requireThat(typeof category === 'string' && Array.isArray(row.tags), 'SOURCE_UNAVAILABLE', 'Invalid Bybit announcement fields.');
    const facts = timestampFact('dateTimestamp', row.dateTimestamp);
    if (category === 'latest_activities') {
      facts.push(...timestampFact('startDateTimestamp', row.startDateTimestamp ?? row.startDataTimestamp),
        ...timestampFact('endDateTimestamp', row.endDateTimestamp ?? row.endDataTimestamp));
    }
    return {category, published: row.publishTime, excerpt: row.description, topics: [category, ...row.tags], facts};
  },
};

export const createBybitConnector = fetchImpl => exchangeConnector(spec, fetchImpl);
export const connector = createBybitConnector();
