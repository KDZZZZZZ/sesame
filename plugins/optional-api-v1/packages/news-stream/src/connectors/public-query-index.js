import {conditionalGet} from '../transport.js';
import {canonical, digest, NewsError, requireThat, validateInput, withPinnedFetch} from './registry.js';
import {publicMetadata} from './public-metadata.js';

const retained = {raw:false,text:false};
const publicStatistics = {title:true,sourceUrl:true,structuredFacts:true,raw:false,text:false,provenance:false};

// All three sources enumerate a recent index. No cursor or array length establishes complete history.
export function publicQueryIndex(spec, fetchImpl) {
  const profile = spec.profile ?? null;
  const channelInputSchema = spec.channelInputSchema ?? {type: 'object', additionalProperties: false, required: ['kind', ...Object.keys(spec.fields)],
    properties: {kind: {const: spec.kind}, ...spec.fields}};
  const sourceInputSchema = {type: 'object', additionalProperties: false, required: ['connectorId', 'label', 'configurationProfileId'],
    properties: {connectorId: {const: spec.id}, label: {type: 'string', minLength: 1},
      configurationProfileId: profile ? {const: profile.id} : {type: 'null'}}};
  const adapter = {
    describe() {
      return {id: spec.id, version: '1', implementationState: 'implemented', transports: ['poll'], isolateSelectors: true,
        historyCapability: {supported: false, timeBases: []}, revisionCapability: {supported: true}, contentKinds: [spec.eventKind],
        minPollIntervalMs: spec.intervalMs, maxRequestsPerMinute: spec.rpm, sourceInputSchema, channelInputSchema,
        configurationProfiles: profile ? [profile] : [],
        ...publicMetadata({surface: 'official_api', references: spec.references, checkedAt: spec.checkedAt ?? null,
          reachability: spec.checkedAt ? 'reachable' : 'untested', identityHeaderRequired: Boolean(profile) && !spec.accessRequirements}),
        ...(spec.accessRequirements ? {accessRequirements:spec.accessRequirements} : {}),
        access: {collect: {status: 'allowed', basis: spec.access},
          readStored: {status: 'allowed', basis: 'Local reading of attributed public index or report fields.'},
          freeze: {status: 'allowed', basis: 'Private evidence snapshot of the retained fields.'},
          useInModel: spec.statisticsPolicy ? {status:'allowed',basis:spec.statisticsPolicy} :
            {status:'unknown',basis:'This index has no verified field-level model-use grant.'}}};
    },
    async poll({channels, checkpoint, configuration = {}, budget, signal, query = {}, reserveAdditional}) {
      const selector = channels?.[0]?.spec?.selector;
      validateInput(channelInputSchema, selector, 'selector');
      requireThat(channels.every(ch => canonical(ch.spec.selector) === canonical(selector)), 'INVALID_INPUT',
        'Each index request must contain one selector; the host schedules selectors independently.');
      const channelRefs = channels.map(ch => ch.ref);
      spec.validateSelector?.(selector);
      const resolved = spec.resolve ? await spec.resolve(selector,{configuration,fetchImpl,budget,signal,reserveAdditional}) : selector;
      const {url, headers, jsonBody} = spec.request(resolved, configuration, query);
      const previous = checkpoint?.selector === digest(selector) ? checkpoint : null;
      const post = jsonBody !== undefined;
      const request = post ? (address,init) => (fetchImpl ?? fetch)(address,{...init,method:'POST',body:JSON.stringify(jsonBody)}) : fetchImpl;
      const page = await conditionalGet({url, allowedOrigins: [spec.origin], headers: {Accept: 'application/json', ...(post ? {'Content-Type':'application/json'} : {}), ...headers},
        checkpoint: post ? {} : previous?.http, maxBytes: budget?.maxBytes, timeoutMs: budget?.maxDurationMs, signal, fetchImpl:request});
      const evidence = {channelRefs, itemCount: 0, providerTotal: null, upstreamCursor: null, terminalReason: null};
      if (page.notModified) {
        requireThat(previous?.http?.etag || previous?.http?.lastModified, 'SOURCE_UNAVAILABLE', '304 without a prior index representation.');
        return {envelopes: [], notModified: true, windowGap: false, coverageEvidence: evidence,
          nextCheckpoint: {...previous, http: page.nextCheckpoint}};
      }
      let payload;
      try { payload = JSON.parse(page.bytes.toString('utf8')); }
      catch { throw new NewsError('SOURCE_UNAVAILABLE', 'The selected public index did not return JSON.', {retryable: true}); }
      spec.validatePayload?.(payload);
      const events = spec.events(payload, resolved,query);
      const rights = spec.rights ?? {retain:retained,useInModel:spec.statisticsPolicy ? publicStatistics : false};
      const envelopes = events.map(event => ({event: {...event, kind: spec.eventKind}, rights, channelRefs}));
      const ids = events.map(event => digest(event.providerEventId ?? event.sourceUrl).slice(0, 24));
      const old = previous?.ids ?? [];
      const observed = new Set(ids);
      const windowGap = Boolean(old.length && ids.length && !old.some(id => observed.has(id)));
      const terminalReason = spec.providerResultCap === envelopes.length ? 'provider_cap' : 'rolling_limit';
      return {envelopes, bytesRead: page.bytes.length, windowGap,
        coverageEvidence: {...evidence, itemCount: envelopes.length, terminalReason,...spec.pageEvidence?.(payload,query,envelopes.length)},
        nextCheckpoint: {selector: digest(selector), http: page.nextCheckpoint, ids: ids.length ? [...observed] : old}};
    },
  };
  if (spec.validateSelector) adapter.validateSelector=spec.validateSelector;
  return withPinnedFetch(adapter,spec.querySchema);
}
