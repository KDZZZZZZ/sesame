import { digest, time } from './common.js';

// Store only facts used in a review. Runtime checkpoints, prompts, raw account
// identities and grant handles must never become part of a user-facing review.
function fields(source, names) {
  return Object.fromEntries(names.filter(name => source?.[name] !== undefined).map(name => [name, source[name]]));
}

export function planVerification(p) {
  return {syntax_checked:Boolean(p.spec),scenario_verified:Boolean(p.spec?.scenarioVerified),
    backtested:Boolean(p.spec?.observedBacktest),shadow_checked:Boolean(p.shadowChecked)};
}

function receiptSummary(receipt) {
  if (!receipt) return null;
  const observation=fields(receipt.observation,['symbol','at','observed_at','as_of','retcode','native_check_retcode','code']);
  return {...fields(receipt,['state','preflight_ok','check_action','check_basis','native_ok','native_code','native_check_retcode','notional','currency','required_margin',
    'risk_code','gaps','submission_attempted','broker_accepted','operation_id','order_ref','order_version','broker_order_version','receipt_id']),
    native_check_retcode:receipt.native_check_retcode ?? receipt.retcode ?? observation.native_check_retcode ?? observation.retcode ?? null,
    observation};
}

function modelResult(payload) {
  if (!payload) return null;
  return {...fields(payload,['requestKey','status','choice','availableAt','expiresAt','code']),
    ...fields(payload.observation,['requestRef','evidenceRef','node','newsError'])};
}

export function planReviewRows(collection, value) {
  if (collection==='plans') {
    const s=value.spec ?? {};
    const rows=[['plan',value.id,{plan_id:value.id,revision:value.revision,epoch:value.epoch,state:value.state,
      mode:s.mode ?? null,created_at:value.createdAt ?? null,start_at:s.startAt ?? null,expires_at:s.expiresAt ?? null,
      verification:planVerification(value),...(s.rule?{rule:s.rule}:{}),
      strategy_ref:s.strategyRef ?? null,backtest_ref:s.resultRef ?? null,backtest_verified:s.observedBacktest ?? null,
      program_ref:s.programRef ?? null,program_digest:s.programDigest ?? null,adapter_digest:s.adapterDigest ?? null,
      instrument:s.instrument?.instrumentId ?? null,parameters:s.parameters ?? null,model_budget:s.modelBudget ?? null}]];
    for (const r of value.pendingModelRequests ?? []) {
      rows.push(['request',JSON.stringify([value.epoch,r.requestKey]),{epoch:value.epoch,...fields(r,['requestKey','node','requestRef','asOf','deadline'])}]);
    }
    for (const [requestKey,job] of Object.entries(value.cursor?.modelJobs ?? {})) {
      rows.push(['job',JSON.stringify([value.epoch,requestKey]),{epoch:value.epoch,requestKey,...fields(job,['node','status','code','queueReason','deadline','availableAt','expiresAt','nextAttemptAt'])}]);
    }
    return rows;
  }
  if (collection==='plan_events') {
    const type=value.kind ?? value.type;
    return [['event',value.id,{event_id:value.eventId ?? value.event_id ?? value.id,epoch:value.epoch,type,
      event_at:value.at ?? null,state:value.state ?? 'queued',code:value.code ?? null,attempts:value.attempts ?? 0,
      ...(type==='semantic_event'?{source_ref:value.payload?.sourceRef ?? null,trigger_refs:value.payload?.triggerRefs ?? []}:{}),
      processed_at:value.processed_at ?? null,retry_at:value.retry_at ?? null,evidence:value.evidence ?? null,
      model:type==='model_result'?modelResult(value.payload):null,decision_ref:value.decision_ref ?? value.decisionRef ?? null,
      result_ref:value.result_ref ?? value.resultRef ?? null}]];
  }
  if (collection==='plan_operations') {
    const intent=fields(value.intent,['kind','intentId','programDigest','symbol','side','quantity','quantityUnit','orderType','price','priceLimit','stopLoss','takeProfit','reduceOnly']);
    return [['operation',value.id,{operation_id:value.id,event_id:value.event ?? null,epoch:value.epoch,
      state:value.state,code:value.code ?? null,expires_at:value.expiresAt ?? null,intent,receipt:receiptSummary(value.receipt)}]];
  }
  return [];
}

