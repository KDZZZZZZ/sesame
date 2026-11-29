import { Value } from '@sesame/plugin-sdk/schema/value';
import { canonical, digest as taggedDigest, plain } from '../normalize.js';
import { connectorMetadata } from './public-metadata.js';

export {canonical};

export const operations = ['collect', 'readStored', 'freeze', 'useInModel'];
const timeBases = ['publishedAt', 'sourceUpdatedAt'];
const own = (value, field) => Object.hasOwn(value, field);
export const object = plain;

export class NewsError extends Error {
  constructor(code, message, {path, nextAction = null, retryable = false} = {}) {
    super(message);
    this.code = code;
    this.detail = {code, message, retryable, fieldErrors: path ? [{path, message}] : [], nextAction, evidenceRefs: []};
  }
}

export function requireThat(condition, code, message, options) {
  if (!condition) throw new NewsError(code, message, options);
}

export function closed(value, fields, required = fields, path = 'input') {
  requireThat(object(value) && Object.keys(value).every(key => fields.includes(key))
    && required.every(key => own(value, key)), 'INVALID_INPUT', 'Missing or unexpected fields.', {path});
}

export function identifier(value, path = 'id', limit = 512) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    // eslint-disable-next-line no-control-regex -- Public identifiers cannot contain ASCII control characters.
    && !/[\u0000-\u001f\u007f]/u.test(value), 'INVALID_INPUT', 'Invalid identifier.', {path});
  return value;
}

export function integer(value, min, max, path) {
  requireThat(Number.isSafeInteger(value) && value >= min && value <= max, 'INVALID_INPUT', 'Integer outside supported bounds.', {path});
  return value;
}

export function entity(ref) {
  closed(ref, ['id', 'revision']);
  identifier(ref.id);
  integer(ref.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
  return ref;
}

export function digest(value) {
  return taggedDigest(value).slice('sha256:'.length);
}

function secretField(key) {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['apikey', 'key', 'pass', 'pwd', 'authorization', 'auth', 'header', 'headers', 'cookie', 'user', 'username', 'uid', 'signature', 'sig'].includes(name)
    || /apikey|password|passwd|credential|secret|token|sessionid|privatekey|accesskey|authorization|headers$/.test(name);
}

// The public selector is retained with its channel revision. Credentials may only arrive through the configured profile.
export function publicValue(value) {
  function walk(item, depth) {
    requireThat(depth < 24, 'INVALID_INPUT', 'Selector exceeds the supported nesting depth.');
    if (typeof item === 'string') {
      requireThat(!/^\s*(?:Bearer|Basic)\s+\S+/i.test(item), 'INVALID_INPUT', 'Authentication values belong to a configuration profile.');
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(item)) {
        let url;
        try { url = new URL(item); } catch { throw new NewsError('INVALID_INPUT', 'Invalid selector URL.'); }
        requireThat(!url.username && !url.password && !url.hash && ![...url.searchParams.keys()].some(secretField),
          'INVALID_INPUT', 'Selector URL contains credentials or a fragment.');
      }
    } else if (Array.isArray(item)) {
      item.forEach(child => walk(child, depth + 1));
    } else if (object(item)) {
      for (const [key, child] of Object.entries(item)) {
        requireThat(!secretField(key) && !['__proto__', 'prototype', 'constructor'].includes(key),
          'INVALID_INPUT', 'Authentication and reserved fields are not accepted in public inputs.');
        walk(child, depth + 1);
      }
    } else {
      requireThat(item === null || typeof item === 'boolean' || Number.isFinite(item), 'INVALID_INPUT', 'Expected JSON data.');
    }
  }
  walk(value, 0);
  requireThat(Buffer.byteLength(JSON.stringify(value)) <= 65536, 'INVALID_INPUT', 'Public definition exceeds 64 KiB.');
}

export function validateInput(schema, value, path) {
  let valid = false;
  try { valid = Value.Check(schema, value); } catch { /* unsupported self-description */ }
  requireThat(valid, 'INVALID_INPUT', 'Value does not match the registered connector schema.', {path});
}

export function normalizeAccess(input) {
  return Object.fromEntries(operations.map(key => {
    const right = input?.[key];
    const valid = object(right) && ['allowed', 'denied', 'unknown'].includes(right.status)
      && typeof right.basis === 'string' && right.basis.trim().length > 0;
    return [key, valid ? {status: right.status, basis: right.basis.slice(0, 512)} : {status: 'unknown', basis: 'No verified grant.'}];
  }));
}

