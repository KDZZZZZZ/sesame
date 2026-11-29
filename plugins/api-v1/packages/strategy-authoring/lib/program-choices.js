import { artifactRef, canonical, check, digest } from '@sesame/plugin-sdk/protocol';
import { publishFiles, readBytes } from '../artifact-io.js';
import { modelInputBytes } from './agent-decisions.js';
import { loadDecisionInputs } from './decision-service.js';

const producer = 'sesame/strategy-authoring';
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const utc = unixMs => ({ basis: 'utc', unixMs });
const refEquals = (a, b) => canonical(a) === canonical(b);
const stamp = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  check(Number.isSafeInteger(ms) && ms >= 0 && new Date(ms).toISOString() === value, 'Expected a UTC millisecond timestamp');
  return ms;
};

async function manifestFrom(host, ref, kind, owner) {
  artifactRef(ref);
  check(ref.kind === kind, 'Expected a fixed ' + kind);
  const [manifest, metadata] = await Promise.all([
    host.resources.read(ref, { part: 'manifest' }), host.resources.read(ref, { part: 'metadata' }),
  ]);
  check(manifest.kind === kind && metadata.producer?.id === owner && refEquals(metadata.ref, ref), 'Unexpected artifact producer or revision');
  return manifest;
}

async function readRows(host, ref, owner, signal) {
  const manifest = await manifestFrom(host, ref, 'data', owner);
  const { format, path, rowCount } = manifest.content;
  check(format === 'json-rows' && typeof path === 'string', 'Expected fixed JSON rows');
  const rows = JSON.parse(await readBytes(host, ref, path, signal));
  check(Array.isArray(rows) && rows.length === rowCount, 'Table row count differs from its manifest');
  return { manifest, rows };
}

function requestDefinition(row, program, programDigest) {
  check(row.programDigest === programDigest && hash(row.requestKey) && hash(row.inputsDigest) && hash(row.scopeKey)
    && Number.isSafeInteger(row.epoch) && row.epoch >= 0, 'Decision request identity differs from its fixed program');
  check(typeof row.eventId === 'string' && row.eventId && typeof row.decisionId === 'string' && row.decisionId, 'Decision request needs an event and a decision ID');
  const at = stamp(row.asOf);
  const { manifest, files } = program;
  const node = Object.hasOwn(manifest.modelNodes ?? {}, row.node) && manifest.modelNodes[row.node];
  check(node && node.feedback === row.feedback && ['market', 'account'].includes(node.feedback), 'Unknown model node or feedback scope');
  const model = node.model ?? manifest.modelBindings?.[node.modelBinding];
  check(typeof model?.provider === 'string' && typeof model?.id === 'string' && hash(model.configurationDigest), 'Pin the model provider, ID and configuration digest before capturing choices');
  const prompt = Object.hasOwn(files, node.promptFile) && files[node.promptFile];
  check(typeof prompt === 'string' && prompt.trim(), 'Model prompt missing from the frozen program');
  check(Array.isArray(row.inputs) && row.inputs.length > 0 && row.inputs.length <= 64 && Array.isArray(row.windows)
    && row.windows.length === row.inputs.length && row.windows.every((window, i) =>
      window.ref === row.inputs[i] && Array.isArray(window.rows) && window.complete === true),
  'Only complete, retained point-in-time windows can be used for capture');
  const evidence = { eventId: row.eventId, asOf: row.asOf, windows: row.windows };
  // readInputs wraps the JSON as one evidence file. Reserve space for references and metadata.
  check(Buffer.byteLength(JSON.stringify(JSON.stringify(evidence))) <= 1000 * 1024, 'Complete decision inputs exceed the model evidence budget');
  return { row, node, model, prompt, evidence, at };
}

