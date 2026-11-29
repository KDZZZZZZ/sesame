import { makeFlashConnector, restricted } from './china-flash.js';
import { cnTime, contract, headline, upstreamId, visibleText } from './china-wire.js';
import { profileFor } from '../source-options.js';
import { requireThat } from './registry.js';

const endpoint = 'https://www.jin10.com/flash_newest.js';
const economicFields = ['previous', 'consensus', 'actual'];
const profile = profileFor('jin10-public');
const terms = 'https://flash.jin10.com/agreement';

function grantAccess(confirmed) {
  const status = confirmed ? 'allowed' : 'unknown';
  const basis = confirmed
    ? 'The holder supplied a reference to written permission covering collection, local reading and evidence storage.'
    : 'Jin10 requires written permission for this use outside its own service.';
  return {
    collect:{status,basis}, readStored:{status,basis}, freeze:{status,basis},
    useInModel:{status:'unknown',basis:'Model use is outside the locally declared written grant.'},
  };
}

function requireGrant(configuration) {
  const reference = configuration?.[profile.fieldIds[0]];
  requireThat(typeof reference === 'string' && reference.trim().length > 0 && reference.length <= 8192 &&
    // eslint-disable-next-line no-control-regex -- A stored grant reference must be single-line printable text.
    !/[\u0000-\u001f\u007f]/.test(reference), 'MISSING_CONFIGURATION',
  'Configure a local reference to the holder’s written Jin10 permission for collection, reading and evidence storage.');
}

function economicFacts(data, title) {
  const facts = [];
  for (const field of economicFields) {
    const rawValue = data[field];
    if (typeof rawValue !== 'string' || !rawValue.length) continue;
    facts.push({name: title || field, rawValue, role: field, unit: typeof data.unit === 'string' ? data.unit : null,
      numericValue: /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(rawValue) ? rawValue : null});
  }
  return facts;
}

function record(row) {
  const id = upstreamId(row.id);
  const data = row.data;
  contract(data && typeof data === 'object' && !Array.isArray(data));
  contract(Object.hasOwn(row, 'time') && ['content', 'title', 'vip_title', 'name', 'pic', ...economicFields].some(k => Object.hasOwn(data, k)));
  const hidden = restricted(data.lock) || restricted(data.vip_level) || restricted(row.lock);
  const text = hidden ? '' : visibleText(data.content);
  const providedTitle = visibleText(hidden ? (data.vip_title || data.title) : (data.title || data.name));
  const facts = hidden ? [] : economicFacts(data, providedTitle);
  // Linked article cards contain only a teaser in this rolling file. A locked row
  // can advertise a public title but supplies no usable subscriber body.
  let status = providedTitle ? 'headline_only' : 'unavailable';
  if (facts.length) status = 'structured';
  if (text) status = row.type === 0 || row.type === '0' ? 'full_text' : 'excerpt';
  return {hidden, event: {
    providerEventId: id, ...cnTime(row.time), title: headline(providedTitle, text),
    sourceUrl: 'https://flash.jin10.com/detail/' + encodeURIComponent(id), text: text || null, structuredFacts: facts,
    content: {status, transformationVersion: 'jin10-public/1',
      availabilityReason: hidden ? 'subscription_required' : status === 'unavailable' ? 'no_public_text' : null},
  }};
}

const feedSpec = {
  id: 'jin10-public', kind: 'jin10.public_flash', publisher: '金十数据',
  origin: 'https://www.jin10.com', url: () => endpoint, paged: false, path: [],
  references: [endpoint, 'https://flash.jin10.com/', terms],
  unwrap(text) {
    const match = /^\s*var\s+newest\s*=\s*(\[[\s\S]*\])\s*;?\s*$/.exec(text);
    contract(match);
    return match[1];
  },
  metadata: () => ({next: null, total: null}), record,
};

export function createJin10Connector(options) {
  const feed = makeFlashConnector(feedSpec, options);
  return {
    describe() {
      const d = feed.describe();
      // Older saved sources have a null profile. The host resolves it to the same written grant.
      d.sourceInputSchema.properties.configurationProfileId = {enum:[null,profile.id]};
      return {...d, version:'2', allowAnonymous:true, defaultConfigurationProfileId:profile.id, requiresActiveGrant:true,
        configurationProfiles:[structuredClone(profile)], access:grantAccess(false),
        accessRequirements:{...d.accessRequirements,registration:'conditional',authentication:'none',vendorFee:'unknown'}};
    },
    async checkAccess({configuration} = {}) {
      requireGrant(configuration);
      return {access:grantAccess(true)};
    },
    async poll({configuration,...input} = {}) {
      requireGrant(configuration);
      return feed.poll(input);
    },
  };
}

export const connector = createJin10Connector();
