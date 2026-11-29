import { readFileSync } from 'node:fs';
import { parseYaml } from '@sesame/plugin-sdk/surface';
import { credential, environmentNames } from '../configuration.js';
import { check, dateOnly, timestamp } from './common.js';

const options = parseYaml(readFileSync(new URL('../source-options.yaml', import.meta.url), 'utf8'), 'source-options.yaml');
check(options.version === 1 && options.sources, 'Invalid source registry.');
const profiles = new Map(Object.entries(options.sources).map(([id, profile]) => {
  check(/^[a-z][a-z0-9_-]*$/.test(id) && ['search', 'fetch', 'structured'].includes(profile.type)
    && profile.description && profile.fee && profile.fields, 'Invalid source profile: ' + id);
  if (profile.type === 'structured') {
    check(profile.kinds?.length && Array.isArray(profile.hosts) && ['saved_snapshot', 'filing_dates'].includes(profile.history ?? 'saved_snapshot'),
      'A structured source requires supported kinds, allowed hosts and a historical policy: ' + id);
  }
  return [id, { kinds: [], ...profile, id, provider: id }];
}));

export function profileFor(id, type) {
  const channel = profiles.get(id);
  check(channel && (!type || channel.type === type), 'Unsupported provider for this operation.');
  return channel;
}

export function describe() {
  return Array.from(profiles.values(), ({ id, provider, type, kinds, fee, fields, fallback_environment, description }) =>
    structuredClone({ id, provider, type, kinds, fee, fields, ...(fallback_environment && { fallback_environment }), description }));
}

export function status(context = {}) {
  return describe().map(channel => {
    const names = Object.keys(channel.fields);
    const configured = names.every(field => {
      try { credential(channel, field, context); return true; } catch { return false; }
    });
    return { ...channel, configured, required_environment_names: names.flatMap(field => environmentNames(channel, field, context.legacyMapping)) };
  });
}

// Each validated registry ID names one adjacent adapter. A caller cannot supply a module path or an origin.
function loadAdapter(channel) {
  return import(new URL(channel.id + '.js', import.meta.url).href);
}

export async function query(args, context) {
  const channel = profileFor(args.provider, context.type);
  const adapter = await loadAdapter(channel);
  return adapter.query(args, context);
}

export async function normalizeQuery(input, now) {
  const args = { ...input, limit: input.limit ?? 20 };
  check(Object.keys(input).every(key => ['kind', 'provider', 'symbol', 'cik', 'statement', 'period', 'metric', 'start', 'end', 'as_of', 'limit', 'parameters'].includes(key)),
    'Unexpected query field for the selected capability.');
  const eligible = [...profiles.values()].filter(channel => channel.type === 'structured' && channel.kinds.includes(args.kind));
  const defaultChannel = eligible.find(channel => channel.statements?.includes(args.statement)) ??
    eligible.find(channel => channel.default_for?.includes(args.kind));
  const channel = profileFor(args.provider ?? defaultChannel?.id, 'structured');
  check(channel.kinds.includes(args.kind), 'The provider does not support this research kind.');
  args.provider = channel.id;
  check(Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 100, 'limit must be 1..100.');
  for (const key of ['start', 'end']) {
    if (args[key] !== undefined) check(dateOnly(args[key]), key + ' must be a real YYYY-MM-DD date.');
  }
  check(!args.start || !args.end || args.start <= args.end, 'start must not follow end.');
  if (args.as_of !== undefined) {
    args.as_of = timestamp(args.as_of);
    check(args.as_of && Date.parse(args.as_of) <= now, 'as_of requires a valid timestamp with a timezone that is not in the future.');
  }
  if (args.symbol !== undefined) {
    check(typeof args.symbol === 'string' && /^[A-Za-z0-9^][A-Za-z0-9.^:_/-]{0,39}$/.test(args.symbol), 'Invalid single symbol.');
    args.symbol = args.symbol.toUpperCase();
  }
  if (args.cik !== undefined) check(typeof args.cik === 'string' && /^\d{1,10}$/.test(args.cik), 'Invalid SEC CIK.');
  if (args.metric !== undefined) check(typeof args.metric === 'string' && /^[A-Za-z][A-Za-z0-9:_-]{0,149}$/.test(args.metric), 'Invalid concept.');
  const adapter = await loadAdapter(channel);
  adapter.validate(args);
  return args;
}