async function choiceEvidence(host, definition, programRef, kind, signal) {
  const { row, node, model, prompt, evidence, at } = definition;
  const dependencies = [programRef, ...(definition.newsRef ? [definition.newsRef] : [])];
  const windowProvenance = { kind, references: dependencies };
  // This file is the ONLY price/news payload the provider can see. Linking or passing
  // the entire backtest table as model evidence would reveal future bars and decisions.
  const evidenceRef = (await publishFiles(host, 'choice-window:' + digest([row.requestKey, evidence, kind, programRef]), {
    kind: 'resource', schemaVersion: '1.0.0', dependencies, provenance: windowProvenance,
    content: { type: 'strategy-program-window', path: 'window.json', provenance: windowProvenance,
      ...(definition.newsAccess ? { newsAccess: definition.newsAccess } : {}) },
  }, [{ path: 'window.json', bytes: canonical(evidence), mediaType: 'application/json' }], {}, signal)).ref;
  return { evidenceRef, program: { id: row.node, version: row.programDigest, role: 'choice', feedback: node.feedback, choices: node.choices,
    prompt, model, ttlMs: node.ttlMs, timeoutMs: node.timeoutMs, maxInputAgeMs: node.maxInputAgeMs ?? node.ttlMs,
    maxTokens: node.maxTokens ?? 512, failurePolicy: 'halt_new_risk',
    ...(node.temperature === undefined ? {} : { temperature: node.temperature }),
    ...(node.reasoning === undefined ? {} : { reasoning: node.reasoning }) },
    triggeredAt: utc(at), dataCutoffAt: utc(at), inputs: [{ ref: evidenceRef, availableAt: utc(at), paths: ['window.json'] }] };
}

function budgetFailure(statistics) {
  return Object.assign(new Error('Complete news evidence exceeds modelInputBudget. Narrow the window before evaluating this decision.'),
    {code:'MODEL_INPUT_BUDGET',statistics,details:{statistics}});
}

// Use the same serialized evidence envelope and system prompt as the transport. The
// publisher creates fixed-length content-addressed IDs; the finished request is measured again.
export function fitNewsRows(def, rows, scope, sampleRef, provenance, budget) {
  const request = { scope, mode:'live', triggeredAt:utc(def.at), dataCutoffAt:utc(def.at),
    program:{prompt:def.prompt,role:'choice',choices:def.node.choices} };
  const evidence = def.evidence, data = evidence.news;
  const content = { type:'strategy-program-window',path:'window.json',provenance,newsAccess:def.newsAccess };
  const file = canonical({ ...evidence, news:{...data, rows:[]} });
  const inputs = [{ ref:sampleRef, availableAt:utc(def.at), content, provenance,
    files:[{path:'window.json',content:file,digest:sampleRef.digest}] }];
  const remaining = budget - modelInputBytes(request, inputs);
  const escapedBytes = row => Buffer.byteLength(JSON.stringify(canonical(row))) - 2;
  const unique = [...new Map(rows.map(row => [canonical(row),row])).values()];
  const size = list => list.reduce((bytes,row,i) => bytes + escapedBytes(row) + Number(i>0),0);
  if (size(unique) <= remaining) return unique;
  // Lossless compaction keeps revision identity, attribution and every distinct observation.
  const compact = unique.map(row => {
    if (typeof row.content !== 'string' || row.title !== row.content) return row;
    const {title, ...rest} = row;
    return rest;
  });
  if (size(compact) <= remaining) return compact;
  let used=0, materializedCount=0;
  const omittedRefs=[];
  for (const row of compact) {
    const cost=escapedBytes(row)+Number(materializedCount>0);
    if (used+cost<=remaining) { used+=cost; materializedCount++; }
    else omittedRefs.push(row.ref);
  }
  throw budgetFailure({observedEligibleCount:unique.length,materializedCount,omittedRefs});
}

