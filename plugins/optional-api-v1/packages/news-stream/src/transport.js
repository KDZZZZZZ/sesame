import { digest, integer, NewsError, requireThat } from './connectors/registry.js';

export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(String(value)) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(Number.MAX_SAFE_INTEGER - now, Math.ceil(ms)) : 0;
}

export function remoteFailure(error) {
  if (error instanceof NewsError) return error;
  const status = error?.status ?? error?.statusCode;
  if (status === 429 || error?.code === 'RATE_LIMITED') {
    const failure = new NewsError('RATE_LIMITED', 'The source request quota is currently exhausted.', {retryable: true});
    failure.retryAfterMs = Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : retryAfterMs(error.retryAfter);
    return failure;
  }
  if (status === 401 || status === 403 || error?.code === 'PERMISSION_DENIED') {
    return new NewsError('PERMISSION_DENIED', 'The source rejected the current authorization.');
  }
  const failure = new NewsError('SOURCE_UNAVAILABLE', 'The source could not complete this request.', {retryable: true});
  if (Number.isFinite(error?.retryAfterMs)) failure.retryAfterMs = Math.max(0,error.retryAfterMs);
  return failure;
}

// Connector exceptions can contain complete request URLs, auth headers or response bodies.
// Map the error from an adapter invocation into a controlled diagnostic before it reaches SQLite or a tool.
export function adapterFailure(error) {
  const candidate = remoteFailure(error);
  const messages = {
    RATE_LIMITED:'The source request quota is currently exhausted.',
    PERMISSION_DENIED:'The source rejected the current authorization.',
    MISSING_CONFIGURATION:'The selected source requires a valid configuration or its declared local runtime.',
    CONTRACT_CHANGED:'The upstream response no longer matches the registered adapter.',
    RESOURCE_BUDGET:'The source response exceeds the permitted resource budget.',
    HISTORY_UNAVAILABLE:'The requested upstream history is unavailable.',
    CONTENT_UNAVAILABLE:'The requested source content is unavailable.',
    SOURCE_CONFLICT:'Another webhook or polling client owns the source updates.',
    SOURCE_UNAVAILABLE:'The source could not complete this request.'
  };
  const code = Object.hasOwn(messages,candidate.code) ? candidate.code : 'SOURCE_UNAVAILABLE';
  const safe = new NewsError(code,messages[code],{retryable:['RATE_LIMITED','SOURCE_UNAVAILABLE','SOURCE_CONFLICT'].includes(code)});
  if (Number.isSafeInteger(candidate.retryAfterMs) && candidate.retryAfterMs >= 0) safe.retryAfterMs = candidate.retryAfterMs;
  return safe;
}

// Set a deadline even for third-party adapters which fail to observe an abort signal.
export async function boundedCall(fn, parentSignal, timeoutMs, onLateValue) {
  const controller = new AbortController();
  const stop = () => controller.abort(parentSignal?.reason ?? new NewsError('CANCELLED', 'The operation was cancelled.'));
  const timeout = setTimeout(() => controller.abort(new NewsError('SOURCE_UNAVAILABLE', 'The source request timed out.', {retryable: true})), Math.max(1, Math.min(2147483647, timeoutMs)));
  if (parentSignal?.aborted) stop();
  else parentSignal?.addEventListener('abort', stop, {once:true});
  let onAbort;
  try {
    controller.signal.throwIfAborted();
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, {once:true});
    });
    const request = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return fn(controller.signal);
    }).then(value => {
      if (controller.signal.aborted && onLateValue) Promise.resolve().then(() => onLateValue(value)).catch(() => {});
      return value;
    });
    return await Promise.race([request, cancelled]);
  } finally {
    clearTimeout(timeout);
    parentSignal?.removeEventListener('abort', stop);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

export async function conditionalGet({url, allowedOrigins, headers = {}, checkpoint = {}, maxBytes = 4 * 1024 * 1024,
  signal, timeoutMs = 30000, fetchImpl = fetch, now = Date.now}) {
  const address = endpoint(url,allowedOrigins,'https:');
  integer(maxBytes, 1, Number.MAX_SAFE_INTEGER, 'maxBytes');
  const requestHeaders = new Headers(headers);
  if (checkpoint?.etag) requestHeaders.set('If-None-Match', checkpoint.etag);
  if (checkpoint?.lastModified) requestHeaders.set('If-Modified-Since', checkpoint.lastModified);
  return boundedCall(async requestSignal => {
    let response;
    try { response = await fetchImpl(address, {headers: requestHeaders, signal:requestSignal, redirect:'error'}); }
    catch (error) { throw remoteFailure(error); }
    const prior = response.status === 304 ? checkpoint : null;
    const nextCheckpoint = {etag:response.headers.get('etag') ?? prior?.etag ?? null,
      lastModified:response.headers.get('last-modified') ?? prior?.lastModified ?? null};
    if (response.status === 304) return {notModified:true, bytes:Buffer.alloc(0), nextCheckpoint, mediaType:null};
    const reject = async error => { await response.body?.cancel().catch(() => {}); throw error; };
    if (!response.ok) {
      const error = remoteFailure({status:response.status});
      if (error.code === 'RATE_LIMITED' || response.status === 503) error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'), now());
      return reject(error);
    }
    if (Number(response.headers.get('content-length')) > maxBytes) return reject(new NewsError('RESOURCE_BUDGET', 'Response exceeds the byte budget.'));
    const chunks = [];
    let bytes = 0;
    const reader = response.body?.getReader();
    try {
      while (reader) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new NewsError('RESOURCE_BUDGET', 'Response exceeds the byte budget.');
        }
        chunks.push(Buffer.from(part.value));
      }
    } finally { reader?.releaseLock(); }
    return {notModified:false, bytes:Buffer.concat(chunks, bytes), nextCheckpoint, mediaType:response.headers.get('content-type')};
  }, signal, timeoutMs);
}

