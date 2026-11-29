import { Decimal as D, demand, digest, key, time } from './common.js';
import { readPlanReview, uniqueRefs } from './plan-review.js';
import { readText } from './plan-evidence.js';

export function frozenReview(repo,b,args,now,host) {
  const cutoff=args.as_of==null?now():time(args.as_of);
  demand(Number.isSafeInteger(cutoff) && cutoff>=0 && cutoff<=now(),'INVALID_ARGUMENT','Review cutoff must identify a past or present time');
  const selection=[b.id,args.receipt_id ?? null,args.plan_id ?? null,cutoff];
  if(args.baseline_ref)selection.push(args.baseline_ref);
  const selector=key(...selection);
  const saved=repo.get('review_keys',selector,true);
  if(saved)return {review_ref:saved.review_ref,...repo.get('reviews',saved.review_ref).summary};
  const save=baseline=>repo.transaction(()=>freeze(repo,b,args,cutoff,selector,baseline));
  return args.baseline_ref?readBaseline(host,args.baseline_ref,cutoff).then(save):save(null);
}

async function readBaseline(host,ref,cutoff) {
  const [meta,manifest]=await Promise.all(['metadata','manifest'].map(part=>host.resources.read(ref,{part})));
  demand(meta.ref && digest(meta.ref)===digest(ref) && manifest.kind===ref.kind,'SOURCE_DATA_INVALID','The baseline revision does not match its reference');
  const result=manifest.content, published=time(meta.createdAt);
  const baseline={baseline_ref:ref,comparison:null,gaps:[]};
  if(!Number.isFinite(published) || published>cutoff)return {...baseline,gaps:['baseline_unobserved_by_cutoff']};
  if(ref.kind!=='strategy.result' || meta.producer?.id!=='sesame/backtrader' || result?.status!=='completed' || result.optimizer)
    return {...baseline,gaps:['baseline_has_no_single_run_execution_evidence']};
  const orders=result.data?.find(t=>t.id==='orders')?.ref;
  if(!orders || !manifest.dependencies?.some(dep=>digest(dep)===digest(orders)))
    return {...baseline,gaps:['baseline_order_table_unavailable']};
  const table=await host.resources.read(orders,{part:'manifest'});
  demand(table.kind==='data' && table.content?.format==='json-rows','SOURCE_DATA_INVALID','Baseline orders must be a frozen rows table');
  const rows=JSON.parse(await readText(host,orders,table.content.path,16*1024*1024));
  demand(Array.isArray(rows) && rows.length===table.content.rowCount,'SOURCE_DATA_INVALID','Baseline order count differs from its manifest');
  const executed=new Set();
  for(const row of rows) {
    if(typeof row.orderId!=='string' || typeof row.executedSize!=='string' || !/^-?\d+(\.\d+)?$/.test(row.executedSize))
      return {...baseline,gaps:['baseline_order_evidence_incomplete']};
    if(D.compare(row.executedSize,'0')!==0)executed.add(row.orderId);
  }
  return {...baseline,order_table:orders,program_ref:result.programRef ?? null,filled_orders:executed.size,
    gaps:['baseline_and_execution_windows_independent']};
}

