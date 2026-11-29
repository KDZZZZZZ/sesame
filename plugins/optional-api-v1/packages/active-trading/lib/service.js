import { records } from './ledger.js';
import { bindings } from './bindings.js';
import { orderService } from './order-service.js';
import { publicOrder, receipt, ledgerEvents } from './reconcile.js';
import { frozenReview } from './review.js';
import { demand, identifier } from './common.js';

export function createService(host, now=Date.now) {
  const repository=records(host,now), api=bindings(host,repository,now);
  const svc=orderService(host,api,repository,now);
  async function status(args,signal) {
    const b=api.binding(args.binding_id);
    const auto_trading=await host.tradingGrants?.policy?.();
    const plan=args.plan_id && repository.get('plans',identifier(args.plan_id,'plan_id'));
    if (plan) demand((plan.binding_id ?? plan.bindingId) === b.id,'FORBIDDEN','Plan is outside the binding');
    if (!args.receipt_id && !args.order_ref && !args.operation_id) {
      if (args.reconcile) await svc.maintain(b.id,undefined,signal);
      const orders=repository.list('orders').filter(o=>o.binding_id === b.id && (!plan || o.plan_id === plan.id))
        .map(o=>({...publicOrder(o),protection:svc.protection.status(o.id)}));
      return {binding_id:b.id,auto_trading,orders,...(plan?{plan_id:plan.id,revision:plan.revision,epoch:plan.epoch,state:plan.state}:{})};
    }
    let op;
    if (args.operation_id) op=svc.resolveOp(b,identifier(args.operation_id,'operation_id'));
    else if (args.receipt_id) op=repository.get('operations',identifier(args.receipt_id,'receipt_id'),true);
    else if (args.order_ref) { const o=svc.targetOrder(b,args.order_ref); op=svc.resolveOp(b,o.submitted_id); }
    demand(op && op.binding_id === b.id,'NOT_FOUND','An original operation, receipt, order or plan is required');
    const o=repository.get('orders',op.order_ref);
    demand(!plan || o.plan_id === plan.id,'NOT_FOUND','Order belongs to another plan');
    if (args.reconcile) return {...await svc.reconcile(b,op,signal),auto_trading};
    return {...receipt(op,o),protection:svc.protection.status(o.id),auto_trading};
  }
  return {repository,now,binding:api.binding,bind:api.bind,account:api.account,subscribeQuotes:api.subscribeQuotes,
    order:svc.order,manualExit:svc.manualExit,check:svc.check,status,maintain:svc.maintain,
    events:(id,planId,after,limit)=>ledgerEvents(repository,api.binding(id),planId,after,limit),
    review:(args)=>frozenReview(repository,api.binding(args.binding_id),args,now,host)};
}

