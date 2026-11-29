import { randomUUID } from 'node:crypto';
import { capability } from './execution.js';
import { subscription } from './source-stream.js';
export function sourceCapabilities(host,getService){const definitions=[];for(const [kind,methods]of Object.entries({market:['searchInstruments','describeInstrument','queryBars','subscribeBars','subscribeQuotes'],account:['listAccounts','snapshot','queryPositions','queryOrders','queryFills']})) {
 definitions.push(capability(kind+'_bind',async({binding},signal)=>{const bindingId=randomUUID();return{...await getService()[kind].bind(binding,{bindingId,signal}),bindingId};}),capability(kind+'_unbind',async({binding})=>{await getService()[kind].unbind({bindingId:binding.bindingId});return{closed:true};}));
 for(const method of methods)definitions.push(capability(kind+'_'+method,async({binding,query,page},signal)=>{
   const result=await getService()[kind][method]({...query,...(page?{page}:{})},{bindingId:binding.bindingId,signal});
   if(method.startsWith('subscribe'))return subscription(result,signal);
   if(method==='queryBars'){const {page,...metadata}=result.data;return{items:page.items,...(page.nextCursor?{nextCursor:page.nextCursor}:{}),metadata:{...metadata,snapshotId:page.snapshotId,consistency:page.consistency,meta:result.meta,connection:binding.connection}};}
   const {data,meta,coverage,nativeCoverage}=result;
   return{items:Array.isArray(data.items)?data.items:[data],...(data.nextCursor?{nextCursor:data.nextCursor}:{}),
     metadata:{...(data.snapshotId?{snapshotId:data.snapshotId,consistency:data.consistency}:{}),...(coverage?{coverage}:{}),...(nativeCoverage?{nativeCoverage}:{}),meta,connection:binding.connection}};
 }));
}return definitions;}
