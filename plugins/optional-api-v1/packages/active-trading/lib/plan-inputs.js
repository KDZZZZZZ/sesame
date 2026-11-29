import { canonical, check, digest } from '@sesame/plugin-sdk/protocol';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { isRef, readText, readRecord } from './plan-evidence.js';
import { configureNews } from './plan-news.js';
import { amount } from './common.js';


export const periodMinutes = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };
export const same = (a, b) => a != null && b != null && canonical(a) === canonical(b);
const iso = value => new Date(value).toISOString();
const safeKey = key => /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(key) && !Object.hasOwn(Object.prototype, key);

function boundInstrument(input, manifest, symbol) {
  const instrumentId = input?.instrumentId ?? input?.symbol ?? symbol;
  check(typeof instrumentId === 'string' && instrumentId && (!symbol || instrumentId === symbol),
    'Bind an instrument matching the frozen strategy or rule', 'INSTRUMENT_MISMATCH');
  const sourceId = input?.sourceId ?? manifest?.sourceId;
  return sourceId ? { sourceId, instrumentId } : { instrumentId };
}

function instant(value) {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isSafeInteger(Date.parse(value)), 'Use a dated time with an explicit UTC offset', 'INVALID_ARGUMENT');
  return Date.parse(value);
}

async function fixed(host, ref, kind, producer) {
  check(isRef(ref, kind), 'A fixed ' + kind + ' revision is required', 'INVALID_ARGUMENT');
  const [metadata, manifest] = await Promise.all(['metadata', 'manifest'].map(part => host.resources.read(ref, { part })));
  check(same(metadata.ref, ref) && (!producer || metadata.producer?.id === producer) && manifest.kind === kind,
    'Unexpected artifact producer or revision', 'SOURCE_DATA_INVALID');
  return { metadata, manifest };
}

function sideSource(metadata, manifest) {
  const provenance = manifest.content.provenance ?? manifest.provenance;
  return { producer: metadata.producer.id, providerId: provenance?.source?.providerId ?? null,
    revision: provenance?.source?.revision ?? null, operation: provenance?.operation ?? null };
}

export async function sideInput(host, ref, mode, expected, originalRef) {
  const { metadata, manifest } = await fixed(host, ref, 'data');
  const data = manifest.content, blob = manifest.blobs.find(row => row.path === data.path);
  check(data.format === 'json-rows' && blob && blob.size <= 8 * 1024 * 1024 && Number.isInteger(data.rowCount), 'Online input must be bounded JSON rows', 'SOURCE_DATA_INVALID');
  const provenance = data.provenance ?? manifest.provenance;
  check(['observed', 'derived', 'user_input', 'demo'].includes(data.provenance?.kind), 'Side input lacks recorded provenance', 'SOURCE_DATA_INVALID');
  const source = sideSource(metadata, manifest);
  if (expected && (!Object.hasOwn(expected, 'revision') || !Object.hasOwn(expected, 'operation'))) {
    // Older plans kept only the publisher and provider ID. Reconstruct the complete
    // binding from the original, immutable input before accepting any new observation.
    check(originalRef && Object.hasOwn(expected, 'producer') && Object.hasOwn(expected, 'providerId'), 'Missing original side-input binding', 'SOURCE_DATA_INVALID');
    const original = await fixed(host, originalRef, 'data');
    const pinned = sideSource(original.metadata, original.manifest);
    check(Object.entries(expected).every(([key, value]) => Object.hasOwn(pinned, key) && pinned[key] === value),
      'Original side-input source conflicts with the saved plan', 'SOURCE_DATA_INVALID');
    expected = pinned;
  }
  if (expected) check(same(source, expected), 'The new input is from a different publisher or feed', 'SOURCE_DATA_INVALID');
  if (mode === 'authorized' || mode === 'demo_submit') check(['observed', 'derived'].includes(provenance?.kind) && (!provenance.origin || ['observed', 'derived'].includes(provenance.origin)) && manifest.provenance?.kind !== 'demo',
    'Authorized dispatch requires observed inputs or derived evidence', 'SOURCE_DATA_INVALID');
  const rows = JSON.parse(await readText(host, ref, data.path, 8 * 1024 * 1024)), future = new Set();
  const observed = typeof metadata.createdAt === 'string' ? Date.parse(metadata.createdAt) : metadata.createdAt;
  check(Number.isSafeInteger(observed), 'Side input has no recorded publication time', 'SOURCE_DATA_INVALID');
  check(Array.isArray(rows) && rows.length === data.rowCount, 'Input row count differs from the manifest', 'SOURCE_DATA_INVALID');
  for (const row of rows) {
    for (const value of [row.availableAt, row.available_at, row.retrieved_at, row.content_available_at, row.end_time, ...Object.values(row.fieldAvailableAt ?? {})]) {
      const at = value?.basis === 'utc' ? value.unixMs : typeof value === 'string' ? Date.parse(value) : null;
      if (Number.isSafeInteger(at) && at > observed) future.add(at);
    }
  }
  check(future.size <= 4096, 'A side input exceeds the future availability schedule limit', 'RESOURCE_EXHAUSTED');
  const coverage = data.coverage ?? provenance.coverage;
  const registeredCoverage = provenance.registration?.coverage ?? provenance.registration?.provenance?.coverage;
  // A later capture of the same rows may establish a newly observed, or newly incomplete, time interval.
  const coverageDigest = coverage ? digest(coverage) : registeredCoverage ? provenance.references?.[0]?.digest ?? null : null;
  return { ref, source, contentDigest: blob.digest, coverageDigest, rowCount: data.rowCount, releaseTimes: [...future].sort((a,b) => a-b) };
}

