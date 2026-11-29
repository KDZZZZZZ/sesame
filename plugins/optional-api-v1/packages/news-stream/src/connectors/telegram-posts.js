import {profileFor} from '../source-options.js';
import {conditionalGet, remoteFailure, retryAfterMs} from '../transport.js';
import {NewsError, requireThat, validateInput} from './registry.js';

const origin = 'https://api.telegram.org';
const retentionMs = 24 * 60 * 60 * 1000;
const profile = profileFor('telegram-posts');
const selector = {type: 'object', additionalProperties: false, required: ['kind'],
  properties: {kind: {const: 'telegram.channel_posts'}}};
const access = {
  collect: {status: 'allowed', basis: 'Receive only channel updates delivered to the configured dedicated bot.'},
  readStored: {status: 'allowed', basis: 'Local access to channel and post identifiers and timing metadata.'},
  freeze: {status: 'denied', basis: 'A bot queue may include protected and private channels.'},
  useInModel: {status: 'denied', basis: 'Telegram channel updates from this bot are excluded from model input.'},
};
const rights = {retain: {raw: false, text: false}, freeze: false, useInModel: false};
const declaration = {
  id: 'telegram-posts', version: '1', implementationState: 'implemented', transports: ['poll'], exclusivePollProfile: true,
  historyCapability: {supported: false, timeBases: []}, revisionCapability: {supported: true}, contentKinds: ['social_post'],
  minPollIntervalMs: 60000, maxRequestsPerMinute: 6, configurationProfiles: [profile], access,
  accessRequirements: {registration: 'required', authentication: 'bearer', vendorFee: 'free_tier',
    extraClientInstall: false, vendorSdkRequired: false, runtimeDependency: 'sesame', identityHeaderRequired: false, accessSurface: 'official_api'},
  evidence: {checkedAt: null, kind: 'documentation', endpointReachability: 'untested',
    referenceUrls: ['https://core.telegram.org/bots/api#getupdates', 'https://core.telegram.org/bots/api#getwebhookinfo',
      'https://core.telegram.org/bots/faq', 'https://telegram.org/tos/bot-developers']},
  sourceInputSchema: {type: 'object', additionalProperties: false, required: ['connectorId', 'configurationProfileId', 'label'],
    properties: {connectorId: {const: 'telegram-posts'}, configurationProfileId: {const: profile.id}, label: {type: 'string', minLength: 1}}},
  channelInputSchema: selector,
};

function botIdentity(configuration) {
  const token = configuration?.[profile.fieldIds[0]];
  const match = typeof token === 'string' && /^([1-9]\d{0,18}):[A-Za-z0-9_-]{12,256}$/.exec(token);
  requireThat(match, 'MISSING_CONFIGURATION', 'Configure a valid dedicated bot token.');
  return {token, id: match[1]};
}

function timeMs(value) {
  requireThat(Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1000),
    'CONTRACT_CHANGED', 'Invalid Telegram post timestamp.');
  return value * 1000;
}

function postEvent(update) {
  const edited = Object.hasOwn(update, 'edited_channel_post');
  const post = edited ? update.edited_channel_post : update.channel_post;
  const chat = post?.chat;
  requireThat(chat?.type === 'channel' && Number.isSafeInteger(chat.id) && Number.isSafeInteger(post.message_id) && post.message_id > 0
    && typeof chat.title === 'string' && chat.title.trim(), 'CONTRACT_CHANGED', 'Telegram returned invalid channel post metadata.');
  const publicChannel = !post.has_protected_content && !chat.has_protected_content && !post.is_paid_post
    && typeof chat.username === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(chat.username);
  const sourceUrl = publicChannel ? 'https://t.me/' + chat.username + '/' + post.message_id : null;
  const channel = {id: String(chat.id), name: chat.title};
  return {providerEventId: chat.id + '/' + post.message_id, providerRevision: String(update.update_id),
    kind: 'social_post', title: chat.title + ' #' + post.message_id, changeKind: edited ? 'updated' : 'published',
    sourceUrl, publishedAt: timeMs(post.date), sourceUpdatedAt: post.edit_date == null ? null : timeMs(post.edit_date), publisher: channel,
    attribution: {feedPublisher: {id: 'telegram', name: 'Telegram'}, namedSource: {name: channel.name}, originalUrl: sourceUrl, contentType: 'community'},
    content: {status: 'headline_only', availabilityReason: 'channel_post_metadata_only'}};
}

