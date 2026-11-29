const legacyFields = { fmp_api_key: 'fmp_key_env', sec_user_agent: 'sec_user_agent_env' };

// Older installations could select their own environment-variable names.
// Only these names are read from the retired database; secret values stay in the host environment.
export function environmentNames(channel, field, legacyMapping = {}) {
  const custom = legacyMapping?.[legacyFields[field]];
  const valid = name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name);
  // An explicit custom binding replaces the default alias, even when that custom variable is unset.
  const alias = valid(custom) ? custom : channel.fallback_environment?.[field];
  return [...new Set([channel.fields[field], alias].filter(valid))];
}

export function credential(channel, field, { env = process.env, legacyMapping } = {}) {
  const name = environmentNames(channel, field, legacyMapping).find(name => Object.hasOwn(env, name) && env[name]);
  const value = name && env[name];
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\r\n\0]/.test(value)) {
    throw Object.assign(new Error('A required source environment variable is unavailable.'), { code: 'SOURCE_CREDENTIAL_MISSING' });
  }
  return value.trim();
}