export async function readMarketBars(host, spec, time, operationId, signal) {
  const span = periodMinutes[spec.timeframe] * 60000;
  // The still-forming bar cannot establish coverage through the current tick.
  const end=Math.floor(time/span)*span;
  const range = { from: { basis: 'utc', unixMs: end - span * spec.historyBars }, to: { basis: 'utc', unixMs: end } };
  const value = await invokeValue(host, 'sesame/data-access#market_read', { source: spec.source, instrument: spec.instrument,
    title: 'Online strategy ' + spec.instrument.instrumentId, operation_id: operationId, spec: { timeframe: spec.timeframe,
      priceBasis: 'bid', adjustment: 'none', session: 'all', calendarRevision: { status: 'unknown' } },
    range, volume_kind: 'tick', include_forming: false }, { signal });
  const { manifest } = await fixed(host, value.ref, 'data', 'sesame/data-access');
  const p = manifest.content.provenance;
  check(p?.origin === 'observed' && same(p.query?.instrument, spec.instrument) && same(p.query?.range, range)
    && p.source?.providerId === spec.source.providerId && p.source.revision === spec.source.revision && p.query?.includeForming === false
    && p.query?.spec?.timeframe === spec.timeframe, 'Received bars for another online market binding', 'SOURCE_DATA_INVALID');
  const evidenceRef = p.references?.[0];
  check(manifest.dependencies.some(ref => same(ref, evidenceRef)), 'Missing broker capture evidence', 'SOURCE_DATA_INVALID');
  const evidence = await fixed(host, evidenceRef, 'resource', 'sesame/data-access');
  const pages = JSON.parse(await readText(host, evidenceRef, evidence.manifest.content.path, 16 * 1024 * 1024)).pages;
  check(pages?.length && pages.every(page => page.meta?.origin === 'observed' && page.meta?.freshness === 'live'),
    'Online evaluation requires observed broker history', 'SOURCE_UNAVAILABLE');
  const rows = JSON.parse(await readText(host, value.ref, manifest.content.path, 16 * 1024 * 1024)), last = rows.at(-1);
  check(last?.end_time?.basis === 'utc' && last.is_closed === true && last.closure === 'source' && last.end_time.unixMs <= time
    && last.end_time.unixMs <= p.observedAt.to, 'No source-confirmed closed candle in the capture', 'SOURCE_UNAVAILABLE');
  // Keep incomplete warm-up windows visible to the strategy. Never call an earlier candle the current close.
  return { ref: value.ref, at: Date.now(), sourceCapturedAt: p.observedAt.to, end: last.end_time.unixMs, complete: p.coverage?.complete === true };
}

