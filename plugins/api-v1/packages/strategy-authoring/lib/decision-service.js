import { join } from 'node:path';
import { AgentDecisionService } from './agent-decisions.js';
import { DecisionRecords } from './decision-records.js';
import { readBytes } from '../artifact-io.js';
import { invokeValue } from '@sesame/plugin-sdk/capabilities';
import { canonical } from '@sesame/plugin-sdk/protocol';

const instances = new Map();
const check = (value, message) => { if (!value) throw new Error(message); };
const newsId = 'sesame/news-stream', authorId = 'sesame/strategy-authoring';
const deny = message => Object.assign(new Error(message), { code: 'PERMISSION_DENIED' });
const requireRight = (ok, message) => { if (!ok) throw deny(message); };
const newsType = type => typeof type === 'string' && type.startsWith('news.');
const newsSchema = version => typeof version === 'string' && version.startsWith('sesame.news.');
const fixedRef = v => typeof v.id === 'string' && typeof v.revision === 'string' && typeof v.kind === 'string'
  && typeof v.schemaVersion === 'string' && typeof v.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(v.digest);

function newsReferences(value) {
  const stack = [value], refs = new Map();
  let inlineNews = false;
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object') continue;
    if (fixedRef(item)) { refs.set(canonical(item), item); continue; }
    if (newsType(item.type) || newsType(item.kind) || newsSchema(item.schemaVersion)) inlineNews = true;
    for (const child of Object.values(item)) if (child && typeof child === 'object') stack.push(child);
  }
  return { refs, inlineNews };
}

function channels(refs) {
  requireRight(Array.isArray(refs) && refs.length && refs.length <= 256, 'Missing pinned news channels');
  const ids = new Set();
  for (const ref of refs) {
    requireRight(ref && Object.keys(ref).length === 2 && typeof ref.id === 'string' && ref.id && Number.isSafeInteger(ref.revision)
      && ref.revision > 0 && !ids.has(ref.id), 'Invalid or repeated pinned news channel');
    ids.add(ref.id);
  }
  return refs.map(ref => canonical(ref)).sort();
}

async function assertNewsUse(host, grant, signal) {
  const at = grant.dataCutoffAt;
  const result = await invokeValue(host, {id:newsId + '#news_query',revision:grant.sourceRevision}, {
    action:'query',page_size:1,request:{channelRefs:grant.channelRefs,window:{startAt:at-1,endAt:at},dataCutoffAt:at},
  }, {signal});
  if (result.status !== 'ok') throw Object.assign(deny('News model-use permission could not be verified'),
    {code:result.errors?.[0]?.code ?? 'PERMISSION_DENIED'});
}