// An authenticated tools/list response is compared with a digest pinned by adapter code.
export function checkedMcpTools(tools, names, expectedDigest) {
  requireThat(Array.isArray(tools) && Array.isArray(names) && names.length && new Set(names).size === names.length,
    'UNSUPPORTED_CONNECTOR', 'Incomplete MCP tool declaration.');
  const selected = names.map(name => {
    const matches = tools.filter(tool => tool?.name === name);
    requireThat(matches.length === 1 && matches[0].inputSchema, 'UNSUPPORTED_CONNECTOR', 'A declared MCP tool is unavailable.');
    return {name, inputSchema:matches[0].inputSchema, outputSchema:matches[0].outputSchema ?? null};
  });
  requireThat(digest(selected) === expectedDigest, 'CONTRACT_CHANGED', 'The authenticated MCP schemas do not match the pinned adapter contract.');
  return selected;
}
function endpoint(url, origins, protocol) {
  let result;
  try { result = new URL(url); } catch { throw new NewsError('INVALID_INPUT','Invalid transport URL.'); }
  requireThat(result.protocol === protocol && !result.username && !result.password && !result.hash
    && Array.isArray(origins) && origins.includes(result.origin),'PERMISSION_DENIED','The endpoint is outside the configured secure origins.');
  return result;
}

// The connector translates protocol data into its own RawEnvelope. Comment heartbeats never advance a cursor.
export async function openSse({url,allowedOrigins,headers={},lastEventId='',decode,signal,timeoutMs=30000,
  maxFrameBytes=1024*1024,fetchImpl=fetch}) {
  const address = endpoint(url,allowedOrigins,'https:');
  requireThat(typeof decode === 'function','UNSUPPORTED_CONNECTOR','SSE requires a registered event decoder.');
  integer(maxFrameBytes,1,2147483647,'maxFrameBytes');
  const session = new AbortController();
  const lifetime = signal ? AbortSignal.any([session.signal,signal]) : session.signal;
  const requestHeaders = new Headers(headers);
  requestHeaders.set('accept','text/event-stream');
  if (lastEventId) requestHeaders.set('last-event-id',lastEventId);
  let response;
  try {
    response = await boundedCall(s => fetchImpl(address,{headers:requestHeaders,signal:AbortSignal.any([s,lifetime]),redirect:'error'}),
      lifetime,timeoutMs,r => r.body?.cancel());
  } catch (e) { session.abort();throw adapterFailure(e); }
  if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream' || !response.body) {
    await response.body?.cancel().catch(() => {});
    const fail = remoteFailure({status:response.status,retryAfter:response.headers.get('retry-after')});
    session.abort();
    throw fail;
  }
  const reader = response.body.getReader();
  let closing;
  function close() {
    if (!closing) {
      lifetime.removeEventListener('abort',close);
      session.abort();
      closing = reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
    }
    return closing;
  }
  lifetime.addEventListener('abort',close,{once:true});
  if (lifetime.aborted) await close();
  async function* events() {
    const decoder = new TextDecoder();
    let buffer = '', id = lastEventId, name = '', size = 0, retryMs = null, skipLF = false;
    let data = [];
    try {
      for (;;) {
        lifetime.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break; // An incomplete final event has no dispatch boundary.
        buffer += decoder.decode(chunk.value,{stream:true});
        if (skipLF && buffer.length) {
          if (buffer.startsWith('\n')) buffer=buffer.slice(1);
          skipLF=false;
        }
        let end;
        while ((end = buffer.search(/[\r\n]/)) >= 0) {
          const line = buffer.slice(0,end);
          const cr = buffer[end] === '\r';
          buffer=buffer.slice(end+1);
          if (cr && !buffer.length) skipLF=true;
          else if (cr && buffer.startsWith('\n')) buffer=buffer.slice(1);
          if (!line.length) {
            if (data.length) yield await decode({data:data.join('\n'),event:name || 'message',id,retryMs});
            data = [];name = '';size = 0;
          } else if (line.startsWith(':')) {
            requireThat(Buffer.byteLength(line)<=maxFrameBytes,'RESOURCE_BUDGET','SSE comment exceeds the frame budget.');
            yield {type:'heartbeat'};
          } else {
            size += Buffer.byteLength(line)+1;
            requireThat(size<=maxFrameBytes,'RESOURCE_BUDGET','SSE event exceeds the frame budget.');
            const separator = line.indexOf(':');
            const field = separator<0 ? line : line.slice(0,separator);
            const value = separator<0 ? '' : line.slice(separator+1).replace(/^ /,'');
            if (field === 'data') data.push(value);
            if (field === 'event') name=value;
            if (field === 'id' && !value.includes('\0')) id=value;
            if (field === 'retry' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) retryMs=Number(value);
          }
        }
        requireThat(size + Buffer.byteLength(buffer)<=maxFrameBytes+1,'RESOURCE_BUDGET','SSE line exceeds the frame budget.');
      }
    } finally {
      await close();
    }
  }
  return {events:events(),close};
}

