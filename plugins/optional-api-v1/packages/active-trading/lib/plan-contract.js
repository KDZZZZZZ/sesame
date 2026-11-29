const id={type:'string',minLength:1,maxLength:160};
const decimal={type:'string',pattern:'^(0|[1-9][0-9]*)(\\.[0-9]+)?$',maxLength:40};
const currency={type:'string',pattern:'^[A-Z0-9]{2,12}$'};
const open={type:'object',additionalProperties:true}, when={type:'string',format:'date-time'};
const obj=(props,required=[])=>({type:'object',properties:props,required,additionalProperties:false});
const ref=obj({id,revision:id,digest:{type:'string',pattern:'^sha256:[a-f0-9]{64}$'},kind:id,schemaVersion:id},['id','revision','digest','kind','schemaVersion']);
const branch=(action,props,required=[])=>obj({action:{const:action},...props},['action',...required]);
const price=obj({value:decimal,currency},['value','currency']);
const qty=obj({value:decimal,unit:{enum:['lot','share','base_asset']}},['value','unit']);
const rule=obj({
  kind:{const:'limit_order'},
  symbol:id,
  side:{enum:['buy','sell']},
  quantity:qty,
  limit_price:price,
  stop_loss:price,
  take_profit:price,
  tif:id,
},['kind','symbol','side','quantity','limit_price']);
const scope=obj({
  symbols:{type:'array',items:id,minItems:1,maxItems:32},
  sides:{type:'array',items:{enum:['buy','sell']},minItems:1,maxItems:2},
  actions:{type:'array',items:{enum:['submit','modify','cancel','protect']},minItems:1,maxItems:4},
  max_entries:{type:'integer',minimum:1,maximum:10000},
  max_quantity:decimal,
  max_notional:decimal,
  max_cumulative_notional:decimal,
  currency,
  expires_at:{type:'integer',minimum:1},
  protection:{enum:['none','native','software_managed']},
  max_slippage_bps:{type:'integer',minimum:0,maximum:1000},
});
const entry={plan_id:id,expected_revision:{type:'integer',minimum:1},operation_id:id};
const config={
  strategy_ref:ref,
  rule,
  result_ref:ref,
  start_at:when,
  expires_at:when,
  mode:{enum:['shadow','authorized']},
  scope,
  source:open,
  instrument:open,
  program_inputs:open,
  parameters:open,
  feeds:open,
  news_inputs:open,
  timer_interval_ms:{type:'integer',minimum:100,maximum:86400000},
  poll_ms:{type:'integer',minimum:250,maximum:86400000},
  history_bars:{type:'integer',minimum:1,maximum:5000},
  max_model_requests:{type:'integer',minimum:0,maximum:10000},
};
const withSource=props=>({
  type:'object',
  properties:props,
  required:['action',...Object.keys(props).filter(k=>['binding_id','binding_revision','operation_id','plan_id','expected_revision'].includes(k))],
  oneOf:[{required:['strategy_ref']},{required:['rule']}],
  additionalProperties:false,
});
export const planInput={type:'object',oneOf:[
  withSource({action:{const:'create'},binding_id:id,binding_revision:{type:'integer',minimum:1},operation_id:id,...config}),
  branch('get',{plan_id:id},['plan_id']),
  branch('list',{binding_id:id},['binding_id']),
  branch('validate',{plan_id:id,expected_revision:{type:'integer',minimum:1}},['plan_id','expected_revision']),
  ...['activate','resume','pause'].map(action=>branch(action,entry,Object.keys(entry))),
  ...['stop','cancel'].map(action=>branch(action,{...entry,cancel_open_orders:{type:'boolean'}},Object.keys(entry))),
  withSource({action:{const:'update'},...entry,...config}),
  branch('retry_event',{...entry,event_id:id},[...Object.keys(entry),'event_id']),
]};
export const eventInput={type:'object',oneOf:[
  obj({...entry,event_id:id,kind:{const:'semantic_event'},source_ref:ref,occurred_at:when,payload:open},[...Object.keys(entry),'event_id','source_ref','occurred_at','payload']),
  obj({...entry,event_id:id,kind:{const:'manual_exit'},limit_price:price,quantity:qty,position_id:id},[...Object.keys(entry),'event_id','kind','limit_price']),
]};
