import { check, digest } from '@sesame/plugin-sdk/protocol';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { Decimal } from '@sesame/plugin-sdk/decimal';
import { publishRecord } from './plan-evidence.js';
import { captureFeed, periodMinutes, readMarketBars, readQuote, sideInput } from './plan-inputs.js';
import { freezeNews, newsLeases, recheckNews } from './plan-news.js';

const iso = time => new Date(time).toISOString();
const activeJob = new Set(['queued', 'running', 'retrying']);
const terminalJob = new Set(['completed', 'failed', 'cancelled', 'canceled', 'superseded', 'expired', 'invalidated', 'timed_out', 'rate_limited', 'interrupted', 'unknown']);
const queueReasons = new Set(['rpm', 'pacing', 'cooldown', 'retry', 'capacity']);
const rateLimited = code => code === 'MODEL_RATE_LIMITED' || code === 'RATE_LIMITED';
const newsPreparationErrors = new Set(['MODEL_INPUT_BUDGET', 'CONTENT_UNAVAILABLE', 'PERMISSION_DENIED', 'FORBIDDEN',
  'CAPABILITY_FORBIDDEN', 'CAPABILITY_CHANGED', 'CAPABILITY_DISABLED', 'BINDING_INVALIDATED', 'INVALID_BINDING', 'RETENTION_CONFLICT']);
const newsFailureStatus = policy => policy === 'skip' ? 'skipped' : policy === 'expire' ? 'expired' : 'failed';
const safeCode = code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null;
const sideEventKind = kind => kind === 'semantic_events' ? 'semantic_event' : 'data_update';
const quoteUsable = (snapshot, at) => snapshot?.quote && snapshot.at <= at && snapshot.quote.sourceTimeMs <= at && at - snapshot.quote.sourceTimeMs <= 5000;
const shortError = error => ({ code: String(error?.code ?? 'SOURCE_UNAVAILABLE'), message: String(error?.message ?? error).slice(0, 360) });

const quoteEvent = snapshot => {
  const {sourceTimeMs,bid,ask} = snapshot.quote;
  return {id:'quote:'+digest([sourceTimeMs,bid,ask]),kind:'quote',at:snapshot.at,payload:{observation:{snapshot}}};
};
function advances(quote, prior) {
  return !prior || quote.sourceTimeMs > prior.sourceTimeMs || (quote.sourceTimeMs === prior.sourceTimeMs &&
    (quote.bid !== prior.bid || quote.ask !== prior.ask));
}

function quoteStream(services) {
  const lifetime = new AbortController();
  let subscription, closing, reading, latest, account, healthyThrough = 0, failure;
  const closeSubscription=()=>subscription && (closing ??= Promise.resolve().then(()=>subscription.close()));
  async function consume(plan, signal, deliver) {
    const instrument = plan.spec.instrument;
    try {
      subscription = await services.subscribeQuotes(plan.bindingId, {instruments:[instrument]}, signal);
      signal.throwIfAborted();
      for await (const frame of subscription.events) {
        signal.throwIfAborted();
        if (frame.type === 'stream.gap') throw Object.assign(new Error('Broker requested a fresh quote snapshot'),{code:'GAP_DETECTED'});
        const rows = frame.type === 'snapshot' ? frame.snapshot?.quotes : frame.type === 'quotes.upsert' ? frame.payload?.quotes : [];
        for (const row of rows ?? []) {
          const symbol = row.instrument?.instrumentId ?? row.symbol;
          if (symbol !== instrument.instrumentId || (instrument.sourceId && row.instrument?.sourceId !== instrument.sourceId)) continue;
          const value = field => typeof field === 'string' ? field : field?.status === 'value' ? field.value : null;
          const bid=value(row.bid), ask=value(row.ask), at=Date.now();
          const sourceTimeMs=row.time?.basis==='utc' ? row.time.unixMs : row.sourceTimeMs;
          if (!Number.isSafeInteger(sourceTimeMs) || sourceTimeMs>at || at-sourceTimeMs>5000 ||
            ![bid,ask].every(v=>typeof v==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) ||
            Decimal.compare(bid,'0')<=0 || Decimal.compare(ask,bid)<0) continue;
          const quote={symbol,bid,ask,sourceTimeMs,observedAt:iso(at)};
          healthyThrough=sourceTimeMs+5000;
          if (!advances(quote,latest)) continue;
          const quoteSnapshot={at,quote,account:account ?? null};
          deliver({events:[quoteEvent(quoteSnapshot)],quoteSnapshot});
          latest=quote;
        }
      }
    } catch (error) {
      if (!signal.aborted) failure=shortError(error);
    } finally {
      healthyThrough=0;
      await closeSubscription();
    }
  }
  return {
    start(plan, signal, deliver) {
      if (reading || !services?.subscribeQuotes) return;
      const snapshot=plan.cursor?.snapshot ?? plan.checkpoint?.snapshot ?? plan.spec.seed?.snapshot;
      latest=snapshot?.quote;
      account=snapshot?.account;
      reading=consume(plan,AbortSignal.any([lifetime.signal,signal]),deliver);
      reading.catch(()=>{});
    },
    record(snapshot) {
      account=snapshot.account;
      if (latest && !advances(snapshot.quote,latest)) return false;
      latest=snapshot.quote;
      return true;
    },
    healthy: at => at < healthyThrough,
    error: () => failure,
    async close() {
      lifetime.abort();
      await closeSubscription();
      await reading;
    },
  };
}

