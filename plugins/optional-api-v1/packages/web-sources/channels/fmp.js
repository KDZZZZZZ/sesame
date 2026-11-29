import { candidate, check, timestamp } from './common.js';

const statements = { income: 'income-statement', balance: 'balance-sheet-statement', cashflow: 'cash-flow-statement' };
const endpoints = { prices: 'historical-price-eod/non-split-adjusted', analyst: 'grades', insiders: 'insider-trading/search' };

export function validate(args) {
  check(args.symbol, 'FMP requires symbol.');
  check(args.parameters === undefined, 'FMP does not support additional parameters.');
  if (args.kind === 'fundamentals') {
    args.statement ??= 'income';
    args.period ??= 'annual';
    check(Object.hasOwn(statements, args.statement), 'FMP fundamentals require income, balance or cashflow.');
    check(['annual', 'quarter'].includes(args.period), 'FMP period must be annual or quarter.');
  } else check(args.period === undefined, 'period applies only to FMP fundamentals.');
}

export async function query(args, context) {
  const path = args.kind === 'fundamentals' ? statements[args.statement] : endpoints[args.kind];
  const address = new URL('/stable/' + path, 'https://financialmodelingprep.com');
  const params = address.searchParams;
  params.set('symbol', args.symbol);
  params.set('apikey', context.credential('fmp_api_key'));
  if (args.start) params.set('from', args.start);
  if (args.end) params.set('to', args.end);
  if (args.kind !== 'prices') params.set('limit', args.limit);
  if (args.kind === 'fundamentals') params.set('period', args.period);
  if (args.kind === 'insiders') params.set('page', '0');
  const response = await context.get(address);
  check(Array.isArray(response.data), 'Unexpected FMP payload.', 'SOURCE_PAYLOAD_INVALID');
  const candidates = response.data.map(row => {
    const available = timestamp(row.acceptedDate ?? row.publishedDate ?? row.filingDate);
    const source = typeof row.url === 'string' ? context.publicURL(row.url) ?? response.source.url : response.source.url;
    return candidate(row, response, { observed: row.date ?? row.transactionDate ?? row.publishedDate, available,
      basis: available ? 'source_timestamp_current_version' : 'unknown', source });
  });
  const warnings = [args.kind === 'prices'
    ? 'Unadjusted daily prices are for research; exchange timezone, release latency and historical corrections are not supplied. These are not executable quotes.'
    : 'This endpoint exposes the current source version. Publication/filing dates do not prove that its present content existed then.'];
  if (args.kind === 'fundamentals') warnings.push('Requested ' + args.period + ' statements; source fiscalYear, period and date are preserved. Quarterly statements are not TTM; availability times may be unknown.');
  warnings.push('Single bounded source page; an empty or truncated sample does not establish absence.');
  return { candidates, limited: true, warnings };
}
