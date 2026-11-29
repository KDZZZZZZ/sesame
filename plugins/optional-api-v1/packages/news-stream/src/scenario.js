const known = {
  'sec-edgar':[['US'],['en'],['equities','filings']], 'sec-market-index':[['US'],['en'],['equities','filings']],
  'cftc-cot':[['US'],['en'],['futures','commodities','gold','fx']], 'cftc-app-token':[['US'],['en'],['futures','commodities','gold','fx']],
  'fred-observations':[['US'],['en'],['macro','rates']], 'fred-releases':[['US'],['en'],['macro','rates']],
  'bls-series':[['US'],['en'],['macro']], 'bls-api-v2':[['US'],['en'],['macro']],
  'fmp-stock-news':[['global'],['en'],['equities']], 'finnhub-news':[['global'],['en'],['equities','fx','crypto']],
  'yahoo-finance':[['global'],['en'],['equities']], 'wscn-public':[['CN','global'],['zh-CN'],['equities','macro','fx','commodities']],
  'jin10-public':[['CN','global'],['zh-CN'],['macro','fx','commodities','gold']], 'eastmoney-public':[['CN'],['zh-CN'],['equities']],
  'cninfo-public':[['CN'],['zh-CN'],['equities','filings']], 'sse-public':[['CN'],['zh-CN'],['equities','filings']],
  'blockbeats-pro':[['global'],['zh-CN'],['crypto']], 'gdelt-doc':[['global'],[],['news']],
  'cryptopanic':[['global'],[],['crypto']], 'binance-announcements':[['global'],[],['crypto']],
  'okx-announcements':[['global'],[],['crypto']], 'bybit-announcements':[['global'],[],['crypto']],
  'reddit-posts':[['global'],[],['community']], 'telegram-posts':[['global'],[],['community']]
};
export function scenario(description,selector,modelRights,sample) {
  const declared=description?.scenario ?? {};
  const data=known[description?.id]??[[],[],[]];
  const base={market:declared.market??data[0],locale:declared.locale??data[1],asset:declared.asset??data[2]};
  let delayMs=null;
  if(description?.id==='rss') {
    const feed=selector?.feed?.split('.')[0];
    const presets={fed:[['US'],['en'],['macro','rates']],ecb:[['EU'],['en'],['macro','rates']],boe:[['GB'],['en'],['macro','rates']],
      bls:[['US'],['en'],['macro']],sec:[['US'],['en'],['equities','filings']],coindesk:[['global'],['en'],['crypto']],
      panews:[['global'],['zh-CN'],['crypto']],wscn:known['wscn-public'],cnbc:[['US','global'],['en'],['equities','macro']],
      seekingalpha:[['US'],['en'],['equities']],investinglive:[['global'],['en'],['fx','commodities','gold']],
      newsquawk:[['global'],['en-GB'],['macro','fx','commodities']]};
    if(presets[feed]) [base.market,base.locale,base.asset]=presets[feed];
    else if(!selector) for(const [index,key] of ['market','locale','asset'].entries()) base[key]=[...new Set(Object.values(presets).flatMap(p=>p[index]))].sort();
    if(feed==='newsquawk') delayMs=1200000;
  }
  return {...base,latency:sample?'observed':delayMs!==null?'delayed':'unknown',observedLatencyMs:sample?.latency??null,
    observedAt:sample?.observedAt??null,declaredDelayMs:delayMs,modelRights:modelRights??'unknown'};
}
export const scenarioKeys=['market','locale','asset','latency','modelRights'];
export function matchesScenario(value,filter) {
  return scenarioKeys.every(k=>{
    if(filter[k]===undefined) return true;
    const selected=filter[k].toLowerCase();
    const values=Array.isArray(value[k])?value[k]:[value[k]];
    return values.some(item=>item.toLowerCase()===selected || k==='locale' && item.toLowerCase().startsWith(selected+'-'));
  });
}