function nextModelCheck(now, deadline, count, nextAttemptAt) {
  const backoff = Math.min(8000, 1000 * 2 ** Math.min(3, count - 1));
  return Math.min(deadline, nextAttemptAt > now ? nextAttemptAt : now + backoff);
}

async function observeModel(host, request, observation, signal, newsPolicy) {
  let job;
  const remaining=observation.deadline-Date.now();
  const querySignal=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(8000,remaining)))]);
  let onAbort;
  try {
    if(remaining<=0)throw Object.assign(new Error('Model deadline reached'),{code:'TIMEOUT'});
    const interrupted=new Promise((_,reject)=>{onAbort=()=>reject(querySignal.reason);querySignal.addEventListener('abort',onAbort,{once:true});});
    querySignal.throwIfAborted();
    job = await Promise.race([interrupted,invokeValue(host, 'sesame/strategy-authoring#strategy_decision', { action: 'live_choice', request_ref: request.requestRef }, { signal:querySignal })]);
    check(job.requestKey === request.requestKey && (!observation.jobId || job.jobId === observation.jobId)
      && (activeJob.has(job.status) || terminalJob.has(job.status)), 'Unrelated or invalid decision receipt', 'SOURCE_DATA_INVALID');
  } catch (error) {
    signal.throwIfAborted();
    const code = safeCode(error?.code) ?? 'MODEL_UNAVAILABLE';
    const transient = ['RESOURCE_EXHAUSTED', 'SOURCE_UNAVAILABLE', 'DEPENDENCY_UNAVAILABLE', 'UNAVAILABLE', 'MODEL_UNAVAILABLE', 'TIMEOUT'].includes(code);
    job = { status: rateLimited(code) ? 'rate_limited' : transient ? 'queued' : 'failed', code,
      ...(code==='MODEL_INPUT_BUDGET' ? {budget:error.details?.statistics ?? error.statistics ?? null} : {}),
      queueReason: code === 'RESOURCE_EXHAUSTED' ? 'capacity' : null };
  } finally {
    if(onAbort)querySignal.removeEventListener('abort',onAbort);
  }
  const at = Date.now(), output = job.output, available = output?.availableAt?.unixMs, expiry = output?.expiresAt?.unixMs;
  const deadline = Math.min(observation.deadline, Number.isSafeInteger(job.deadlineAt) ? job.deadlineAt : Infinity);
  let status = job.status, code = safeCode(job.code);
  if (status === 'completed') {
    if (!Number.isSafeInteger(available) || available < request.asOf || available > at || !Number.isSafeInteger(expiry)
      || typeof output?.choice !== 'string') { status = 'failed'; code = 'SOURCE_DATA_INVALID'; }
    else if (available >= deadline || at >= deadline) status = 'timed_out';
    else if (at >= expiry) status = 'expired';
  } else if (activeJob.has(status) && at >= deadline) status = 'timed_out';
  else if (!activeJob.has(status) && rateLimited(code)) status = 'rate_limited';
  if (status === 'timed_out') code = 'MODEL_TIMEOUT';
  if (status === 'rate_limited') code = 'MODEL_RATE_LIMITED';
  const newsFailure = newsPolicy && status !== 'completed' && newsPreparationErrors.has(code);
  if (newsFailure) status = newsFailureStatus(newsPolicy);
  const active = activeJob.has(status);
  const nextAttemptAt = active && Number.isSafeInteger(job.nextAttemptAt) ? job.nextAttemptAt : null;
  const state = { ...observation, checkedAt: at, deadline, jobId: job.jobId ?? observation.jobId ?? null,
    status, code, ...(job.budget ? {budget:job.budget} : {}), queueReason: queueReasons.has(job.queueReason) ? job.queueReason : null, nextAttemptAt,
    nextCheckAt: active ? nextModelCheck(at, deadline, observation.checks, nextAttemptAt) : null,
    availableAt: Number.isSafeInteger(available) ? available : null, expiresAt: Number.isSafeInteger(expiry) ? expiry : null };
  if (active) return { state };
  const payload = { requestKey: request.requestKey, status, availableAt: iso(status === 'completed' ? available : at),
    observation: { requestRef: request.requestRef, evidenceRef: job.evidenceRef ?? null, node: observation.node,
      ...(newsFailure ? { newsError: code,...(job.budget ? {budget:job.budget} : {}) } : {}) } };
  if (status === 'completed') Object.assign(payload, { choice: output.choice, expiresAt: iso(expiry) });
  return { state, event: { id: 'model:' + request.requestKey, kind: 'model_result', at, payload } };
}