async function attachNews(host, def, value, recordManifest, kind, scope, signal) {
  const news=value.news, ref=news.windowRef, manifest=news.manifest;
  check(recordManifest.dependencies.some(item=>refEquals(item,ref)) && ref.schemaVersion==='sesame.news.window/1'
    && manifest.dataCutoffAt===def.at && manifest.timeBasis==='availableAt', 'News input differs from its evaluation cutoff','SOURCE_DATA_INVALID');
  const file=await manifestFrom(host,ref,'news.window','sesame/news-stream');
  const metadata=await host.resources.read(ref,{part:'metadata'});
  const sourceRevision=metadata.producer.digest;
  check(typeof sourceRevision==='string' && sourceRevision && (!news.sourceRevision || news.sourceRevision===sourceRevision),
    'News window belongs to a different source revision','CAPABILITY_CHANGED');
  if (file.content.channelRefs) check(refEquals(file.content.channelRefs,manifest.channelRefs) && file.content.dataCutoffAt===def.at,
    'Frozen window and evaluation have different channels or cutoff','SOURCE_DATA_INVALID');
  const blob=file.blobs.find(b=>b.path===file.content.rowsPath);
  check(file.content.recordSetDigest===manifest.materialization.recordSetDigest && blob && blob.size===file.content.byteLength &&
    Number.isInteger(news.modelInputBudget) && news.modelInputBudget>=4096 && news.modelInputBudget<=1000000 &&
    blob.size<=Math.min(8*1024*1024,news.candidateBudget ?? 8*1024*1024),
    'News window exceeds its recorded scope or budget','SOURCE_DATA_INVALID');
  const rows=JSON.parse(await readBytes(host,ref,blob.path,signal));
  check(Array.isArray(rows) && rows.length===manifest.materialization.materializedCount && rows.every(r=>
    Number.isSafeInteger(r.availableAt) && r.availableAt<=def.at && r.representation===manifest.representation &&
    (r.content===null || typeof r.content==='string' || Array.isArray(r.content))),
    'Invalid point-in-time news rows','SOURCE_DATA_INVALID');
  if (manifest.materialization.observedEligibleCount !== rows.length) {
    const {observedEligibleCount,omittedRefs} = manifest.materialization;
    throw budgetFailure({observedEligibleCount,materializedCount:rows.length,omittedRefs:omittedRefs ?? [],
      omittedRefsComplete:Array.isArray(omittedRefs) && omittedRefs.length===observedEligibleCount-rows.length});
  }
  def.newsRef=ref;
  def.newsAccess={channelRefs:manifest.channelRefs,dataCutoffAt:def.at,sourceRevision};
  def.evidence={...def.evidence,market:value.marketContext,news:{evaluationId:news.evaluationId,windowRef:ref,representation:manifest.representation}};
  def.evidence.news.rows=fitNewsRows(def,rows,scope,value.programRef,
    {kind,references:[value.programRef,ref]},news.modelInputBudget);
}

const captureCodes = new Set(['MODEL_CHANGED', 'MODEL_UNAVAILABLE', 'MODEL_TIMEOUT', 'MODEL_RATE_LIMITED', 'RATE_LIMITED',
  'RESOURCE_EXHAUSTED', 'SOURCE_UNAVAILABLE', 'NOT_FOUND', 'TIMEOUT', 'EXPIRED', 'MODEL_RESPONSE_INVALID', 'MODEL_ERROR',
  'DECISION_FAILED', 'RESTARTED', 'CANCELED', 'ABORT_ERR', 'EIO', 'ENOENT']);
const captureGlobal = new Set(['FORBIDDEN', 'UNAUTHORIZED', 'PERMISSION_DENIED', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS',
  'CANCELED', 'CANCELLED', 'ABORT_ERR', 'IDEMPOTENCY_CONFLICT', 'INVALID_ARGUMENT', 'SCHEMA_MISMATCH', 'SOURCE_DATA_INVALID']);

