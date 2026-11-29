// These declarations describe this endpoint and access method, independently of content rights.
const requirements = {
  registration: ['none', 'required', 'conditional', 'unknown'],
  authentication: ['none', 'api_key', 'bearer', 'signed_key', 'oauth', 'session', 'sdk_login', 'unknown'],
  vendorFee: ['none', 'free_tier', 'paid', 'unknown'],
  extraClientInstall: [true, false, null],
  vendorSdkRequired: [true, false, null],
  runtimeDependency: ['sesame', 'external_service', 'local_python', 'browser_session', 'unknown'],
  identityHeaderRequired: [true, false, null],
  accessSurface: ['official_feed', 'official_api', 'public_web', 'bridge_instance', 'unknown'],
};

export function publicMetadata({surface, references, checkedAt = null, reachability = 'untested', identityHeaderRequired = false}) {
  return {
    accessRequirements: {
      registration: 'none', authentication: 'none', vendorFee: 'none', extraClientInstall: false,
      vendorSdkRequired: false, runtimeDependency: 'sesame', identityHeaderRequired, accessSurface: surface,
    },
    evidence: {checkedAt, kind: reachability === 'untested' ? 'documentation' : 'http_probe',
      endpointReachability: reachability, referenceUrls: references},
  };
}

function referenceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password
    && ![...url.searchParams.keys()].some(key => /token|password|signature|api.?key|secret/i.test(key));
}

export function connectorMetadata(description, requireThat) {
  const validate = ok => requireThat(ok, 'UNSUPPORTED_CONNECTOR', 'Invalid connector access requirements or verification evidence.');
  const supplied = description.accessRequirements ?? {};
  validate(typeof supplied === 'object' && !Array.isArray(supplied) && Object.keys(supplied).every(k => Object.hasOwn(requirements, k)));
  const accessRequirements = {};
  for (const [key, values] of Object.entries(requirements)) {
    const value = Object.hasOwn(supplied, key) ? supplied[key] : values.at(-1);
    validate(values.includes(value));
    accessRequirements[key] = value;
  }
  const evidence = description.evidence ?? {checkedAt: null, kind: null, endpointReachability: 'untested', referenceUrls: []};
  validate(typeof evidence === 'object' && !Array.isArray(evidence)
    && Object.keys(evidence).every(k => ['checkedAt', 'kind', 'endpointReachability', 'referenceUrls'].includes(k))
    && (evidence.checkedAt === null || (Number.isSafeInteger(evidence.checkedAt) && evidence.checkedAt >= 0))
    && [null, 'documentation', 'source_review', 'http_probe'].includes(evidence.kind)
    && ['reachable', 'blocked', 'untested'].includes(evidence.endpointReachability)
    && Array.isArray(evidence.referenceUrls) && evidence.referenceUrls.length <= 32 && evidence.referenceUrls.every(referenceUrl)
    && (evidence.endpointReachability === 'untested' || (evidence.kind === 'http_probe' && evidence.checkedAt !== null)));
  return {accessRequirements, evidence};
}

export function isAnonymousNoFee({accessRequirements: a}) {
  return a.registration === 'none' && a.authentication === 'none' && a.vendorFee === 'none'
    && a.extraClientInstall === false && a.vendorSdkRequired === false && a.runtimeDependency === 'sesame';
}
