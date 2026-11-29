import { candidate, check, dateOnly } from './common.js';

const defaultConcepts = new Set(['Assets', 'Liabilities', 'StockholdersEquity', 'CashAndCashEquivalentsAtCarryingValue',
  'Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'NetIncomeLoss', 'EarningsPerShareDiluted', 'NetCashProvidedByUsedInOperatingActivities']);

// A date without a time zone might end as late as UTC-14. Midnight UTC on the filing day would leak later information.
const dayUpper = date => dateOnly(date) ? new Date(Date.parse(date + 'T00:00:00Z') + 38 * 3600000).toISOString() : null;

export function validate(args) {
  check(args.cik || args.symbol, 'SEC queries require cik or symbol.');
  check(args.statement === undefined || args.statement === 'companyfacts', 'SEC fundamentals use statement=companyfacts; choose FMP for normalized statements.');
  check(args.period === undefined && args.parameters === undefined, 'SEC companyfacts does not support period or additional parameters.');
}

export async function query(args, context) {
  const headers = { 'User-Agent': context.credential('sec_user_agent'), Accept: 'application/json' };
  const get = address => context.get(new URL(address), { headers, maxBytes: 16 * 1024 * 1024 });
  let cik = args.cik;
  const warnings = [];
  if (!cik) {
    if (args.as_of) return { candidates: [], warnings: ['Historical SEC queries require cik; current ticker mappings cannot establish historical identity.'], limited: true };
    const tickers = await get('https://www.sec.gov/files/company_tickers.json');
    const match = Object.values(tickers.data).find(row => typeof row?.ticker === 'string' && row.ticker.toUpperCase() === args.symbol);
    if (!match) return { candidates: [], warnings: ['The SEC current ticker map has no matching company; supply a CIK.'], limited: true };
    cik = String(match.cik_str);
    check(/^\d{1,10}$/.test(cik), 'Invalid CIK in SEC ticker map.', 'SOURCE_PAYLOAD_INVALID');
    warnings.push('Company identity was resolved using the current SEC ticker map.');
  }
  const padded = cik.padStart(10, '0');
  const response = await get('https://data.sec.gov/api/xbrl/companyfacts/CIK' + padded + '.json');
  check(response.data.facts && typeof response.data.facts === 'object' && !Array.isArray(response.data.facts), 'Unexpected SEC facts payload.', 'SOURCE_PAYLOAD_INVALID');
  const candidates = [];
  for (const [taxonomy, facts] of Object.entries(response.data.facts)) {
    for (const [concept, fact] of Object.entries(facts ?? {})) {
      const matches = args.metric ? args.metric === concept || args.metric === taxonomy + ':' + concept : defaultConcepts.has(concept);
      if (!matches) continue;
      for (const [unit, values] of Object.entries(fact.units ?? {})) {
        check(Array.isArray(values), 'Unexpected SEC fact values.', 'SOURCE_PAYLOAD_INVALID');
        for (const row of values) {
          const available = dayUpper(row.filed);
          const source = /^\d{10}-\d{2}-\d{6}$/.test(row.accn ?? '')
            ? 'https://www.sec.gov/Archives/edgar/data/' + Number(cik) + '/' + row.accn.replaceAll('-', '') + '/' + row.accn + '-index.html'
            : response.source.url;
          candidates.push(candidate({ ...row, cik: padded, taxonomy, concept, unit }, response, { observed: row.end, available,
            basis: available ? 'filing_day_upper_bound' : 'unknown', contentAvailable: available ?? response.source.retrieved_at, source }));
        }
      }
    }
  }
  warnings.push('SEC facts retain accession numbers and filing dates; later filings and amendments stay separate. This is the current SEC extraction of those filings, not an archived API payload from the filing day.');
  if (!args.metric) warnings.push('Default company-facts selection covers common concepts only; request metric for another concept.');
  return { candidates, warnings, limited: !args.metric };
}
