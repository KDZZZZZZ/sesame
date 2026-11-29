import { digest, requireThat } from './connectors/registry.js';
import { refs } from './normalize.js';

const terminalReasons = ['exhausted', 'rolling_limit', 'provider_cap', 'budget', 'rate_limit', 'blocked'];
const natural = value => Number.isSafeInteger(value) && value >= 0;

export function pageEvidence(batch, channels, observedAt) {
  const source = batch.coverageEvidence;
  if (!source && batch.windowGap !== true) return null;
  const permitted = channels.map(ch => ch.ref);
  const channelRefs = source?.channelRefs ? refs(source.channelRefs) : permitted;
  requireThat(channelRefs.every(r => permitted.some(p => p.id === r.id && p.revision === r.revision)),
    'SOURCE_UNAVAILABLE', 'Page observations must refer to channels selected by this collector.');
  const times = batch.envelopes.map(e => (e.event ?? e.normalized ?? e).publishedAt ?? e.declaredTimes?.publishedAt).filter(natural);
  const cursor = source?.upstreamCursor;
  return {
    observedAt, channelRefs, itemCount: natural(source?.itemCount) ? source.itemCount : batch.envelopes.length,
    providerTotal: natural(source?.providerTotal) ? source.providerTotal : null,
    oldestPublishedAt: natural(source?.oldestPublishedAt) ? source.oldestPublishedAt : times.reduce((a, b) => a === null || b < a ? b : a, null),
    newestPublishedAt: natural(source?.newestPublishedAt) ? source.newestPublishedAt : times.reduce((a, b) => a === null || b > a ? b : a, null),
    cursorDigest: cursor == null ? null : digest(cursor),
    terminalReason: terminalReasons.includes(source?.terminalReason) ? source.terminalReason : null,
    notModified: batch.notModified === true, windowGap: batch.windowGap === true,
  };
}