async function poll(host, plan, now, signal, deliver, leases, services,lane,stream) {
  const { spec } = plan, cursor = structuredClone(plan.cursor ?? {}), events = [], resolvedRequests = [], tasks = [];
  cursor.errors ??= {};
  // Publish each independent result on arrival. Source timestamps remain in the payload.
  // A blocked news feed cannot hold an already received quote or model answer behind a timer.
  let unacknowledged, deliveryError;
  const flush = () => {
    signal.throwIfAborted();
    try {
      // Retry the exact batch first, including observation times and resolved job IDs.
      // A later cursor must never pass an event whose local commit failed.
      if (unacknowledged) { deliver(unacknowledged); unacknowledged = null; }
      const at = Date.now();
      unacknowledged = { events: events.splice(0).map(event => ({ ...event, at })), cursor: structuredClone(cursor), resolvedRequests: resolvedRequests.splice(0) };
      deliver(unacknowledged);
      unacknowledged = null;
    } catch (error) { deliveryError = error; }
  };
  function read(name, work) {
    tasks.push(Promise.resolve().then(work).then(() => { delete cursor.errors[name]; }, error => { cursor.errors[name] = shortError(error); }).then(flush));
  }
  const previous = plan.checkpoint ?? {}, sides = previous.sides ?? { ...spec.sides, ...plan.preloadedSides };
  let quoteRead;
  const currentQuote = () => quoteRead ??= readQuote(services, spec, signal);
  if(lane!=='model'){
    if (spec.newsInputs) read('news:bindings', () => leases.retain(plan,signal));
    if (stream.error()) cursor.errors.quote_stream=stream.error();
    const quotePollMs=stream.healthy(now) ? 5000 : Math.min(spec.pollMs,5000);
    if (!cursor.lastQuotePoll || now - cursor.lastQuotePoll >= quotePollMs) {
      cursor.lastQuotePoll = now;
      read('quote', async () => {
        const snapshot = await currentQuote(), quote = snapshot.quote;
        const prior = cursor.snapshot ?? previous.snapshot ?? spec.seed?.snapshot;
        const advanced=stream.record(snapshot);
        if (!prior || quote.sourceTimeMs >= prior.quote.sourceTimeMs) {
          const changed = prior?.account && digest([prior.account.positions, prior.account.orders]) !== digest([snapshot.account.positions, snapshot.account.orders]);
          if (changed) events.push({ id: 'account:' + digest([snapshot.at, snapshot.account.positions, snapshot.account.orders]), kind: 'order_update',
            at: snapshot.at, payload: { observation: { snapshot } } });
          if (advanced && advances(quote,prior?.quote)) events.push(quoteEvent(snapshot));
          cursor.snapshot = snapshot;
        }
      });
    }
    const span = periodMinutes[spec.timeframe] * 60000;
    const known = cursor.bars ?? previous.bars ?? spec.seed?.bars;
    if (spec.primary && spec.source && (!known || now >= known.end + span) && (!cursor.lastBarPoll || now - cursor.lastBarPoll >= Math.max(5000, spec.pollMs))) {
      cursor.lastBarPoll = now;
      read('bars', async () => {
        const bars = await readMarketBars(host, spec, now, 'live-bars-' + digest([plan.id, now]).slice(7), signal);
        if (bars.end >= spec.startAt && bars.at - bars.end < 60000 && (!known || bars.end > known.end)) events.push({ id: 'bar:' + iso(bars.end), kind: 'bar_closed', at: bars.at,
          payload: { source: spec.primary, rowId: iso(bars.end), eventTime: iso(bars.end), endTime: iso(bars.end), observation: { bars } } });
        cursor.bars = bars;
      });
    }
    cursor.feeds ??= {};
    for (const [alias, feed] of Object.entries(spec.feeds)) {
      const bucket = Math.floor(now / feed.poll_ms), last = cursor.feeds[alias];
      if (last?.bucket === bucket) continue;
      read('feed:' + alias, async () => {
        const capture = await captureFeed(host, plan.id, alias, feed, now, signal);
        const base = spec.sides[alias];
        const side = { ...await sideInput(host, capture.ref, spec.mode, base.source, base.ref), kind: base.kind };
        const at = Date.now();
        const changed = side.contentDigest !== (last?.digest ?? sides[alias].contentDigest);
        const coverageChanged = side.coverageDigest !== (last ? last.coverageDigest : sides[alias].coverageDigest);
        if (changed || coverageChanged) events.push({
          id: 'feed:' + digest([alias, bucket, side.contentDigest, side.coverageDigest]), kind: changed ? sideEventKind(side.kind) : 'data_update', at,
          payload: { source: alias, coverageOnly: !changed, observation: { alias, side } } });
        cursor.feeds[alias] = { bucket, digest: side.contentDigest, coverageDigest: side.coverageDigest };
      });
    }
    // Fixed evidence can release a field after its headline. Wake at the first observed poll after release.
    const releaseFrom = cursor.releaseThrough ?? Math.max(spec.startAt - 1, plan.createdAt);
    for (const [alias, side] of Object.entries(sides)) {
      const released = side.releaseTimes?.filter(at => at > releaseFrom && at <= now);
      if (released?.length) events.push({ id: 'release:' + digest([alias, side.contentDigest, released.at(-1)]),
        kind: sideEventKind(side.kind), at: now, payload: { source: alias, releasedAt: iso(released.at(-1)) } });
    }
    cursor.releaseThrough = now;
  }
  cursor.modelJobs ??= {};
  const dueAt = request => cursor.modelJobs[request.requestKey]?.nextCheckAt ?? request.asOf;
  const due = (lane==='sources'?[]:plan.pendingModelRequests).filter(request => dueAt(request) <= now && (!plan.eventFailure || cursor.modelJobs[request.requestKey]?.jobId))
    .sort((a, b) => dueAt(a) - dueAt(b)).slice(0, 4);
  for (const request of due) {
    const key = request.requestKey, previousJob = cursor.modelJobs[key], checks = (previousJob?.checks ?? 0) + 1;
    const deadline = Math.min(previousJob?.deadline ?? request.deadline, spec.expiresAt);
    const state = { status: 'submitting', ...previousJob, requestKey: key,
      node: request.node ?? previous.engine?.pending?.[key]?.node ?? previousJob?.node ?? null, deadline,
      checks, checkedAt: now, nextCheckAt: nextModelCheck(now, deadline, checks) };
    cursor.modelJobs[key] = state;
    read('model:' + key, async () => {
      const observed = await observeModel(host, request, state, signal, spec.newsInputs?.[state.node]?.failurePolicy);
      if (observed.event?.payload.status === 'completed') {
        let snapshot = cursor.snapshot ?? previous.snapshot ?? spec.seed?.snapshot;
        if (!quoteUsable(snapshot, Date.now())) {
          try { snapshot = await currentQuote(); } catch { snapshot = null; }
        }
        if (quoteUsable(snapshot, Date.now())) observed.event.payload.observation.snapshot = snapshot;
      }
      cursor.modelJobs[key] = observed.state;
      if (observed.event) { events.push(observed.event); resolvedRequests.push(key); }
    });
  }
  if (due.length || events.length || !tasks.length) flush();
  await Promise.all(tasks);
  if (unacknowledged) {
    flush();
    if (unacknowledged) throw deliveryError;
  }
}

