import {requireThat} from './registry.js';
import {publicQueryIndex} from './public-query-index.js';

const origin = 'https://api.gdeltproject.org';
const spec = {
  id: 'gdelt-doc', kind: 'gdelt.articles', eventKind: 'news', origin,
  fields: {query: {type: 'string', minLength: 2, maxLength: 160,
    // eslint-disable-next-line no-control-regex -- Public selectors are single-line text and exclude protocol controls.
    pattern: /^(?=.*\S)(?![\s\S]*[\x00-\x1f\x7f])[\s\S]+$/.source}},
  providerResultCap: 250,
  intervalMs: 900000, rpm: 6, checkedAt: Date.parse('2026-11-27T06:02:31Z'),
  references: ['https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/', 'https://www.gdeltproject.org/'],
  access: 'GDELT publishes article index metadata through DOC 2.0; original articles remain with their respective publishers.',
  request({query}) {
    const url = new URL('/api/v2/doc/doc', origin);
    url.search = new URLSearchParams({query, mode: 'artlist', format: 'json', timespan: '1d', sort: 'datedesc', maxrecords: '250'});
    return {url};
  },
  events(payload) {
    requireThat(Array.isArray(payload?.articles) && payload.articles.length <= 250, 'SOURCE_UNAVAILABLE', 'Invalid GDELT article list.');
    return payload.articles.map(row => {
      const url = typeof row?.url === 'string' && URL.parse(row.url);
      requireThat(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
        && typeof row.title === 'string' && row.title.trim() && typeof row.domain === 'string' && row.domain
        && /^\d{8}T\d{6}Z$/.test(row.seendate), 'SOURCE_UNAVAILABLE', 'Invalid GDELT article index row.');
      // seendate records discovery by GDELT, not the originating publisher's publication time.
      const distributor = {id: 'gdelt', name: 'The GDELT Project'};
      return {title: row.title, sourceUrl: url.href, publishedAt: null, language: row.language || null,
        publisher: distributor, attribution: {feedPublisher: distributor, namedSource: {name: row.domain},
          originalUrl: url.href, contentType: 'unknown'},
        countries: row.sourcecountry ? [row.sourcecountry] : [],
        structuredFacts: [{name: 'gdelt_seendate', rawValue: row.seendate, role: 'index_observation'}]};
    });
  },
};

export const createGdeltConnector = fetchImpl => publicQueryIndex(spec, fetchImpl);
export const connector = createGdeltConnector();