function freeze(repo,b,args,cutoff,selector,baseline) {
  let orderId=null,planId=args.plan_id;
  if (args.receipt_id) {
    const op=repo.get('operations',args.receipt_id);
    demand(op.binding_id === b.id,'FORBIDDEN','Receipt belongs to another binding'); orderId=op.order_ref;
    const source=repo.get('orders',orderId);
    demand(!planId || source.plan_id===planId,'FORBIDDEN','Receipt belongs to another plan');
    planId??=source.plan_id;
  }
  if (args.plan_id) {
    const p=repo.get('plans',args.plan_id);
    demand((p.binding_id ?? p.bindingId) === b.id,'FORBIDDEN','Plan belongs to another binding');
  }
  demand(orderId || args.plan_id,'INVALID_ARGUMENT','Select a receipt or plan to review');
  const saved=repo.get('review_keys',selector,true);
  if (saved) return {review_ref:saved.review_ref,...repo.get('reviews',saved.review_ref).summary};
  const stream=repo.list('audit').filter(e=>e.binding_id === b.id && e.available_at <= cutoff && (!orderId || e.order_ref === orderId || e.parent_order_ref === orderId) && (!args.plan_id || e.plan_id === args.plan_id));
  const orders = new Map(), byFill = new Map(), protections = new Map();
  for (const e of stream) {
    if (e.type === 'order_update') orders.set(e.order_ref,{...orders.get(e.order_ref),...e.payload});
    if (e.type === 'fill' || e.type === 'fill_evidence') {const id=key(e.payload.symbol,e.payload.fill_id);byFill.set(id,{...byFill.get(id),...e.payload,order_ref:e.order_ref});}
    if (e.type === 'protection') protections.set(e.order_ref,e.payload);
  }
  const fees={},slippage={},funding={},nativePnl={},gaps=new Set();
  const fills=[...byFill.values()].map(f=>{
    const o=orders.get(f.order_ref), benchmark=o?.benchmark, contract=o?.contract_size, currency=o?.quote_currency;
    let signed=null;
    if (benchmark && contract && currency) {
      const diff = f.side === 'buy' ? D.sub(f.price,benchmark) : D.sub(benchmark,f.price);
      signed=D.mul(D.mul(diff,f.quantity),contract);
      slippage[currency]=D.add(slippage[currency] ?? '0',signed);
    } else gaps.add('missing_decision_benchmark_or_contract');
    const fee = typeof f.fee === 'object' && f.fee ? f.fee.value ?? f.fee.amount : f.fee, feeCurrency=typeof f.fee === 'object' && f.fee ? f.fee.currency : f.fee_currency;
    if (typeof fee === 'string' && feeCurrency) fees[feeCurrency]=D.add(fees[feeCurrency] ?? '0',fee);
    else gaps.add('fee_or_fee_currency_unknown');
    if(feeCurrency && f.broker_fee!=null)fees[feeCurrency]=D.add(fees[feeCurrency] ?? '0',f.broker_fee);
    if(feeCurrency && f.swap!=null)funding[feeCurrency]=D.add(funding[feeCurrency] ?? '0',f.swap);
    if(feeCurrency && f.realized_pnl!=null)nativePnl[feeCurrency]=D.add(nativePnl[feeCurrency] ?? '0',f.realized_pnl);
    return {...f,benchmark_price:benchmark ?? null,slippage_cost:signed,slippage_currency:currency ?? null};
  });
  const positions=new Map(),realized={};
  for(const f of fills) {
    const o=orders.get(f.order_ref);
    if(!f.position_id || !o?.quote_currency || !o.contract_size) continue;
    const id=key(f.position_id,f.symbol,o.quote_currency,o.contract_size), p=positions.get(id) ?? {qty:'0',cash:'0',currency:o.quote_currency,hasBuy:false,hasSell:false};
    const cost=D.mul(D.mul(f.price,f.quantity),o.contract_size),buy=f.side==='buy';
    p.qty=buy?D.add(p.qty,f.quantity):D.sub(p.qty,f.quantity);p.cash=buy?D.sub(p.cash,cost):D.add(p.cash,cost);
    if(buy)p.hasBuy=true;else p.hasSell=true;positions.set(id,p);
  }
  for(const p of positions.values()) if(p.qty==='0' && p.hasBuy && p.hasSell) realized[p.currency]=D.add(realized[p.currency] ?? '0',p.cash);
  const plan=readPlanReview(repo,planId,cutoff);
  if (args.receipt_id && !stream.length) gaps.add('no_order_evidence_available_by_cutoff');
  if (args.plan_id && !plan.plan) gaps.add('plan_unobserved_by_cutoff');
  if ([...orders.values()].some(o=>['prepared','submitting','unknown','working','partially_filled'].includes(o.order_state ?? o.state))) gaps.add('open_or_unreconciled_order');
  if ([...protections.values()].some(p=>!['closed','confirmed','software_armed'].includes(p?.state))) gaps.add('protection_unresolved');
  const decisionRefs=uniqueRefs([...orders.values()].map(o=>o.decision_ref).concat(plan.decisions.flatMap(d=>[d.request_ref,d.evidence_ref]))),
    strategyRefs=uniqueRefs([...orders.values()].map(o=>o.strategy_ref).concat(plan.plan?.strategy_ref,plan.operations.map(o=>o.strategy_ref)));
  const signals=plan.events.filter(e=>['timer','quote','bar_closed','semantic_event','data_update','manual_exit'].includes(e.type));
  const attributionGaps=[];
  if(!signals.length)attributionGaps.push('no_recorded_signal_events');
  const counterfactual=baseline ?? {baseline_ref:null,comparison:null,gaps:['baseline_not_supplied']};
  if(baseline?.filled_orders!=null){
    const actual=new Set(fills.map(f=>f.order_ref)).size;
    counterfactual.comparison={metric:'orders_with_fills',actual,baseline:baseline.filled_orders,difference:actual-baseline.filled_orders};
  }
  const eventOperations=new Map();
  for(const op of plan.operations) {
    if(!op.event_id)continue;
    const id=key(op.epoch,op.event_id);
    if(!eventOperations.has(id))eventOperations.set(id,[]);
    eventOperations.get(id).push(op.operation_id);
  }
  const operationIds=e=>eventOperations.get(key(e.epoch,e.event_id)) ?? [];
  const attribution={signal_events:signals.map(e=>({event_id:e.event_id,epoch:e.epoch,type:e.type,state:e.state,available_at:e.available_at,
    ...(e.source_ref?{source_ref:e.source_ref}:{}),...(e.trigger_refs?.length?{trigger_refs:e.trigger_refs}:{}),
    operation_ids:operationIds(e)})),
    model_decisions:plan.decisions.map(d=>({...d,operation_ids:d.event_id?operationIds(d):[]})),
    execution_slippage:{by_currency:slippage,missing_benchmarks:fills.filter(f=>f.slippage_cost==null).length},
    fees:{by_currency:fees,complete:!gaps.has('fee_or_fee_currency_unknown')},counterfactual,gaps:attributionGaps};
  const value={binding_id:b.id,plan_id:planId ?? null,receipt_id:args.receipt_id ?? null,as_of:new Date(cutoff).toISOString(),orders:[...orders].map(([order_ref,o])=>({order_ref,...o})),fills,fees_by_currency:fees,slippage_cost_by_currency:slippage,protections:[...protections].map(([order_ref,p])=>({order_ref,...p})),
    strategy_refs:strategyRefs,backtest_refs:uniqueRefs([plan.plan?.backtest_ref,...plan.operations.map(o=>o.backtest_ref)]),
    program_refs:uniqueRefs([plan.plan?.program_ref,...plan.events.map(e=>e.evidence?.programRef)]),decision_refs:decisionRefs,
    plan_snapshot:plan.plan,plan_events:plan.events,model_decisions:plan.decisions,plan_operations:plan.operations,preflights:plan.preflights,
    verification:plan.plan?.verification ?? null,attribution,gaps:[...gaps],last_evidence_sequence:stream.at(-1)?.seq ?? null};
  value.closed_position_gross_pnl_by_currency=realized;
  value.broker_reported_pnl_by_currency=nativePnl;value.swap_by_currency=funding;
  const id='review-'+key(value);
  if (!repo.get('reviews',id,true)) repo.put('reviews',{id,summary:value,input_digest:digest(value)});
  repo.put('review_keys',{id:selector,review_ref:id});
  return {review_ref:id,...value};
}