async function captureOne(host, service, definition, program, programRef, kind, latency, prior, save, signal) {
  const { row } = definition;
  const requestId = 'program-choice:' + row.requestKey, jobId = digest(['decision', requestId]);
  const scope = { strategyId: program.manifest.strategyId, runId: row.requestKey,
    account: { connectionId: 'historical-capture', accountId: row.scopeKey },
    instrument: { sourceId: 'frozen-strategy-input', instrumentId: String(row.symbol ?? program.manifest.strategyId) } };
  const priorJob = service.records.get('decision_job', jobId, true);
  const failure = (status, code, recovery, attempted, stage) => ({ failure: { requestKey: row.requestKey, jobId, status, code, recovery, attempted, stage } });
  // The service claims its channel in the same transaction as the job and
  // before transport. This witness also protects a different capture operation.
  const channel = service.records.get('decision_channel', digest([scope, row.node, 'choice', row.node]), true);
  if (!priorJob && (prior?.failure?.recovery === 'lookup_job' || channel?.latestJob === jobId))
    return failure('unknown', 'JOB_NOT_FOUND', 'lookup_job', null, 'status');
  let stage = 'evidence';
  try {
    const { evidenceRef, ...fixed } = await choiceEvidence(host, definition, programRef, kind, signal);
    const request = { schemaVersion: '1.0.0', requestId, scope, channel: row.node, mode: 'historical', ...fixed,
      simulation: { id: row.requestKey, parametersDigest: row.programDigest, stateDigest: row.scopeKey, step: 0, latencyMs: latency } };
    signal?.throwIfAborted();
    stage = 'prepare';
    if (priorJob) check(priorJob.fingerprint === digest(request), 'Historical decision ID refers to different frozen inputs', 'IDEMPOTENCY_CONFLICT');
    const submitted = priorJob ?? await service.submit(request, { signal });
    check(submitted.id === jobId, 'Unexpected historical model job ID', 'SOURCE_DATA_INVALID');
    // Preserve lookup-only recovery even if the caller stops or the job record later disappears.
    stage = 'checkpoint';
    save(failure('pending', 'JOB_PENDING', 'lookup_job', null, 'status'));
    stage = 'status';
    const job = await service.wait(jobId, signal);
    signal?.throwIfAborted();
    check(job?.id === jobId && job.fingerprint === digest(request), 'Unrelated historical job receipt', 'SOURCE_DATA_INVALID');
    if (job.status !== 'completed') {
      if (['queued', 'running', 'retrying'].includes(job.status)) return failure('pending', 'JOB_PENDING', 'lookup_job', null, stage);
      check(['failed', 'expired', 'timed_out', 'rate_limited', 'interrupted', 'superseded', 'cancelled', 'canceled'].includes(job.status),
        'Invalid historical job status', 'SOURCE_DATA_INVALID');
      const code = captureCodes.has(job.error?.code) ? job.error.code : 'MODEL_JOB_FAILED';
      return failure(job.status, code, 'terminal', job.attempts?.length ? true : null, stage);
    }
    check(definition.node.choices.includes(job.output?.choice) && Number.isSafeInteger(job.output.availableAt?.unixMs)
      && Number.isSafeInteger(job.output.expiresAt?.unixMs) && job.output.availableAt.unixMs < job.output.expiresAt.unixMs,
      'Incomplete historical choice receipt', 'SOURCE_DATA_INVALID');
    const { requestKey, node: nodeId, decisionId, eventId, asOf, inputsDigest, programDigest, scopeKey, epoch, feedback } = row;
    return { record: { requestKey, node: nodeId, decisionId, eventId, asOf, inputsDigest, programDigest, scopeKey, epoch, feedback,
      choice: job.output.choice, availableAt: new Date(job.output.availableAt.unixMs).toISOString(),
      expiresAt: new Date(job.output.expiresAt.unixMs).toISOString(), evidenceRef, jobId: job.id } };
  } catch (error) {
    signal?.throwIfAborted();
    if (stage === 'checkpoint' || error?.name === 'AbortError' || captureGlobal.has(error?.code) || /SQLITE/.test(String(error?.code))) throw error;
    const existing = service.records.get('decision_job', jobId, true);
    const lookup = Boolean(existing || priorJob || prior?.failure?.recovery === 'lookup_job' || stage === 'status');
    const code = captureCodes.has(error?.code) ? error.code : { evidence: 'EVIDENCE_PUBLICATION_FAILED', prepare: 'MODEL_PREPARATION_FAILED', status: 'JOB_READ_FAILED' }[stage];
    return failure('failed', code, lookup ? 'lookup_job' : 'retry_same_request', existing?.attempts?.length ? true : lookup ? null : false, stage);
  }
}

