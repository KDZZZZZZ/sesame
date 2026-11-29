import { setTimeout as delay } from 'node:timers/promises';
import { digest } from './support.js';
import { decodeSource } from './fetch.js';
import { profileFor, query } from './channels/registry.js';
import { check } from './channels/common.js';
import { credential } from './configuration.js';

const sensitive = /^(?:api[_-]?key|access[_-]?token|token|authorization|password|secret)$/i;
const slots = new Map();

function publicURL(value) {
  try {
    const address = new URL(value);
    if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password) return null;
    // Deleting from a live URLSearchParams iterator can skip consecutive credential parameters.
    for (const key of [...address.searchParams.keys()]) if (sensitive.test(key)) address.searchParams.delete(key);
    address.hash = '';
    return address.href;
  } catch { return null; }
}

function redact(value, secrets) {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets) text = text.split(secret).join('[redacted]');
    return /^https?:\/\//i.test(text) ? publicURL(text) ?? '[invalid source URL]' : text;
  }
  if (Array.isArray(value)) return value.map(item => redact(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, sensitive.test(key) ? '[redacted]' : redact(item, secrets)]));
  return value;
}

// SEC's rate limit applies across instances and both official origins, including ticker resolution.
async function takeSlot(channel, signal) {
  if (!channel.interval_ms) return;
  const slot = slots.get(channel.id) ?? { pending: Promise.resolve(), next: 0 };
  slots.set(channel.id, slot);
  slot.pending = slot.pending.catch(() => {}).then(async () => {
    signal?.throwIfAborted();
    const wait = slot.next - Date.now();
    if (wait > 0) await delay(wait, undefined, { signal });
    signal?.throwIfAborted();
    slot.next = Date.now() + channel.interval_ms;
  });
  await slot.pending;
}

async function readBytes(response, maxBytes) {
  check(response.ok, 'Source request failed.', 'SOURCE_HTTP_' + response.status);
  const length = response.headers.get('content-length');
  check(!length || Number(length) <= maxBytes, 'Source response exceeds the byte limit.', 'SOURCE_TOO_LARGE');
  check(response.body?.getReader, 'Source body is unavailable.', 'SOURCE_PAYLOAD_INVALID');
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      check(size <= maxBytes, 'Source response exceeds the byte limit.', 'SOURCE_TOO_LARGE');
      chunks.push(Buffer.from(part.value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks);
}

function decodePayload(bytes, format, contentType) {
  if (format === 'text') {
    try { return decodeSource(bytes, contentType).text; }
    catch { check(false, 'Source text could not be decoded.', 'SOURCE_PAYLOAD_INVALID'); }
  }
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { check(false, 'Source did not return JSON.', 'SOURCE_PAYLOAD_INVALID'); }
  check(data && typeof data === 'object' && !data['Error Message'] && !data.error && !data.error_code, 'Source returned an error payload.', 'SOURCE_PAYLOAD_INVALID');
  return data;
}

export async function queryStructured(args, { now, fetch, timeoutMs, signal, ...configuration }) {
  const channel = profileFor(args.provider, 'structured'), sources = [];
  try {
    // Snapshot only this provider's credentials before any network access.
    const secrets = new Map(Object.keys(channel.fields).map(field => [field, credential(channel, field, configuration)]));
    const get = async (address, { headers = {}, maxBytes = 2 * 1024 * 1024, format = 'json' } = {}) => {
      check(address.protocol === 'https:' && channel.hosts.includes(address.hostname) && !address.username && !address.password
        && (!address.port || address.port === '443'), 'Unsupported source address.', 'SOURCE_ADDRESS_REJECTED');
      check(format === 'json' || format === 'text', 'Unsupported channel response format.', 'SOURCE_PAYLOAD_INVALID');
      check(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 16 * 1024 * 1024, 'Invalid source byte limit.', 'SOURCE_TOO_LARGE');
      await takeSlot(channel, signal);
      const controller = new AbortController(), abort = () => controller.abort(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Source timeout.')), timeoutMs);
      try {
        signal?.throwIfAborted();
        const accept = format === 'text' ? 'text/*,application/xml,application/xhtml+xml' : 'application/json';
        const response = await fetch(address, { method: 'GET', headers: { Accept: accept, ...headers }, signal: controller.signal, redirect: 'error' });
        const bytes = await readBytes(response, maxBytes);
        const data = decodePayload(bytes, format, response.headers.get('content-type') ?? '');
        controller.signal.throwIfAborted();
        const source = { url: publicURL(address.href), retrieved_at: new Date(now()).toISOString(), response_sha256: digest(bytes), response_bytes: bytes.length };
        sources.push(source);
        return { data, source };
      } catch (error) {
        signal?.throwIfAborted();
        if (controller.signal.aborted) check(false, 'Source timeout.', 'SOURCE_TIMEOUT');
        throw error;
      } finally {
        clearTimeout(timer);
        controller.abort();
        signal?.removeEventListener('abort', abort);
      }
    };
    const result = await query(args, { type: 'structured', credential: field => secrets.get(field), get, publicURL, now, signal });
    return { result, sources, redactResult: value => redact(value, [...secrets.values()]) };
  } catch (error) {
    signal?.throwIfAborted();
    // A provider error can quote the incoming URL or headers. Only closed error codes cross this boundary.
    const reason = /^SOURCE_(?:HTTP_\d{3}|CREDENTIAL_MISSING|TOO_LARGE|PAYLOAD_INVALID|ADDRESS_REJECTED|TIMEOUT)$/.test(error?.code ?? '') ? error.code : 'SOURCE_REQUEST_FAILED';
    return { reason, sources };
  }
}
