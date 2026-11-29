export function check(condition, message, code = 'INVALID_ARGUMENT') {
  if (!condition) throw Object.assign(new Error(message), { code });
}

export function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const millis = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === value;
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  return dateOnly(value.slice(0, 10)) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

export function candidate(data, response, {
  observed, available = null, basis = 'unknown', contentAvailable = response.source.retrieved_at, source = response.source.url,
}) {
  return { data, source_url: source, observed_at: observed ?? null, available_at: available,
    availability: basis, content_available_at: contentAvailable, retrieved_at: response.source.retrieved_at };
}