export function installPlanReviewHistory(db, now) {
  db.exec('CREATE TABLE IF NOT EXISTS plan_review_history (seq INTEGER PRIMARY KEY, plan_id TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL, observed_at INTEGER NOT NULL, value TEXT NOT NULL); CREATE INDEX IF NOT EXISTS plan_review_lookup ON plan_review_history(plan_id,kind,entity_id,observed_at,seq)');
  const prior=db.prepare('SELECT value FROM plan_review_history WHERE plan_id=? AND kind=? AND entity_id=? ORDER BY seq DESC LIMIT 1');
  const sourcePlan=db.prepare("SELECT value FROM records WHERE collection='plans' AND id=?");
  const append=db.prepare('INSERT INTO plan_review_history(plan_id,kind,entity_id,observed_at,value) VALUES(?,?,?,?,?)');
  function record(collection,value) {
    const planId=collection==='plans'?value.id:value.plan_id;
    for (const [kind,id,row] of planReviewRows(collection,value)) {
      const previous=prior.get(planId,kind,id)?.value;
      if (kind==='operation') {
        const earlier=previous?JSON.parse(previous):null;
        const plan=earlier?null:JSON.parse(sourcePlan.get(planId)?.value ?? 'null');
        Object.assign(row,earlier ? fields(earlier,['mode','plan_revision','strategy_ref','backtest_ref']) :
          {mode:plan?.spec?.mode ?? null,plan_revision:plan?.revision ?? null,strategy_ref:plan?.spec?.strategyRef ?? null,backtest_ref:plan?.spec?.resultRef ?? null});
      }
      const json=JSON.stringify(row);
      if (previous!==json) append.run(planId,kind,id,now(),json);
    }
  }
  // Older stores have current rows without a reliable write time. Their first
  // local observation is migration time. Never backdate those results.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM records WHERE collection='meta' AND id='plan_review_history_v1'").get()) {
      for (const r of db.prepare("SELECT collection,value FROM records WHERE collection IN ('plans','plan_events','plan_operations')").iterate()) record(r.collection,JSON.parse(r.value));
      db.prepare("INSERT INTO records VALUES('meta','plan_review_history_v1',?)").run(JSON.stringify({id:'plan_review_history_v1',at:now()}));
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK');throw error; }
  const snapshot=db.prepare(`WITH visible AS (SELECT seq,kind,value,observed_at,
    min(observed_at) OVER (PARTITION BY kind,entity_id) AS first_seen,
    row_number() OVER (PARTITION BY kind,entity_id ORDER BY seq DESC) AS rank
    FROM plan_review_history WHERE plan_id=? AND observed_at<=?)
    SELECT kind,value,observed_at,first_seen FROM visible WHERE rank=1 ORDER BY first_seen,seq`);
  return {record,read:(planId,cutoff)=>snapshot.all(planId,cutoff).map(r=>({kind:r.kind,...JSON.parse(r.value),available_at:r.first_seen,updated_at:r.observed_at}))};
}

export function uniqueRefs(items) {
  return [...new Map(items.filter(Boolean).map(ref=>[digest(ref),ref])).values()];
}

export function readPlanReview(repo,planId,cutoff) {
  const rows=planId?repo.planReview(planId,cutoff):[];
  const plan=rows.find(r=>r.kind==='plan') ?? null;
  const events=rows.filter(r=>r.kind==='event' && !(time(r.event_at)>cutoff));
  const operations=rows.filter(r=>r.kind==='operation');
  const decisions=new Map();
  function merge(epoch,key,values) {
    if (!key) return;
    const id=JSON.stringify([epoch,key]);
    decisions.set(id,{...decisions.get(id),epoch,request_key:key,...values});
  }
  for (const r of rows.filter(r=>r.kind==='request')) {
    merge(r.epoch,r.requestKey,{node:r.node,request_ref:r.requestRef ?? null,requested_at:r.available_at,decision_as_of:r.asOf ?? null,deadline:r.deadline ?? null,status:'requested'});
  }
  for (const r of rows.filter(r=>r.kind==='job')) {
    if (time(r.availableAt)>cutoff) continue;
    merge(r.epoch,r.requestKey,{status:r.status,code:r.code ?? null,queue_reason:r.queueReason ?? null,last_observed_at:r.updated_at});
  }
  for (const e of events.filter(e=>e.type==='model_result')) {
    const model={...e.model, ...Object.fromEntries(Object.entries(e.evidence?.model ?? {}).filter(([,v])=>v!=null))};
    if (time(model.availableAt)>cutoff) { e.evidence=null;e.model=null;continue; }
    merge(e.epoch,model.requestKey ?? e.event_id?.replace(/^model:/,''),{...fields(model,['status','choice','node']),
      ...(model.requestRef ? {request_ref:model.requestRef}:{}),evidence_ref:model.evidenceRef ?? null,available_at:model.availableAt ?? e.available_at,
      expires_at:model.expiresAt ?? null,event_id:e.event_id,event_state:e.state,recorded_at:e.available_at});
  }
  const preflights=operations.filter(op=>op.mode==='shadow' || op.receipt?.native_ok!=null).map(op=>({
    operation_id:op.operation_id,event_id:op.event_id,state:op.receipt?.state ?? op.state,operation_state:op.state,
    prepared_at:op.available_at,observed_at:op.updated_at,native_ok:op.receipt?.native_ok ?? null,
    preflight_ok:op.receipt?.preflight_ok ?? op.receipt?.native_ok ?? null,check_action:op.receipt?.check_action ?? null,check_basis:op.receipt?.check_basis ?? null,
    native_check_retcode:op.receipt?.native_check_retcode ?? null,native_code:op.receipt?.native_code ?? null,
    risk_blocks:op.receipt?.state==='risk_blocked' ? op.receipt.gaps ?? [] : [],gaps:op.receipt?.gaps ?? (op.code?[op.code]:[]),submission_attempted:op.receipt?.submission_attempted ?? null,
    notional:op.receipt?.notional ?? null,currency:op.receipt?.currency ?? null,observation:op.receipt?.observation ?? null}));
  return {plan,events,operations,decisions:[...decisions.values()],preflights};
}
