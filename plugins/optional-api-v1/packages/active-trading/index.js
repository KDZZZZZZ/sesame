import { capability } from '@sesame/plugin-sdk/capabilities';
import { createService } from './lib/service.js';
import { planCapabilities } from './lib/plan-runtime.js';
import { startMonitor, stopMonitor, runMonitor } from './lib/account-monitor.js';
import { closeRecords } from './lib/ledger.js';

export function createCapabilities(host) {
  let service;
  const use=()=> service ??= createService(host);
  const plans=(id,input,signal,execution)=>planCapabilities(host,use())[id](input,{signal,execution});
  return [
    capability('trade_bind',(i,s)=>use().bind(i,s)),
    capability('trade_account',(i,s)=>use().account(i,s)),
    capability('trade_plan',(i,s,e)=>plans('trade_plan',i,s,e)),
    capability('trade_event',(i,s,e)=>plans('trade_event',i,s,e)),
    capability('trade_status',(i,s)=>use().status(i,s)),
    capability('trade_review',i=>use().review(i)),
    capability('active_plan_activate',async(i,s,e)=>{const value=await plans('active_plan_activate',i,s,e);startMonitor(host,use());return value;}),
    capability('active_plan_dispose',async(i,s,e)=>{await stopMonitor(host);try {return await plans('active_plan_dispose',i,s,e);}finally {closeRecords(host);service=undefined;}}),
    capability('active_plan_run',(i,s,e)=>plans('active_plan_run',i,s,e)),
    capability('active_account_maintain',(i,s,e)=>runMonitor(host,use(),i,s,e)),
  ];
}