const activeChoice = new Set(['queued', 'running', 'retrying']);
const queueReasons = new Set(['rpm', 'pacing', 'cooldown', 'retry', 'capacity']);
const safeCode = code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null;

function choiceStatus(binding, job, now) {
  check(job.id === binding.jobId && job.request.requestId === binding.requestId && job.request.mode === 'live'
    && job.request.scope.runId === binding.instanceId, 'Unrelated online model job', 'SOURCE_DATA_INVALID');
  const deadlineAt = Math.min(binding.deadlineAt, job.deadlineAt ?? binding.deadlineAt);
  const available = job.output?.availableAt?.unixMs, expires = job.output?.expiresAt?.unixMs;
  let status = job.status, code = safeCode(job.error?.code);
  if (code === 'MODEL_RATE_LIMITED' || code === 'RATE_LIMITED') {
    if (!activeChoice.has(status)) status = 'rate_limited';
  }
  if ((activeChoice.has(status) && now >= deadlineAt) || (status === 'completed' && available >= deadlineAt)) status = 'timed_out';
  if (status === 'completed') {
    check(Number.isSafeInteger(available) && available >= job.request.triggeredAt.unixMs && available <= now
      && Number.isSafeInteger(expires) && job.request.program.choices.includes(job.output.choice),
    'Invalid online model completion evidence', 'SOURCE_DATA_INVALID');
    if (now >= expires) status = 'expired';
  }
  if (status === 'timed_out') code = 'MODEL_TIMEOUT';
  const queue = job.queueState;
  return { jobId: job.id, requestKey: binding.requestKey, status, code, deadlineAt,
    queueReason: queueReasons.has(queue?.reason) ? queue.reason : null,
    nextAttemptAt: Number.isSafeInteger(queue?.nextAt) ? queue.nextAt : null,
    evidenceRef: job.request.inputs[0].ref,
    output: status === 'completed' ? { choice: job.output.choice, availableAt: utc(available), expiresAt: utc(expires) } : null };
}

// Only the admitted owner workflow reaches this capability. After first submission, the
// binding avoids fetching the program, point-in-time evidence and prompt on every status read.
export async function liveProgramChoice(host, service, requestRef, signal) {
  artifactRef(requestRef);
  const owner = host.context.ownerSessionId;
  check(typeof owner === 'string' && owner, 'Online model lookup requires its owner', 'FORBIDDEN');
  const id = digest(['live-choice-binding', owner, requestRef]);
  const bound = service.records.get('live_choice_binding', id, true);
  if (bound) {
    check(bound.owner === owner && refEquals(bound.requestRef, requestRef), 'Unrelated online model request', 'FORBIDDEN');
    return choiceStatus(bound, service.get(bound.jobId), Date.now());
  }
  async function record(ref, type, producer='sesame/strategy-development') {
    const manifest = await manifestFrom(host, ref, 'resource', producer);
    check(manifest.content.type === type && manifest.content.path === 'record.json', 'Unexpected online decision record');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(host, ref, 'record.json', signal));
    check(digest(source) === manifest.content.digest, 'Retained online decision record changed');
    return { value: JSON.parse(source), manifest };
  }
  const { value, manifest } = await record(requestRef, 'active-trading.online-choice','sesame/active-trading');
  const { programRef, row, instanceId, account, instrument } = value;
  check(value.ownerSessionId === host.context.ownerSessionId && typeof instanceId === 'string' && instanceId
    && manifest.dependencies.some(ref => refEquals(ref, programRef)), 'Online request must link its owning workflow and exact build');
  const { value: program } = await record(programRef, 'strategy-development.program');
  const def = requestDefinition(row, program, digest(program));
  const requestId = 'live-choice:' + digest([instanceId, row.requestKey]);
  const nodeDeadline = def.at + Math.min(def.node.timeoutMs, def.node.ttlMs);
  const windowDeadline = value.windowExpiresAt ?? nodeDeadline; // Requests from earlier releases carry only the node deadline.
  check(Number.isSafeInteger(windowDeadline) && windowDeadline > def.at, 'Invalid strategy window deadline', 'SOURCE_DATA_INVALID');
  const deadlineAt = Math.min(nodeDeadline, windowDeadline), jobId = digest(['decision', requestId]);
  const binding = { id, owner, requestRef, instanceId, requestKey: row.requestKey, requestId, jobId, deadlineAt };
  const timeout = { jobId: null, requestKey: row.requestKey, status: 'timed_out', code: 'MODEL_TIMEOUT', deadlineAt, output: null };
  const previous = service.records.get('decision_job', jobId, true);
  if (!previous && Date.now() >= deadlineAt) return timeout;
  const kind = manifest.provenance?.kind === 'demo' ? 'demo' : 'derived';
  const connectionId=account.connectionId ?? account.server;
  const scope = { strategyId: program.manifest.strategyId, runId: instanceId,
    account: { connectionId, accountId: account.accountId ?? connectionId },
    instrument:{sourceId:instrument.sourceId ?? connectionId,instrumentId:instrument.instrumentId} };
  if (value.news) await attachNews(host, def, value, manifest, kind, scope, signal);
  const { evidenceRef: _evidenceRef, ...fixed } = await choiceEvidence(host, def, programRef, kind, signal);
  const request = { schemaVersion: '1.0.0', requestId, mode: 'live', scope, channel: row.node, ...fixed };
  if (value.news) {
    const bytes=modelInputBytes(request,await loadDecisionInputs(host,request,signal));
    if(bytes>value.news.modelInputBudget) {
      const rows=def.evidence.news.rows;
      throw budgetFailure({observedEligibleCount:rows.length,materializedCount:0,omittedRefs:rows.map(row=>row.ref),
        serializedBytes:bytes,maxBytes:value.news.modelInputBudget});
    }
  }
  if (previous) check(refEquals(previous.request, request), 'Existing model job uses different fixed inputs', 'IDEMPOTENCY_CONFLICT');
  if (!previous && Date.now() >= deadlineAt) return timeout;
  const job = previous ?? await service.submit(request, { deadlineAt: windowDeadline });
  const result = choiceStatus(binding, job, Date.now());
  // If the process exits between submit and this write, the deterministic decision job is recovered above.
  service.records.put('live_choice_binding', binding);
  return result;
}