function normalizeDescription(adapter) {
  requireThat(typeof adapter?.describe === 'function', 'UNSUPPORTED_CONNECTOR', 'A connector must describe its interface.');
  const d = structuredClone(adapter.describe());
  identifier(d?.id, 'connectorId');
  identifier(d.version, 'version');
  requireThat(['implemented', 'verified'].includes(d.implementationState), 'UNSUPPORTED_CONNECTOR', 'Only executable connectors can be registered.');
  requireThat(Array.isArray(d.transports) && d.transports.length > 0 && d.transports.every(t =>
    (t === 'poll' && typeof adapter.poll === 'function') || (t === 'push' && typeof adapter.openStream === 'function')),
    'UNSUPPORTED_TRANSPORT', 'A declared transport requires its corresponding method.');
  requireThat(object(d.historyCapability) && typeof d.historyCapability.supported === 'boolean'
    && Object.keys(d.historyCapability).every(k => ['supported','timeBases'].includes(k))
    && Array.isArray(d.historyCapability.timeBases) && d.historyCapability.timeBases.every(b => timeBases.includes(b))
    && (!d.historyCapability.supported || (d.historyCapability.timeBases.length && typeof adapter.backfillPage === 'function')),
    'UNSUPPORTED_CONNECTOR', 'Historical enumeration requires declared time bases and a backfill method.');
  requireThat(object(d.revisionCapability) && typeof d.revisionCapability.supported === 'boolean' && Object.keys(d.revisionCapability).length === 1
    && Array.isArray(d.contentKinds) && d.contentKinds.every(k => typeof k === 'string')
    && object(d.sourceInputSchema) && object(d.channelInputSchema) && Array.isArray(d.configurationProfiles),
    'UNSUPPORTED_CONNECTOR', 'Incomplete connector self-description.');
  const demand = d.onDemandCapability ?? {supported:false,inputSchema:null};
  requireThat(object(demand) && typeof demand.supported==='boolean' &&
    (demand.supported ? object(demand.inputSchema) && typeof adapter.onDemandFetch==='function' : !demand.inputSchema && !adapter.onDemandFetch),
    'UNSUPPORTED_CONNECTOR','Declared on-demand reads require a public query schema and executable method.');
  d.onDemandCapability=structuredClone(demand);
  for (const p of d.configurationProfiles) {
    identifier(p.id, 'profileId');
    requireThat(Array.isArray(p.fieldIds) && new Set(p.fieldIds).size === p.fieldIds.length,
      'UNSUPPORTED_CONNECTOR', 'Configuration profiles must declare their host field IDs.');
    p.fieldIds.forEach(id => identifier(id, 'fieldId'));
    requireThat(!p.fallbackEnvironment || Object.entries(p.fallbackEnvironment).every(([key,env])=>p.fieldIds.includes(key) && /^[A-Z][A-Z0-9_]*$/.test(env)),
      'UNSUPPORTED_CONNECTOR','Invalid fallback binding.');
    requireThat(!p.environment || (object(p.environment) && Object.entries(p.environment).every(
      ([key, env]) => p.fieldIds.includes(key) && typeof env === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(env))),
      'UNSUPPORTED_CONNECTOR', 'Invalid environment binding.');
  }
  requireThat(new Set(d.configurationProfiles.map(p => p.id)).size === d.configurationProfiles.length,
    'UNSUPPORTED_CONNECTOR', 'Repeated profile ID.');
  for (const key of ['minPollIntervalMs','maxRequestsPerMinute','heartbeatTimeoutMs','connectionLifetimeMs','overlapMs']) {
    if (d[key] !== undefined) integer(d[key], key === 'overlapMs' ? 0 : 1, 2147483647, key);
  }
  return structuredClone({...d, ...connectorMetadata(d, requireThat)});
}

// A single read of an already pinned selector. Adapters with pagination may declare a bounded query schema.
export const emptyQuery = {type:'object',properties:{},additionalProperties:false};
export function withPinnedFetch(adapter,inputSchema=emptyQuery) {
  return {...adapter,describe:()=>({...adapter.describe(),onDemandCapability:{supported:true,inputSchema}}),
    onDemandFetch(input) {
      validateInput(inputSchema,input.query,'query');
      return adapter.poll({...input,checkpoint:null});
    }};
}

export class ConnectorRegistry {
  #entries = new Map();
  #listeners = new Set();

  register(adapter) {
    const description = normalizeDescription(adapter);
    requireThat(!this.#entries.has(description.id), 'VERSION_CONFLICT', 'A connector with this ID is already registered.');
    const entry = {adapter, description};
    this.#entries.set(description.id, entry);
    this.#notify();
    return () => {
      if (this.#entries.get(description.id) !== entry) return;
      this.#entries.delete(description.id);
      this.#notify();
    };
  }

  get(id) {
    const entry = this.#entries.get(id);
    requireThat(entry, 'UNSUPPORTED_CONNECTOR', 'The requested connector is not installed.', {path: 'connectorId'});
    return entry;
  }

  list() { return [...this.#entries.values()]; }
  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #notify() { for (const listener of this.#listeners) listener(); }
}

export const connectorRegistry = new ConnectorRegistry();
export const registerConnector = adapter => connectorRegistry.register(adapter);