export async function readQuote(services,spec,signal) {
  const symbol=spec.instrument.instrumentId;
  const snapshot=await services.account({binding_id:spec.bindingId,symbols:[symbol],max_age_ms:5000},signal);
  const observed=typeof snapshot.observed_at==='number' ? snapshot.observed_at : Date.parse(snapshot.observed_at);
  const q=snapshot.quotes.find(row=>row.symbol===symbol)?.quote;
  const rawAt=q?.source_at ?? q?.sourceTimeMs ?? q?.observed_at;
  const at=typeof rawAt==='number' ? rawAt : Date.parse(rawAt);
  check(q && Number.isSafeInteger(at) && at<=Date.now() && Date.now()-at<=5000 &&
    observed>=at && observed<=Date.now() && Date.now()-observed<=5000 && Decimal.compare(q.bid,'0')>0 && Decimal.compare(q.ask,q.bid)>=0,
    'No current verified two-sided quote','STALE_QUOTE');
  const positions=snapshot.positions.filter(row=>row.symbol===symbol);
  const qty=positions.reduce((total,row)=>row.side==='sell' || row.side==='short' ? Decimal.sub(total,row.quantity) : Decimal.add(total,row.quantity),'0');
  const quote={symbol,bid:q.bid,ask:q.ask,sourceTimeMs:at,observedAt:iso(observed)};
  const balance=Array.isArray(snapshot.balances) ? snapshot.balances.find(v=>v.currency===spec.accountCurrency) ?? snapshot.balances[0] : snapshot.balances;
  const account={asOf:iso(observed),positions,orders:snapshot.orders,position:qty,
    pending:snapshot.orders.map(v=>v.orderRef ?? v.broker_order_ref ?? v.broker_ref ?? v.order_ref ?? v.id).filter(Boolean)};
  if(balance) {
    const values={currency:balance.currency,cash:balance.available ?? balance.free,equity:balance.equity,balance:balance.balance};
    for(const [name,value] of Object.entries(values)) if(value!=null) account[name]=value;
  }
  return {at:Date.now(),quote,account};
}

export async function captureFeed(host, planKey, alias, feed, at, signal) {
  const bucket = Math.floor(at / feed.poll_ms);
  const result = await invokeValue(host, 'sesame/data-access#data_snapshot', { source: feed.source, operation: feed.operation,
    input: feed.input, maxRows: feed.max_rows ?? 1000, title: 'Online strategy ' + alias,
    operationId: 'live-feed-' + digest([planKey, alias, feed, bucket]).slice(7) }, { signal });
  return { ref: result.ref, bucket };
}

