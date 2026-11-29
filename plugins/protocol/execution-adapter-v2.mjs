/** Public service declaration shared by the individually packaged native brokers. */
export const contract='sesame.execution-adapter/2';
export const operations=['identity','snapshot','check','submit','modify','cancel','recover','protect','subscribeQuotes'];
const str={type:'string',minLength:1,maxLength:256};
const amount={type:'string',pattern:'^(?:0|[1-9][0-9]{0,17})(?:\\.[0-9]{1,15})?$'};
const object=(properties,required=Object.keys(properties),open=false)=>({type:'object',properties,required,additionalProperties:open});
const anyObject={type:'object',additionalProperties:true};
const identityAccount=object({revision:str,accountId:str,server:str,connectionId:str},['revision'],true);
const binding=object({account:identityAccount,environment:{enum:['demo','testnet','live','paper','unknown']},revision:str,backend:{enum:['mt5','qmt','binance']}},['account','environment','revision']);
const intent=object({symbol:str,side:{enum:['buy','sell']},order_type:{enum:['limit','stop_limit','close']},quantity:amount,price_limit:amount,
  limit_price:amount,stop_price:amount,stop_loss:amount,take_profit:amount,position_id:str,tif:str,reduce_only:{type:'boolean'},reduceOnly:{type:'boolean'}},['symbol','side','order_type','quantity']);
const props={binding,operationId:str,intent,plan_id:str,authorization_id:str,scope_digest:str,reduce_only:{type:'boolean'},observation:anyObject,orderRef:str,expectedVersion:str,
  patch:object({quantity:amount,limit_price:amount,stop_price:amount,stop_loss:amount,take_profit:amount},[])};
const arr={type:'array',items:anyObject};
const nullableBool={type:['boolean','null']}, nullableAmount={anyOf:[amount,{type:'null'}]};
const checkedAction={enum:['submit','modify','cancel','protect']};
const output={
  identity:object({contract:{const:contract},backend:str,account:identityAccount,revision:str,environment:str,accountModel:str,capabilities:anyObject,limits:anyObject}),
  snapshot:object({account:identityAccount,complete:{type:'boolean'},observed_at:{type:'integer'},balances:arr,positions:arr,orders:arr,fills:arr,
    quote:{type:['object','null']},limits:anyObject,gaps:{type:'array',items:str}},undefined,true),
  check:object({ok:nullableBool,check_action:checkedAction,check_basis:{enum:['native','venue_rules','unavailable']},required_margin:nullableAmount,notional:nullableAmount,currency:{type:['string','null']},submission_attempted:{const:false}},undefined,true),
  receipt:object({state:{enum:['rejected','working','partially_filled','filled','cancelled','unknown','modified','protected','expired']},operationId:str,
    submission_attempted:nullableBool,broker_accepted:nullableBool,fills:arr},undefined,true),
};
export function executionV2Surface(backend,op) {
  const name=backend+'_execution_v2_'+op;
  const argumentsForOrder=['check','modify','cancel'].includes(op)?{...props,originalOperationId:str}:props;
  const inputSchema=op==='identity'?object({}):op==='snapshot'?object({binding,symbol:str,...(backend==='mt5'?{position_id:str}:{})},['binding']):
    op==='recover'?object({binding,operationId:str,symbol:str},['binding','operationId']):op==='subscribeQuotes'?
    object({binding,query:anyObject},['binding','query']):object(op==='check'?{...argumentsForOrder,action:checkedAction}:argumentsForOrder,['binding','operationId','intent',
      ...(['submit','modify','cancel','protect'].includes(op)?['plan_id','authorization_id','scope_digest']:[]),
      ...(['modify','cancel'].includes(op)?['orderRef','expectedVersion']:[]),...(op==='modify'?['patch']:[])]);
  return {name,title:name,description:'Bound native broker '+op+' for the unified trading service.',inputSchema,
    outputSchema:output[op]??(op==='subscribeQuotes'?anyObject:output.receipt),annotations:{},
    errors:{internal_error:{message:'The broker operation could not be verified.',recovery:'Read the original operation and binding.'}},
    'x-sesame':{kind:'function',consumers:['host'],execution:'immediate',...(op==='subscribeQuotes'?{transport:'subscription'}:{}),
      ...(backend==='binance'?{configurationRequirements:[{field:'environment',optional:true,reason:'Select production or Spot Testnet; default is testnet.'},
        {field:'api_key',reason:'Binance private account or trading operation.'},{field:'api_secret',reason:'HMAC signing for the selected Binance account.'}]}:{}),
      usage:{purpose:'Read or execute the bound broker '+op+' operation.',inputs:'Supply the native binding and operation-specific fields in the input schema.',
        outputs:'Native evidence and explicit unknown or unavailable outcomes.',prerequisites:['An available and configured broker connection.'],
        limitations:['Trading writes require an exact host-verified grant and an original operation ID.']},
      effects:op==='recover'?['state.read','plugin.state.write']:['identity','snapshot','check','subscribeQuotes'].includes(op)?['state.read']:['external-trading','plugin.state.write'],
      binding:{type:'native',name}}};
}
export function executionV2Service(backend) {
  return {id:'execution-v2',contract,consumer:'host',configSchema:object({}),operations:Object.fromEntries(operations.map(op=>[op,backend+'_execution_v2_'+op]))};
}
export const brokerOperationCollection={name:'execution-v2-operations',schemaVersion:'1',mode:'document',access:'private',schema:anyObject};