function permitsWhileModelPending(intent,plan,snapshot,at) {
  if(intent.kind==='cancel_intent')return true;
  if(intent.kind!=='order_intent'||typeof intent.positionId!=='string'||!intent.positionId||!quoteUsable(snapshot,at))return false;
  const caps=plan.validation?.capabilities??{};
  if(!caps.supportedOrderTypes?.includes(intent.orderType))return false;
  if(intent.orderType!=='close' && !(intent.reduceOnly===true && (caps.reduceOnly===true||caps.shortSelling===false)))return false;
  const matches=snapshot.account?.positions.filter(p=>p.position_id===intent.positionId&&p.symbol===intent.symbol) ?? [];
  if(matches.length!==1)return false;
  const pos=matches[0],side=({buy:'sell',long:'sell',sell:'buy',short:'buy'})[pos.side];
  const available=pos.available_quantity??(intent.orderType==='close'?pos.quantity:null);
  const exact=v=>typeof v==='string'&&/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v);
  return side===intent.side && [intent.quantity,pos.quantity,available].every(exact) && Decimal.compare(intent.quantity,'0')>0
    && Decimal.compare(intent.quantity,pos.quantity)<=0 && Decimal.compare(intent.quantity,available)<=0;
}

async function step(host, plan, event, signal, leases) {
  const { spec } = plan, prev = plan.checkpoint ?? {};
  const { observation = {}, ...payload } = event.payload;
  const sides = { ...(prev.sides ?? { ...spec.sides, ...plan.preloadedSides }) };
  if (observation.side) sides[observation.alias] = observation.side;
  const latestAt = values => values.filter(v => v && v.at <= event.at).sort((a,b) => b.at - a.at)[0];
  const snapshot = latestAt([observation.snapshot, plan.cursor?.snapshot, prev.snapshot, spec.seed?.snapshot]);
  const bars = latestAt([observation.bars, plan.cursor?.bars, prev.bars, spec.seed?.bars]);
  if (event.kind === 'quote') Object.assign(payload, observation.snapshot.quote);
  else if (quoteUsable(snapshot, event.at)) payload.quote = snapshot.quote;
  if (spec.rule) {
    const rule=spec.rule, first=prev.ruleEpoch!==plan.epoch;
    const intent={kind:'order_intent',intentId:digest([plan.id,plan.epoch,'limit_order']),programDigest:spec.programDigest,
      symbol:rule.symbol,side:rule.side,quantity:rule.quantity.value,quantityUnit:rule.quantity.unit,orderType:'limit',price:rule.limit_price.value,
      ...(rule.stop_loss?{stopLoss:rule.stop_loss.value}:{}),...(rule.take_profit?{takeProfit:rule.take_profit.value}:{}),...(rule.tif?{tif:rule.tif}:{})};
    return {checkpoint:{ruleEpoch:plan.epoch,snapshot:snapshot ?? null},requests:[],events:[],intents:first?[intent]:[],
      evidence:{asOf:iso(event.at),programDigest:spec.programDigest,rule,quote:quoteUsable(snapshot,event.at)?snapshot.quote:null,
        accountAsOf:snapshot?.account?.asOf ?? null},expiresAt:spec.expiresAt};
  }
  if (!spec.primary && spec.quantityUnit) payload.executionInstrument={...spec.instrument,
    sourceId:spec.instrument.sourceId ?? spec.bindingId,quantityUnit:spec.quantityUnit};
  const result = await invokeValue(host, 'sesame/backtrader#backtrader_program_step', {
    program_ref: spec.programRef, adapter_digest: spec.adapterDigest, instance_id: plan.id + ':' + spec.programDigest, worker_mode:'resident',
    event: { id: event.id, kind: event.kind, asOf: iso(event.at), payload }, parameters: spec.parameters,
    ...(prev.engine ? { checkpoint: prev.engine } : {}), ...(bars ? { data: bars.ref } : {}),
    program_inputs: Object.fromEntries(Object.entries(sides).map(([name, side]) => [name, side.ref])),
    ...(snapshot?.account ? { account: snapshot.account } : {}),
  }, { signal });
  check(result.status === 'completed' && result.eventId === event.id && result.programDigest === spec.programDigest
    && result.adapterDigest === spec.adapterDigest && result.checkpoint && Array.isArray(result.intents) && Array.isArray(result.modelRequests),
    'Runtime receipt differs from this instance, event or frozen version', 'SOURCE_DATA_INVALID');
  const requests = [], events = [];
  let used = prev.usedModelRequests ?? 0;
  const gates = new Map(Object.entries(prev.modelGates ?? {}));
  // Older checkpoints have the engine's pending records but no explicit new-risk gates.
  for (const [requestKey, row] of Object.entries(prev.engine?.pending ?? {})) {
    if (!gates.has(row.node)) gates.set(row.node, { requestKey, status: 'pending' });
  }
  if (event.kind === 'model_result') {
    const resolved = result.trace?.find(item => item.kind === 'model_result' && item.requestKey === payload.requestKey);
    const node = resolved?.node ?? observation.node;
    if (node && (!gates.has(node) || gates.get(node).requestKey === payload.requestKey)) {
      const expiresAt = Date.parse(resolved?.expiresAt ?? payload.expiresAt);
      const usable = payload.status === 'completed' && resolved?.usable === true && Number.isSafeInteger(expiresAt) && event.at < expiresAt;
      gates.set(node, { requestKey: payload.requestKey, status: usable ? 'completed'
        : payload.status === 'completed' ? 'unusable' : payload.status, expiresAt: Number.isSafeInteger(expiresAt) ? expiresAt : null,
        ...(observation.newsError ? { newsError: observation.newsError } : {}) });
    }
  }
  for (const row of result.modelRequests) {
    const timeout = spec.modelTimeouts[row.node];
    check(Number.isSafeInteger(timeout) && timeout > 0 && row.programDigest === spec.programDigest && row.eventId === event.id,
      'Unknown model node or request binding', 'SOURCE_DATA_INVALID');
    if (used >= spec.modelBudget) {
      gates.set(row.node, { requestKey: row.requestKey, status: 'budget_exhausted' });
      events.push({ id: 'model:' + row.requestKey, kind: 'model_result', at: event.at,
        payload: { requestKey: row.requestKey, status: 'budget_exhausted', availableAt: iso(event.at), observation: { node: row.node } } });
      continue;
    }
    let news;
    try { news = await freezeNews(host, plan, row, event, signal, leases); }
    catch (error) {
      signal?.throwIfAborted();
      const policy = spec.newsInputs[row.node].failurePolicy;
      if (policy === 'block') throw error;
      const status = policy === 'expire' ? 'expired' : 'skipped';
      gates.set(row.node, { requestKey: row.requestKey, status });
      events.push({ id: 'model:' + row.requestKey, kind: 'model_result', at: event.at,
        payload: { requestKey: row.requestKey, status, availableAt: iso(event.at),
          observation: { node: row.node, newsError: safeCode(error.code) ?? 'SOURCE_UNAVAILABLE' } } });
      continue;
    }
    const requestRef = await publishRecord(host, 'active-trading.online-choice', {
      instanceId: plan.id + ':' + plan.epoch, ownerSessionId: plan.ownerSessionId, account: spec.account, instrument: spec.instrument, programRef: spec.programRef,
      windowExpiresAt: spec.expiresAt, row, ...(news ? { news, marketContext: { quote: quoteUsable(snapshot, event.at) ? snapshot.quote : null,
        ...(row.feedback === 'account' ? { account: snapshot?.account ?? null } : {}) } } : {}),
    }, 'live-choice-v2-' + digest([plan.id, plan.epoch, row.requestKey]).slice(7), [spec.programRef, bars?.ref, ...Object.values(sides).map(side => side.ref),
      news?.windowRef, news?.triggerRefsRef]);
    requests.push({ requestKey: row.requestKey, node: row.node, requestRef, asOf: event.at, deadline: Math.min(event.at + timeout, spec.expiresAt) });
    gates.set(row.node, { requestKey: row.requestKey, status: 'pending' });
    used++;
  }
  const checkpoint = { engine: result.checkpoint, sides, usedModelRequests: used, snapshot: snapshot ?? null, bars: bars ?? null };
  let intents = result.intents;
  let decisionExpiry = spec.expiresAt;
  const newsGates = [];
  if (gates.size) {
    checkpoint.modelBlockedIntents = prev.modelBlockedIntents ?? 0;
    for (const gate of gates.values()) {
      if (gate.status !== 'completed' || !(gate.expiresAt > event.at)) {
        intents = intents.filter(intent => permitsWhileModelPending(intent,plan,snapshot,event.at));
        checkpoint.modelBlockedIntents += result.intents.length - intents.length;
        break;
      }
      decisionExpiry = Math.min(decisionExpiry, gate.expiresAt);
    }
    if (intents.some(intent => intent.kind === 'order_intent' && !permitsWhileModelPending(intent,plan,snapshot,event.at))) {
      for (const [node, gate] of gates) {
        const configured = spec.newsInputs?.[node];
        if (!configured) continue;
        try {
          const validUntil = await recheckNews(host, configured, event.at, signal);
          check(Number.isSafeInteger(validUntil) && validUntil > Date.now(),
            'News freshness expired before the strategy could use the model decision', 'SOURCE_UNAVAILABLE');
          newsGates.push({ node, requestKey: gate.requestKey, validUntil });
          decisionExpiry = Math.min(decisionExpiry, validUntil);
        } catch (error) {
          signal?.throwIfAborted();
          if (configured.failurePolicy === 'block') throw error;
          gates.set(node, { ...gate, status: newsFailureStatus(configured.failurePolicy), newsError: safeCode(error.code) ?? 'SOURCE_UNAVAILABLE' });
          const remaining = intents.filter(intent => permitsWhileModelPending(intent,plan,snapshot,event.at));
          checkpoint.modelBlockedIntents += intents.length - remaining.length;
          intents = remaining;
          break;
        }
      }
    }
    checkpoint.modelGates = Object.fromEntries(gates);
  }
  const onlyExits=intents.length>0 && intents.every(i=>permitsWhileModelPending(i,plan,snapshot,event.at));
  if(onlyExits)decisionExpiry=spec.expiresAt;
  if (event.kind === 'model_result' && payload.expiresAt && !onlyExits)
    decisionExpiry = Math.min(decisionExpiry, Date.parse(payload.expiresAt));
  if (event.kind === 'bar_closed' && observation.bars) decisionExpiry = Math.min(decisionExpiry, observation.bars.end + 60000);
  const evidence = { asOf: iso(event.at), programRef: spec.programRef, parameters: spec.parameters,
    primary: bars?.ref ?? null, programInputs: Object.fromEntries(Object.entries(sides).map(([alias, side]) => [alias, side.ref])),
    quote: quoteUsable(snapshot, event.at) ? snapshot.quote : null, accountAsOf: snapshot?.account?.asOf ?? null,
    ...(newsGates.length ? { newsGates } : {}),
    ...(event.kind === 'timer' ? { scheduledAt: payload.scheduledAt } : {}),
    ...(event.kind === 'model_result' ? { model: { requestRef: observation.requestRef ?? null, evidenceRef: observation.evidenceRef ?? null,
      choice: payload.choice ?? null, availableAt: payload.availableAt, expiresAt: payload.expiresAt ?? null } } : {}) };
  return { checkpoint, requests, events, intents, evidence, expiresAt: decisionExpiry };
}

export function planDriver(host, services) {
  const leases = newsLeases(host), stream=quoteStream(services);
  return {startQuotes:stream.start, close:()=>Promise.all([leases.close(),stream.close()]),
    poll:(plan,at,signal,deliver,lane)=>poll(host,plan,at,signal,deliver,leases,services,lane,stream),
    step:(plan,event,signal)=>step(host,plan,event,signal,leases)};
}