export function createTelegramConnector({fetchImpl = fetch, now = Date.now} = {}) {
  async function call(method, identity, params, signal, budget) {
    const url = new URL('/bot' + identity.token + '/' + method, origin);
    url.search = new URLSearchParams(params);
    let status, retryHeader;
    const page = await conditionalGet({url, allowedOrigins: [origin], signal, now, maxBytes: budget?.maxBytes,
      timeoutMs: budget?.maxDurationMs, headers: {Accept: 'application/json'}, fetchImpl: async (address, options) => {
        const response = await fetchImpl(address, options);
        status = response.status;
        retryHeader = response.headers.get('retry-after');
        // Telegram also puts retry_after in its JSON error envelope. Read it through the same bounded transport.
        return [400, 401, 403, 404, 409, 429].includes(status)
          ? new Response(response.body, {status: 200, headers: response.headers}) : response;
      }});
    let payload;
    try { payload = JSON.parse(page.bytes.toString('utf8')); } catch { /* HTTP errors can have an empty or HTML body. */ }
    const code = status >= 400 ? status : payload?.error_code;
    if (code === 401 || code === 403 || code === 404) throw new NewsError('PERMISSION_DENIED', 'Telegram rejected the bot authorization.');
    if (code === 409) throw new NewsError('SOURCE_CONFLICT', 'Telegram reports an active webhook or competing poller.', {retryable: true});
    if (code === 429) throw remoteFailure({status: 429, retryAfterMs: Math.max(retryAfterMs(retryHeader, now()),
      Number.isSafeInteger(payload?.parameters?.retry_after) && payload.parameters.retry_after >= 0
        ? Math.min(payload.parameters.retry_after * 1000, Number.MAX_SAFE_INTEGER - now()) : 0)});
    requireThat(status === 200 && payload?.ok === true && Object.hasOwn(payload, 'result'),
      'SOURCE_UNAVAILABLE', 'Telegram did not return a successful Bot API result.', {retryable: true});
    return {result: payload.result, bytesRead: page.bytes.length};
  }
  return {
    describe: () => structuredClone(declaration),
    async checkAccess({configuration, signal}) {
      const {result} = await call('getWebhookInfo', botIdentity(configuration), {}, signal);
      requireThat(typeof result?.url === 'string', 'CONTRACT_CHANGED', 'Invalid Telegram webhook status.');
      requireThat(result.url === '', 'SOURCE_CONFLICT', 'The dedicated bot has an active webhook.', {retryable: true});
      const filters = result.allowed_updates;
      requireThat(filters == null || Array.isArray(filters), 'CONTRACT_CHANGED', 'Invalid Telegram subscription settings.');
      requireThat(!filters?.length || ['channel_post', 'edited_channel_post'].every(type => filters.includes(type)),
        'PERMISSION_DENIED', 'The existing bot subscription does not include both channel post update types.');
      return {access};
    },
    async poll({channels, configuration, checkpoint, budget, signal}) {
      requireThat(Array.isArray(channels) && channels.length, 'INVALID_INPUT', 'Select the dedicated bot channel stream.');
      for (const ch of channels) validateInput(selector, ch.spec?.selector, 'selector');
      const identity = botIdentity(configuration);
      if (checkpoint) requireThat(checkpoint.botId === identity.id, 'SOURCE_CONFLICT', 'The retained cursor belongs to a different bot.');
      const at = now();
      const stale = Boolean(checkpoint && (at < checkpoint.observedAt || at - checkpoint.observedAt >= retentionMs));
      const params = {limit: '100', timeout: '0'};
      if (!stale && checkpoint?.offset != null) {
        requireThat(Number.isSafeInteger(checkpoint.offset) && checkpoint.offset >= 1,
          'INVALID_INPUT', 'Invalid Telegram committed offset.');
        params.offset = String(checkpoint.offset);
      }
      // getUpdates only acknowledges IDs below the offset of this call. The host supplies the last committed checkpoint.
      const {result, bytesRead} = await call('getUpdates', identity, params, signal, budget);
      requireThat(Array.isArray(result) && result.length <= 100, 'CONTRACT_CHANGED', 'Telegram returned an invalid update list.');
      const channelRefs = channels.map(ch => ch.ref);
      const envelopes = [];
      let last = null;
      for (const update of result) {
        const id = update?.update_id;
        requireThat(Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(id + 1)
          && (last === null || id > last) && (params.offset == null || id >= checkpoint.offset),
        'CONTRACT_CHANGED', 'Telegram returned an invalid update sequence.');
        last = id;
        if (Object.hasOwn(update, 'channel_post') || Object.hasOwn(update, 'edited_channel_post')) {
          envelopes.push({event: postEvent(update), channelRefs, rights});
        }
      }
      return {envelopes, bytesRead, windowGap: stale,
        nextCheckpoint: {botId: identity.id, observedAt: at, offset: last === null ? null : last + 1},
        coverageEvidence: {channelRefs, itemCount: envelopes.length, providerTotal: null, upstreamCursor: null,
          terminalReason: result.length === 100 ? 'rolling_limit' : null}};
    },
  };
}
export const connector = createTelegramConnector();
