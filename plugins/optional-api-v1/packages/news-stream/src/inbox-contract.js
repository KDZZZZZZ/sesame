const obj = (properties, required = Object.keys(properties)) => ({type:'object',properties,required,additionalProperties:false});
const arr = (items, minItems = 0, maxItems) => ({type:'array',items,minItems,...(maxItems ? {maxItems} : {})});
const id = {type:'string',minLength:1,maxLength:512};
const natural = {type:'integer',minimum:0};
const nullable = schema => ({anyOf:[schema,{type:'null'}]});
const channel = obj({id,revision:{type:'integer',minimum:1}});
const channels = arr(channel,1,256);
const position = obj({streamId:id,epoch:id,seq:{type:'string',pattern:'^(0|[1-9][0-9]*)$'}});
const filter = obj({instruments:arr(obj({namespace:id,id}),0,256),topics:arr(id,0,256),countries:arr(id,0,256),
  publisherIds:arr(id,0,256),kinds:arr(id,0,256),changeKinds:arr(id,0,256),classificationLabels:arr(id,0,256),ingestModes:arr({enum:['live','backfill']},0,2)},[]);
const branch = (action, props = {}, required = []) => obj({action:{const:action},consumer_id:id,...props},['action','consumer_id',...required]);
export const inboxInput = {type:'object',oneOf:[
  branch('subscribe',{subscription_id:id,channel_refs:channels,filter,priority:{type:'integer',minimum:-1000,maximum:1000},
    coalesce_ms:{type:'integer',minimum:0,maximum:86400000},max_age_ms:{type:'integer',minimum:1,maximum:31536000000},
    start:{enum:['now','retained']}},['subscription_id','channel_refs']),
  branch('read',{limit:{type:'integer',minimum:1,maximum:200}}),
  branch('ack',{delivery_ids:{...arr(id,1,200),uniqueItems:true},result_id:id},['delivery_ids','result_id']),
  branch('unsubscribe',{subscription_id:id},['subscription_id']),branch('status',{after_seq:position.properties.seq,limit:{type:'integer',minimum:1,maximum:200}})
]};
const item = obj({deliveryId:id,sourceId:id,eventId:id,revision:natural,availableAt:natural,journalPosition:position,
  channelRefs:channels,subscriptionIds:arr(id,1,64),priority:{type:'integer'}});
const gap = obj({kind:{enum:['collection','retention']},subscriptionId:id,source:id,state:id,startAt:natural,endAt:natural,
  startSeq:id,endSeq:id},['kind','subscriptionId','state']);
const summary = obj({subscriptionId:id,active:{type:'boolean'},through:position,settledThrough:position,channelRefs:channels,openedAt:natural});
const historyItem=obj({deliveryId:id,seq:position.properties.seq,state:{enum:['outstanding','acknowledged','expired']},resultId:nullable(id)});
const counts = obj({acknowledged:natural,outstanding:natural,expired:natural});
const data = obj({consumerId:id,subscriptions:arr(summary),items:arr(item,0,200),counts,catchingUp:{type:'boolean'},coverage:{enum:['unknown','no_reported_gaps','gaps_reported']},
  gaps:arr(gap),moreGaps:{type:'boolean'},history:arr(historyItem,0,200),nextAfterSeq:nullable(position.properties.seq),
  acknowledged:arr(id),resultId:id},['consumerId','subscriptions','counts','catchingUp','coverage','gaps','moreGaps']);
const error = obj({code:id,message:{type:'string'},retryable:{type:'boolean'},fieldErrors:arr({type:'object'}),nextAction:{type:'null'},evidenceRefs:arr({type:'object'})});
export const inboxOutput = obj({status:{enum:['ok','blocked']},action:id,observedAt:natural,data:nullable(data),errors:arr(error)});