export async function openWebSocket({url,allowedOrigins,protocols=[],signal,decode,onOpen,heartbeat,heartbeatIntervalMs,
  maxPending=128,maxBufferedBytes=8*1024*1024,maxFrameBytes=1024*1024,timeoutMs=30000,Socket=globalThis.WebSocket}) {
  const address = endpoint(url,allowedOrigins,'wss:');
  requireThat(typeof Socket === 'function' && typeof decode === 'function','UNSUPPORTED_TRANSPORT','WebSocket requires a socket and an event decoder.');
  integer(maxPending,1,65536,'maxPending');
  integer(maxBufferedBytes,1,2147483647,'maxBufferedBytes');
  integer(maxFrameBytes,1,maxBufferedBytes,'maxFrameBytes');
  if (heartbeat) integer(heartbeatIntervalMs,1,2147483647,'heartbeatIntervalMs');
  signal?.throwIfAborted();
  let socket;
  try { socket = new Socket(address.href,protocols); }
  catch (error) { throw adapterFailure(error); }
  socket.binaryType = 'arraybuffer';
  const queue = [];
  let buffered = 0, wake, ping, finished = false, failure;
  let didOpen, openFailed;
  const opened = new Promise((resolve,reject) => {didOpen=resolve;openFailed=reject;});
  opened.catch(() => {});
  const start = () => didOpen();
  const notify = () => { wake?.();wake=null; };
  function close(reason) {
    if (finished) return;
    finished = true;
    if (reason instanceof NewsError) failure=reason;
    else {queue.length=0;buffered=0;}
    clearInterval(ping);
    signal?.removeEventListener('abort',onAbort);
    for (const [name,fn] of listeners) socket.removeEventListener(name,fn);
    if (socket.readyState<=1) {try {socket.close();} catch {}}
    openFailed(failure ?? new NewsError('SOURCE_UNAVAILABLE','The socket closed during connection.',{retryable:true}));
    notify();
  }
  const onAbort = () => close(new NewsError('CANCELLED','The socket was cancelled.'));
  const broken = () => close(new NewsError('SOURCE_UNAVAILABLE','The upstream socket disconnected.',{retryable:true}));
  function message(e) {
    const value = e.data;
    const bytes = typeof value === 'string' ? Buffer.byteLength(value) : value?.byteLength ?? value?.size;
    if (!Number.isSafeInteger(bytes) || bytes>maxFrameBytes || queue.length>=maxPending || bytes+buffered>maxBufferedBytes) {
      queue.length=0;buffered=0;
      return close(new NewsError('SUBSCRIPTION_OVERFLOW','The connector receive buffer overflowed. Reconnect from the last durable checkpoint.'));
    }
    queue.push({value,bytes});
    buffered+=bytes;
    notify();
  }
  const listeners = [['open',start],['message',message],['close',broken],['error',broken]];
  for (const [name,fn] of listeners) socket.addEventListener(name,fn);
  signal?.addEventListener('abort',onAbort,{once:true});
  if (socket.readyState===1) start();
  try {
    await boundedCall(async s => {await opened; s.throwIfAborted(); if (onOpen) await onOpen(socket,s);},signal,timeoutMs);
  } catch (e) {close();throw adapterFailure(e);}
  if (heartbeat) {
    let sending=false;
    ping=setInterval(() => {
      if (sending || finished) return;
      sending=true;
      Promise.resolve().then(() => heartbeat(socket)).catch(broken).finally(() => {sending=false;});
    },heartbeatIntervalMs);
    ping.unref?.();
  }
  async function* events() {
    try {
      for (;;) {
        if (queue.length) {
          const item = queue.shift();
          buffered -= item.bytes;
          yield await decode(item.value);
        } else if (finished) {
          if (failure) throw failure;
          return;
        } else await new Promise(resolve => {wake=resolve;});
      }
    } finally {close();}
  }
  return {events:events(),close};
}