/** Resolve immutable provenance once per admission. The queue verifies the live right again at dispatch. */
function inputPolicy(host, signal) {
  const cache = new Map(), restricted = new Map(), authorized = new Set();
  let inspectedBytes = 0;
  async function record(ref) {
    const key = canonical(ref);
    if (!cache.has(key)) {
      signal?.throwIfAborted();
      requireRight(cache.size < 4096, 'The decision evidence dependency graph is too large to verify');
      const manifest = await host.resources.read(ref, {part:'manifest'});
      inspectedBytes += Buffer.byteLength(JSON.stringify(manifest));
      requireRight(inspectedBytes <= 16 * 1024 * 1024, 'The decision evidence manifests exceed the verification budget');
      const {refs,inlineNews} = newsReferences([manifest.dependencies,manifest.content,manifest.provenance]);
      cache.set(key, {manifest,refs,inlineNews});
    }
    return cache.get(key);
  }
  async function protectedRef(ref, ancestors = new Set()) {
    if (newsType(ref.kind) || newsSchema(ref.schemaVersion)) return true;
    const key = canonical(ref);
    if (restricted.has(key)) return restricted.get(key);
    requireRight(!ancestors.has(key), 'The decision evidence graph contains a cycle');
    const row = await record(ref);
    let protectedData = row.inlineNews || Object.hasOwn(row.manifest.content ?? {}, 'newsAccess');
    ancestors.add(key);
    for (const dep of row.refs.values()) {
      if (protectedData) break;
      protectedData = await protectedRef(dep, ancestors);
    }
    ancestors.delete(key);
    restricted.set(key, protectedData); return protectedData;
  }
  async function checkReferences(refs, allowedWindow) {
    for (const [key, ref] of refs)
      if (key !== allowedWindow) requireRight(!await protectedRef(ref), 'Model input contains an unauthorized news dependency');
  }
  async function producer(ref, id) {
    const row = await record(ref);
    const metadata = row.metadata ??= await host.resources.read(ref,{part:'metadata'});
    requireRight(metadata.producer?.id === id && canonical(metadata.ref) === canonical(ref), 'Unexpected news evidence publisher or revision');
    return metadata.producer;
  }
  async function admit(input, cutoff) {
    const row = await record(input.ref), {manifest} = row;
    requireRight(!row.inlineNews && !newsType(input.ref.kind) && !newsSchema(input.ref.schemaVersion),
      'A news window or raw news evidence cannot be sent directly to a model');
    if (!Object.hasOwn(manifest.content ?? {}, 'newsAccess')) {
      await checkReferences(row.refs); return {manifest};
    }
    const grant = manifest.content.newsAccess;
    requireRight(manifest.content.type === 'strategy-program-window' && input.ref.kind === 'resource' && grant &&
      Object.keys(grant).every(key => ['channelRefs','dataCutoffAt','sourceRevision'].includes(key)) &&
      typeof grant.sourceRevision === 'string' && grant.sourceRevision.length > 0 && Number.isSafeInteger(grant.dataCutoffAt) &&
      grant.dataCutoffAt > 0 && grant.dataCutoffAt <= input.availableAt?.unixMs && grant.dataCutoffAt <= cutoff,
    'Invalid news input grant or decision cutoff');
    const claimed = channels(grant.channelRefs);
    await producer(input.ref,authorId);
    const windows = (manifest.dependencies ?? []).filter(ref => ref.kind === 'news.window');
    requireRight(windows.length === 1 && windows[0].schemaVersion === 'sesame.news.window/1', 'The news grant requires one direct immutable window');
    const ref = windows[0], allowedWindow = canonical(ref), owner = await producer(ref, newsId);
    requireRight(owner.digest === grant.sourceRevision, 'News package revision differs from the recorded grant');
    await checkReferences(row.refs, allowedWindow);
    const window = await record(ref), frozen = window.manifest;
    requireRight(frozen.kind === 'news.window' && frozen.schemaVersion === ref.schemaVersion && frozen.content?.type === 'news.window',
      'News publisher did not issue a frozen window');
    let scope = window.scope ?? frozen.content;
    if (scope.channelRefs === undefined && scope.dataCutoffAt === undefined) {
      // Earlier host manifests kept the scope only in the immutable window file.
      const file = frozen.blobs.find(blob=>blob.path==='window.json');
      requireRight(file && file.size <= 32*1024*1024, 'Legacy news window scope cannot be verified');
      const bytes = await readBytes(host,ref,'window.json',signal);
      try { scope = JSON.parse(bytes).manifest; } catch { throw deny('Invalid legacy news window manifest'); }
    }
    requireRight(scope?.dataCutoffAt === grant.dataCutoffAt && canonical(channels(scope.channelRefs)) === canonical(claimed),
      'News grant differs from the source window');
    window.scope = {channelRefs:scope.channelRefs,dataCutoffAt:scope.dataCutoffAt};
    const key = canonical(grant);
    if (!authorized.has(key)) { await assertNewsUse(host,grant,signal); authorized.add(key); }
    return {manifest,allowedWindow};
  }
  async function checkFile(text, allowedWindow) {
    if (!/^\s*[\[{]/.test(text)) return;
    let json;
    try { json = JSON.parse(text); } catch { return; }
    const {refs,inlineNews}=newsReferences(json);
    requireRight(!inlineNews,'Model evidence contains embedded raw news');
    await checkReferences(refs, allowedWindow);
  }
  return {admit,checkFile};
}

export async function loadDecisionInputs(host, request, signal) {
  const inputs = [], policy = inputPolicy(host,signal); let size = 0;
  for (const input of request.inputs) {
    signal?.throwIfAborted();
    const {manifest,allowedWindow} = await policy.admit(input,request.dataCutoffAt?.unixMs);
    const payload = { ref: input.ref, availableAt: input.availableAt, content: manifest.content, provenance: manifest.provenance ?? null };
    if (input.paths?.length) {
      payload.files = [];
      for (const path of input.paths) {
        const blob = manifest.blobs.find(blob => blob.path === path);
        check(blob && blob.size <= 1048576 && /^(application\/json|text\/)/.test(blob.mediaType), 'Frozen input must be bounded text or JSON');
        const bytes = await readBytes(host, input.ref, path, signal);
        check(bytes.length <= 1048576, 'Input blob exceeds 1 MiB');
        const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        await policy.checkFile(content,allowedWindow);
        payload.files.push({ path, content, digest: blob.digest });
      }
    }
    size += Buffer.byteLength(JSON.stringify(payload)); check(size <= 1048576, 'Combined decision inputs exceed 1 MiB'); inputs.push(payload);
  }
  return inputs;
}

export function activateDecisions(host) {
  const key = host.context.storageRoot;
  if (instances.has(key)) return { ready: true };
  const records = new DecisionRecords(join(key, 'decisions'));
  const services = { records,
    models: async signal => (await host.data.query({ source: { providerId: 'host#models', revision: 'host:2' }, input: {}, limit: 200 }, { signal })).items,
    readInputs: (request, signal) => loadDecisionInputs(host, request, signal),
    verifyRefs: async refs => { for (const ref of refs) await host.resources.read(ref, { part: 'manifest' }); },
    complete: async (request, signal) => {
      const { requestId, ...value } = request;
      const grants = new Map(value.input.inputs.filter(item=>item.content?.newsAccess).map(item=>
        [canonical(item.content.newsAccess),item.content.newsAccess]));
      for (const grant of grants.values()) await assertNewsUse(host,grant,signal);
      const input = Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined));
      const result = await host.capabilities.invoke('host.model.complete', input, { signal, operationId: `strategy-model:${requestId}` });
      check(result.type === 'result', 'Decision model must return an immediate result'); return result.value;
    },
    emit: payload => host.events.emit({ topic: 'workspace.strategy.decision', payload }),
  };
  try { instances.set(key, new AgentDecisionService(services)); }
  catch (error) { records.close(); throw error; }
  return { ready: true, storage: 'plugin-private-sqlite' };
}

export function decisionService(host) {
  const value = instances.get(host.context.storageRoot);
  check(value && !value.closed, 'Strategy decision service is not active'); return value;
}

export async function disposeDecisions(host) {
  const key = host.context.storageRoot, value = instances.get(key);
  if (!value) return { closed: true };
  if (value.bridgePromise) await value.bridgePromise.catch(() => {});
  await value.bridge?.close(); await value.close(); value.records.close(); instances.delete(key); return { closed: true };
}
