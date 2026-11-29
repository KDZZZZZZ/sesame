import { capability } from '@sesame/plugin-sdk/capabilities';
export function createCapabilities(host, mt5) {
  const view = row => ({ ...row, run_record: mt5.runObserver?.reference('deployment', row.id) ?? null });
  return [capability('mt5_deployment', async args => {
    if(args.action==='mount') throw Object.assign(new Error('新的账户策略通过 sesame/active-trading 的 trade_plan 运行。'),{code:'TRADING_ENTRY_RETIRED',details:{submission_attempted:false}});
    const service = mt5.deployments;
    if (args.action === 'list') return { items: service.list().map(view), candidates: service.candidates(), preparations: service.preparations() };
    if (args.action === 'check') return { ...await service.check(args.pass_id), run_record: mt5.runObserver?.reference('tester', args.pass_id) ?? null };
    if(args.action==='stop') return view(await service.stop(args.deployment_id));
    throw Object.assign(new Error('Unknown deployment action.'),{code:'INVALID_ARGUMENT'});
  })];
}
