export const SOURCE_KINDS = Object.freeze({ sec: ['fundamentals'], fmp: ['prices', 'fundamentals', 'analyst', 'insiders'] });
export const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && dateOnly(value.slice(0, 10)) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export const dateOnly = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
// Date-only sources do not supply an intraday timezone. UTC-14 is a conservative
// end-of-day bound; do not silently turn a filing date into midnight publication.
export const dayUpper = value => dateOnly(value) ? new Date(Date.parse(`${value}T00:00:00Z`) + 38 * 3600000).toISOString() : null;

export function selectProvider(args) {
  return args.provider ?? (args.kind === 'fundamentals' && (!args.statement || args.statement === 'companyfacts') ? 'sec' : 'fmp');
}

function url(origin, path, params = {}) {
  const value = new URL(path, origin);
  for (const [key, input] of Object.entries(params)) if (input !== undefined && input !== null) value.searchParams.set(key, String(input));
  return value;
}

function candidate(data, response, { observed, available = null, basis = 'unknown', contentAvailable = response.source.retrieved_at, source = response.source.url } = {}) {
  return { data, source_url: source, observed_at: observed ?? null, available_at: available, availability: basis, content_available_at: contentAvailable, retrieved_at: response.source.retrieved_at };
}

const defaultConcepts = new Set(['Assets', 'Liabilities', 'StockholdersEquity', 'CashAndCashEquivalentsAtCarryingValue', 'Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'NetIncomeLoss', 'EarningsPerShareDiluted', 'NetCashProvidedByUsedInOperatingActivities']);

async function sec(args, context) {
  const headers = { 'User-Agent': context.credential('sec_user_agent_env'), Accept: 'application/json' };
  const get = address => context.get(address, { headers, maxBytes: 16 * 1024 * 1024 });
  let cik = args.cik;
  const warnings = [];
  if (!cik) {
    if (args.as_of) return { candidates: [], warnings: ['Historical SEC queries require cik; current ticker mappings cannot establish historical identity.'], limited: true };
    const tickers = await get(new URL('https://www.sec.gov/files/company_tickers.json'));
    const match = Object.values(tickers.data).find(row => row?.ticker?.toUpperCase() === args.symbol.toUpperCase());
    if (!match) return { candidates: [], warnings: ['The SEC current ticker map has no matching company; supply a CIK.'], limited: true };
    cik = String(match.cik_str);
    warnings.push('Company identity was resolved using the current SEC ticker map.');
  }
  const padded = cik.padStart(10, '0');
  const filingURL = (accession, document = '') => /^\d{10}-\d{2}-\d{6}$/.test(accession ?? '')
    ? `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll('-', '')}/${document && /^[A-Za-z0-9._-]+$/.test(document) ? document : `${accession}-index.html`}` : undefined;

  const response = await get(new URL(`https://data.sec.gov/api/xbrl/companyfacts/CIK${padded}.json`));
  if (!response.data?.facts || typeof response.data.facts !== 'object') throw Object.assign(new Error('Unexpected SEC facts payload.'), { code: 'SOURCE_PAYLOAD_INVALID' });
  const candidates = [];
  for (const [taxonomy, facts] of Object.entries(response.data?.facts ?? {})) {
    for (const [concept, fact] of Object.entries(facts ?? {})) {
      if (args.metric ? args.metric !== concept && args.metric !== `${taxonomy}:${concept}` : !defaultConcepts.has(concept)) continue;
      for (const [unit, values] of Object.entries(fact.units ?? {})) for (const row of values) {
        const available = dayUpper(row.filed);
        candidates.push(candidate({ cik: padded, taxonomy, concept, unit, ...row }, response, { observed: row.end, available, basis: available ? 'filing_day_upper_bound' : 'unknown', contentAvailable: available ?? response.source.retrieved_at, source: filingURL(row.accn) ?? response.source.url }));
      }
    }
  }
  warnings.push('SEC facts retain accession numbers and filing dates; later filings and amendments stay separate. This is the current SEC extraction of those filings, not an archived API payload from the filing day.');
  if (!args.metric) warnings.push('Default company-facts selection covers common concepts only; request metric for another concept.');
  return { candidates, warnings, limited: !args.metric };
}

async function fmp(args, context) {
  const paths = { prices: 'historical-price-eod/non-split-adjusted', fundamentals: { income: 'income-statement', balance: 'balance-sheet-statement', cashflow: 'cash-flow-statement' }[args.statement ?? 'income'], analyst: 'grades', insiders: 'insider-trading/search' };
  const params = { symbol: args.symbol, apikey: context.credential('fmp_key_env') };
  if (args.start) params.from = args.start;
  if (args.end) params.to = args.end;
  if (args.kind !== 'prices') params.limit = args.limit;
  if (args.kind === 'fundamentals') params.period = args.period;
  if (args.kind === 'insiders') params.page = 0;
  const response = await context.get(url('https://financialmodelingprep.com', `/stable/${paths[args.kind]}`, params));
  if (!Array.isArray(response.data)) throw Object.assign(new Error('Unexpected FMP payload.'), { code: 'SOURCE_PAYLOAD_INVALID' });
  const candidates = response.data.map(row => {
    const published = row.acceptedDate ?? row.publishedDate ?? row.filingDate;
    const available = timestamp(published);
    return candidate(row, response, { observed: row.date ?? row.transactionDate ?? row.publishedDate ?? null, available, basis: available ? 'source_timestamp_current_version' : 'unknown', source: typeof row.url === 'string' ? context.publicURL(row.url) ?? response.source.url : response.source.url });
  });
  return { candidates, limited: true, warnings: [args.kind === 'prices' ? 'Unadjusted daily prices are for research; exchange timezone, release latency and historical corrections are not supplied. These are not executable quotes.' : 'This endpoint exposes the current source version. Publication/filing dates do not prove that its present content existed then.', ...(args.kind === 'fundamentals' ? [`Requested ${args.period} statements; source fiscalYear, period and date are preserved. Quarterly statements are not TTM; availability times may be unknown.`] : []), 'Single bounded source page; an empty or truncated sample does not establish absence.'] };
}

export async function querySource(provider, args, context) {
  if (!SOURCE_KINDS[provider]?.includes(args.kind)) throw Object.assign(new Error('Use news-stream for messages.'),{code:'SOURCE_MOVED'});
  return provider === 'sec' ? sec(args,context) : fmp(args,context);
}