export async function captureProgramChoices(host, service, input, signal) {
  const { result_ref: resultRef, operation_id: operation, latency_ms: latency, max_requests: budget } = input;
  check(typeof operation === 'string' && operation.trim() && Number.isInteger(budget) && budget >= 1 && budget <= 64,
    'Capture requires an operation_id and a model request budget of 1–64');
  check(Number.isInteger(latency) && latency >= 0 && latency <= 1800000, 'Set the assumed historical response latency in milliseconds');
  const id = digest(['program-capture', operation]), fingerprint = digest(input);
  const prior = service.records.get('program_capture', id, true);
  if (prior) {
    check(prior.fingerprint === fingerprint, 'Capture operation already identifies different inputs', 'IDEMPOTENCY_CONFLICT');
    if (prior.result && !prior.result.failed.some(failure => ['lookup_job', 'retry_same_request'].includes(failure.recovery))) return prior.result;
  }
  const result = await manifestFrom(host, resultRef, 'strategy.result', 'sesame/backtrader');
  const { programRef, programDigest } = result.content;
  const traceRef = result.content.data?.find(item => item.id === 'program_trace')?.ref;
  const links = result.dependencies;
  check(result.content.status === 'completed' && programRef && traceRef && [programRef, traceRef].every(ref => links.some(dep => refEquals(dep, ref))),
    'Select a completed, single-program backtest with a linked decision trace');
  const programManifest = await manifestFrom(host, programRef, 'resource', 'sesame/strategy-development');
  check(programManifest.content.type === 'strategy-development.program' && programManifest.content.path === 'record.json', 'Expected a built strategy program');
  const source = new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(host, programRef, 'record.json', signal));
  const program = JSON.parse(source);
  check(digest(source) === programManifest.content.digest && digest(program) === programDigest
    && program.version === 1 && program.runtimeVersion === 'strategy-ctx-v1', 'Frozen program digest or runtime differs');
  const trace = await readRows(host, traceRef, 'sesame/backtrader', signal);
  const dependencies = [resultRef, programRef, traceRef];
  const rows = new Map();
  let kind = result.content.provenance?.kind === 'demo' || trace.manifest.content.provenance?.kind === 'demo' ? 'demo' : 'derived';
  if (input.previous_timeline) {
    const previous = await readRows(host, input.previous_timeline, producer, signal);
    check(previous.manifest.content.type === 'strategy-program-choices' && previous.manifest.content.programDigest === programDigest,
      'Previous timeline must be a capture of the same strategy build');
    for (const row of previous.rows) rows.set(row.requestKey, row);
    dependencies.push(input.previous_timeline);
    if (previous.manifest.content.provenance?.kind === 'demo') kind = 'demo';
  }
  const requested = input.request_keys ? new Set(input.request_keys) : null;
  const seen = new Set(), pending = [];
  for (const row of trace.rows) {
    if (row.kind !== 'model_request' || requested && !requested.has(row.requestKey)) continue;
    check(!seen.has(row.requestKey), 'Duplicate model request in the engine trace');
    seen.add(row.requestKey);
    if (!rows.has(row.requestKey)) pending.push(requestDefinition(row, program, programDigest));
  }
  check(!requested || requested.size === seen.size, 'One or more requested keys are missing from the selected trace');
  check(pending.length <= budget, 'Model requests exceed max_requests; select request_keys or explicitly increase the budget');
  service.records.transaction(() => {
    const claim = service.records.get('program_capture', id, true);
    if (claim) check(claim.fingerprint === fingerprint, 'Capture operation already identifies different inputs', 'IDEMPOTENCY_CONFLICT');
    else service.records.put('program_capture', { id, fingerprint });
  });
  const progress = () => service.records.get('program_capture', id).items ?? {};
  const settled = item => Boolean(item?.record || item?.failure?.recovery === 'terminal');
  function save(key, item) {
    return service.records.transaction(() => {
      const items = progress(), saved = items[key];
      if (settled(saved) || saved?.failure?.recovery === 'lookup_job' && item.failure?.recovery === 'retry_same_request') return saved;
      items[key] = item;
      service.records.update('program_capture', id, { items });
      return item;
    });
  }
  for (const definition of pending) {
    signal?.throwIfAborted();
    const key = definition.row.requestKey, previous = progress()[key];
    if (settled(previous)) continue;
    const item = await captureOne(host, service, definition, program, programRef, kind, latency, previous, value => save(key, value), signal);
    save(key, item);
  }
  // Concurrent retries can finish another row while publication is in flight. Return
  // the revision for durable progress and leave earlier partial timelines immutable.
  for (;;) {
    signal?.throwIfAborted();
    const items = progress(), revision = digest(items), included = [...rows.values()], refs = [...dependencies], failed = [];
    for (const definition of pending) {
      const item = items[definition.row.requestKey];
      if (item.failure) failed.push(item.failure);
      else { included.push(item.record); refs.push(item.record.evidenceRef); }
    }
    const records = included.sort((a,b) => a.availableAt.localeCompare(b.availableAt) || a.requestKey.localeCompare(b.requestKey));
    const provenance = { kind, references: refs };
    const content = { type: 'strategy-program-choices', programDigest, format: 'json-rows', path: 'rows.json', rowCount: records.length,
      columns: [...new Set(records.flatMap(Object.keys))], provenance, availability: 'post_hoc_simulated_latency', latencyMs: latency };
    const timeline = await publishFiles(host, 'choice-timeline:' + digest([id, records, refs]), { kind: 'data', schemaVersion: '1.0.0', dependencies: refs, provenance, content },
      [{ path: 'rows.json', bytes: canonical(records), mediaType: 'application/json' }], {}, signal);
    signal?.throwIfAborted();
    const answer = { model_timeline: timeline.ref, rows: records.length, selected: seen.size, failed, availability: content.availability };
    const saved = service.records.transaction(() => digest(progress()) === revision && service.records.update('program_capture', id, { result: answer }).result);
    if (saved) return saved;
  }
}