export async function preparePlan(host,input,binding,signal,services) {
  check(Boolean(input.strategy_ref) !== Boolean(input.rule), 'Supply one frozen strategy or one limit order rule', 'INVALID_ARGUMENT');
  const startAt=input.start_at ? instant(input.start_at) : Date.now(), expiresAt=input.expires_at ? instant(input.expires_at) : startAt+3600000;
  check(startAt<expiresAt && expiresAt>Date.now(),'The strategy observation window must end in the future','INVALID_ARGUMENT');
  const common={bindingId:binding.id,account:binding.native.account,mode:input.mode ?? 'shadow',startAt,expiresAt,
    seed:{},pollMs:input.poll_ms ?? 1500,timerIntervalMs:input.timer_interval_ms ?? 5000};
  async function limitsFor(symbol) {
    const account=await services.account({binding_id:binding.id,symbols:[symbol],max_age_ms:5000},signal);
    const limits=account.quotes?.find(row=>row.symbol===symbol)?.limits;
    check(limits,'No native instrument limits for the bound account','NATIVE_LIMITS_UNAVAILABLE');
    return limits;
  }
  if (input.rule) {
    const rule=structuredClone(input.rule);
    check(rule.kind==='limit_order' && typeof rule.symbol==='string' && rule.symbol.length && ['buy','sell'].includes(rule.side),
      'Expected a limit_order rule with a symbol and side','INVALID_ARGUMENT');
    const qty=amount(rule.quantity?.value,'quantity',true), price=amount(rule.limit_price?.value,'limit_price',true);
    const currency=rule.limit_price.currency;
    const instrument=boundInstrument(input.instrument,null,rule.symbol);
    const limits=await limitsFor(rule.symbol);
    check(rule.quantity.unit===limits.unit && currency===limits.currency,'Use the bound instrument quantity unit and price currency','UNIT_MISMATCH');
    for(const field of ['stop_loss','take_profit']) if(rule[field]!==undefined) {
      amount(rule[field]?.value,field,true);
      check(rule[field].currency===currency,'All rule prices must use the bound instrument currency','UNIT_MISMATCH');
    }
    check(!input.result_ref,'A strategy result cannot verify a built-in rule','INVALID_ARGUMENT');
    const protectedEntry=rule.stop_loss!==undefined || rule.take_profit!==undefined;
    const caps=binding.identity.capabilities;
    const native=caps.attachedProtection || caps.nativeSLTP || caps.nativeProtection || caps.attached_sltp;
    const scope={symbols:[rule.symbol],sides:[rule.side],actions:['submit','modify','cancel','protect'],max_entries:1,
      max_quantity:qty,currency,protection:protectedEntry?(native?'native':'software_managed'):'none',...structuredClone(input.scope ?? {})};
    scope.max_notional ??= Decimal.mul(Decimal.mul(qty,price),amount(limits.contract_size,'contract_size',true));
    check(scope.symbols.includes(rule.symbol) && scope.sides.includes(rule.side) && scope.actions.includes('submit') && scope.currency===currency,
      'The plan scope must include the rule instrument, side, submit action and currency','INVALID_SCOPE');
    return {...common,rule,programDigest:digest(['builtin.limit_order/1',rule]),instrument,quantityUnit:rule.quantity.unit,accountCurrency:currency,
      strategyRef:null,programRef:null,resultRef:null,observedBacktest:false,scenarioVerified:false,scope,primary:null,source:null,
      parameters:{},sides:{},feeds:{},newsInputs:{},modelNodes:[],modelBudget:0,modelTimeouts:{}};
  }
  const record=await fixed(host,input.strategy_ref,'resource','sesame/strategy-development');
  let program,bundle,project;
  if (record.manifest.content.type==='strategy-development.program') {
    bundle=await readRecord(host,input.strategy_ref,'strategy-development.program');
    program={ref:input.strategy_ref,digest:digest(bundle),adapterDigest:bundle.adapterDigest};
  } else {
    project=await readRecord(host,input.strategy_ref,'strategy-development.project');
    program=project.implementation?.program;
    check(program?.ref,'Build this strategy project before creating an instance','PREREQUISITE_REQUIRED');
    bundle=await readRecord(host,program.ref,'strategy-development.program');
    check(digest(bundle)===program.digest,'Frozen program content changed','SOURCE_DATA_INVALID');
  }
  const resultRef=input.result_ref ?? project?.experiment?.holdout?.resultRef ?? null;
  let parameters={}, observedBacktest=false;
  if(resultRef) {
    const {manifest}=await fixed(host,resultRef,'strategy.result','sesame/backtrader'),result=manifest.content;
    program.adapterDigest ??= result.adapterDigest;
    check(result.status==='completed' && !result.optimizer && same(result.programRef,program.ref) &&
      result.programDigest===program.digest && result.adapterDigest===program.adapterDigest,'A matching completed fixed backtest is required','SOURCE_DATA_INVALID');
    const {manifest:assumptions}=await fixed(host,result.assumptions,'resource','sesame/backtrader');
    check(same(assumptions.content.programRef,program.ref),'Backtest input differs from the build','SOURCE_DATA_INVALID');
    parameters=assumptions.content.parameters ?? {};
    observedBacktest=true;
  }
  // Older standalone builds carried the adapter pin only in the project/result.
  // When neither is supplied, freeze the installed runtime once at plan creation.
  if (!program.adapterDigest) {
    const runtime=await invokeValue(host,'sesame/backtrader#backtrader_program_runtime',{},{signal});
    program.adapterDigest=runtime.adapterDigest;
  }
  check(/^sha256:[a-f0-9]{64}$/.test(program.adapterDigest),'The strategy adapter revision is unavailable','PREREQUISITE_REQUIRED');
  const manifest=bundle.manifest, inputs=manifest.inputs ?? {};
  const primary=Object.keys(inputs).find(k=>inputs[k].kind==='bars' && (inputs[k].primary || inputs[k].binding==='primary'))
    ?? Object.keys(inputs).find(k=>inputs[k].kind==='bars') ?? null;
  const main=inputs[primary], declared=manifest.instrument;
  const symbol=main?.symbol ?? (typeof declared==='string' ? declared : declared?.instrumentId ?? declared?.symbol) ?? manifest.symbol;
  const instrument=boundInstrument(input.instrument,declared,symbol);
  const limits=primary ? binding.identity.limits ?? {} : await limitsFor(instrument.instrumentId);
  const quantityUnit=main?.quantityUnit ?? declared?.quantityUnit ?? declared?.unit ?? manifest.quantityUnit
    ?? input.instrument?.quantityUnit ?? input.instrument?.unit ?? limits.unit;
  check(quantityUnit,'The bound instrument must provide a native quantity unit','UNIT_MISMATCH');
  const feeds=input.feeds ?? {}, refs=input.program_inputs ?? {}, sides={};
  check(Object.keys({...feeds,...refs}).every(k=>safeKey(k) && Object.hasOwn(inputs,k) && k!==primary),'Unknown or primary strategy side input','INVALID_ARGUMENT');
  for (const alias of Object.keys(inputs).filter(k=>k!==primary)) {
    const source=feeds[alias],ref=refs[alias] ?? (source && (await captureFeed(host,input.operation_id,alias,source,Date.now(),signal)).ref);
    if(!ref && ['quotes','semantic_events'].includes(inputs[alias].kind)) continue;
    check(ref,'Every declared side input needs a pinned revision','PREREQUISITE_REQUIRED');
    sides[alias]={...await sideInput(host,ref,common.mode),kind:inputs[alias].kind};
  }
  const modelNodes=Object.keys(manifest.modelNodes ?? {}), modelBudget=input.max_model_requests ?? (modelNodes.length?1:0);
  const semanticAliases=Object.keys(inputs).filter(name=>inputs[name].kind==='semantic_events');
  const newsConfig=Object.fromEntries(Object.entries(input.news_inputs ?? {}).map(([name,config])=>{
    if (!semanticAliases.includes(name) || modelNodes.includes(name)) return [name,config];
    const source=config.source ?? config.trigger?.source;
    return [name,{...config,source,lookbackMs:config.lookbackMs ?? 0,
      trigger:config.trigger ?? {source,filter:config.filter ?? {},coalesceMs:config.coalesceMs ?? 0}}];
  }));
  const newsInputs=await configureNews(host,newsConfig,[...modelNodes,...semanticAliases],signal);
  return {...common,strategyRef:input.strategy_ref,resultRef,programRef:program.ref,programDigest:program.digest,adapterDigest:program.adapterDigest,
    observedBacktest,scenarioVerified:project?.implementation?.programCheck?.status==='observed',instrument,primary,accountCurrency:input.scope?.currency ?? limits.currency,
    quantityUnit,scope:input.scope ?? null,parameters:{...parameters,...input.parameters},sides,feeds,source:primary ? input.source ?? null : null,
    historyBars:input.history_bars ?? 30,timeframe:main ? main.timeframe ?? '1m' : null,
    modelBudget,modelNodes,modelTimeouts:Object.fromEntries(modelNodes.map(k=>[k,manifest.modelNodes[k].timeoutMs])),newsInputs};
}

