import { NewsError, requireThat } from './registry.js';
import { exchangeConnector, timestampFact } from './exchange-announcements.js';

const endpoint = 'https://www.okx.com/api/v5/support/announcements';
const spec = {
  id: 'okx-announcements', kind: 'okx.announcements', publisher: 'OKX', site: 'okx.com', endpoint,
  references: ['https://www.okx.com/docs-v5/en/#announcement-get-announcements', endpoint, 'https://www.okx.com/help/okx-api-agreement'],
  checkedAt: Date.parse('2026-11-27T04:30:37.409Z'),
  locales: ['en-US', 'zh-CN'],
  categories: ['announcements-new-listings', 'announcements-delistings', 'announcements-web3', 'announcements-api',
    'announcements-p2p-trading', 'announcements-others', 'announcements-earn-and-loan',
    'announcements-deposit-withdrawal-suspension-resumption', 'announcements-trading-updates'],
  request(selector, number) {
    const url = new URL(endpoint);
    url.searchParams.set('page', number);
    if (selector.category) url.searchParams.set('annType', selector.category);
    return {url, headers: {accept: 'application/json', 'accept-language': selector.locale}};
  },
  page(payload) {
    if (['50011', '50013', '50040'].includes(payload?.code)) throw new NewsError('RATE_LIMITED', 'The announcement request limit was reached.', {retryable: true});
    if (['50030', '50051'].includes(payload?.code)) throw new NewsError('PERMISSION_DENIED', 'The announcement index rejected access.');
    const [page] = Array.isArray(payload?.data) ? payload.data : [];
    requireThat(payload?.code === '0' && /^\d+$/.test(page?.totalPage), 'SOURCE_UNAVAILABLE', 'The OKX announcement index returned an error.');
    return {list: page.details, lastPage: Number(page.totalPage), total: null};
  },
  fields(row) {
    return {category: row.annType, published: row.pTime, topics: [row.annType], facts: timestampFact('businessPTime', row.businessPTime)};
  },
};

export const createOkxConnector = fetchImpl => exchangeConnector(spec, fetchImpl);
export const connector = createOkxConnector();
