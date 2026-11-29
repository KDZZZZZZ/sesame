import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTelegramConnector} from '../packages/news-stream/src/connectors/telegram-posts.js';
import {openNewsStore} from '../packages/news-stream/src/storage.js';
import {ConnectorRegistry} from '../packages/news-stream/src/connectors/registry.js';

const token = '123456:fixture_value_for_telegram_tests';
const configuration = {telegram_bot_token: token};
const ref = {id: 'dedicated-inbox', revision: 1};
const sourceRef = {id: 'dedicated-bot', revision: 1};
const channels = [{ref, spec: {selector: {kind: 'telegram.channel_posts'}}}];
const date = 1785111000;
const day = 86400000;
const chat = {id: -100100123, type: 'channel', title: 'Fixture channel', username: 'fixture_channel'};
const post = {chat, message_id: 3, date, text: 'unpublished fixture message body'};
const ok = result => Response.json({ok: true, result});

test('Telegram confirms only a committed batch on its next poll and recovers that cursor after reopening SQLite', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'news-telegram-'));
  let store = openNewsStore(dir);
  t.after(() => {store.close(); rmSync(dir, {recursive: true, force: true});});
  const updates = [
    {update_id: 17, channel_post: post},
    {update_id: 18, message: {text: 'private message not retained'}},
    {update_id: 19, edited_channel_post: {...post, edit_date: date + 10}},
  ];
  const offsets = [];
  const connector = createTelegramConnector({fetchImpl: async url => {
    assert.equal(url.origin, 'https://api.telegram.org');
    assert.ok(url.pathname.endsWith('/getUpdates'));
    assert.equal(url.searchParams.has('allowed_updates'), false);
    const offset = url.searchParams.get('offset');
    offsets.push(offset);
    if (offset !== null) assert.equal(store.checkpoint('monitor').offset, Number(offset));
    return ok(updates.filter(u => offset === null || u.update_id >= Number(offset)));
  }});
  const read = () => connector.poll({channels, configuration, checkpoint: store.checkpoint('monitor')});
  const commit = (batch, extra = {}) => store.ingestBatch({collectorId: 'monitor', sourceRef, channelRefs: [ref], ingestMode: 'live',
    fence: () => true, envelopes: batch.envelopes, checkpoint: batch.nextCheckpoint, ...extra});
  const original = await read();
  assert.equal(original.envelopes.length, 2);
  assert.deepEqual(original.envelopes.map(e => e.event.changeKind), ['published', 'updated']);
  assert.equal(original.envelopes[0].event.sourceUrl, 'https://t.me/fixture_channel/3');
  assert.equal(original.envelopes[0].rights.useInModel, false);
  for (const excluded of [token, post.text, 'private message not retained']) assert.ok(!JSON.stringify(original).includes(excluded));
  await assert.rejects(commit(original, {onCommit() {throw new Error('fixture interrupted transaction');}}));
  assert.equal(store.checkpoint('monitor'), null);
  assert.equal((await commit(await read())).insertedVersionCount, 2);
  store.close();
  store = openNewsStore(dir);
  updates.push({update_id: 20, channel_post: {...post, message_id: 4, has_protected_content: true}});
  const next = await read();
  assert.deepEqual(offsets, [null, null, '20']);
  assert.equal(next.envelopes.length, 1);
  assert.equal(next.envelopes[0].event.sourceUrl, null);
  assert.equal(next.nextCheckpoint.offset, 21);
  assert.equal((await commit(next)).insertedVersionCount, 1);
  const empty = await read();
  assert.equal(empty.envelopes.length, 0);
  assert.equal(empty.nextCheckpoint.offset, null);
});

test('Telegram retains conflicts, authorization and body-only Retry-After without exposing bot or webhook URLs', async () => {
  const conflictUrl = 'https://private.example/fixture_webhook';
  const ran = [];
  let endpointResult = {url: '', allowed_updates: ['channel_post', 'edited_channel_post']};
  const connector = createTelegramConnector({fetchImpl: async url => {ran.push(url.pathname.split('/').at(-1)); return ok(endpointResult);}});
  const registry = new ConnectorRegistry();
  registry.register(connector);
  assert.equal(registry.get('telegram-posts').description.exclusivePollProfile, true);
  assert.equal((await connector.checkAccess({configuration})).access.useInModel.status, 'denied');
  endpointResult = {url: conflictUrl};
  await assert.rejects(connector.checkAccess({configuration}), e => e.code === 'SOURCE_CONFLICT' && !JSON.stringify(e).includes(conflictUrl));
  endpointResult = {url: '', allowed_updates: ['message']};
  await assert.rejects(connector.checkAccess({configuration}), {code: 'PERMISSION_DENIED'});
  assert.deepEqual(ran, ['getWebhookInfo', 'getWebhookInfo', 'getWebhookInfo']);
  for (const [status, expected] of [[429, 'RATE_LIMITED'], [401, 'PERMISSION_DENIED'], [409, 'SOURCE_CONFLICT']]) {
    const blocked = createTelegramConnector({fetchImpl: async () => Response.json({ok: false, error_code: status,
      description: 'sensitive error ' + token, parameters: {retry_after: 17}}, {status})});
    await assert.rejects(blocked.poll({channels, configuration}), e => e.code === expected
      && (status !== 429 || e.retryAfterMs === 17000) && !JSON.stringify(e).includes(token));
  }
});

test('Telegram drops expired cursors without confirming a new update sequence and prevents cross-bot acknowledgements', async () => {
  let now = date * 1000;
  const seen = [];
  const connector = createTelegramConnector({now: () => now, fetchImpl: async url => {seen.push(url.searchParams.get('offset')); return ok([{update_id: 3, channel_post: post}]);}});
  const previous = {botId: '123456', observedAt: now, offset: 9000};
  now += day;
  const batch = await connector.poll({channels, configuration, checkpoint: previous});
  assert.deepEqual(seen, [null]);
  assert.equal(batch.windowGap, true);
  assert.equal(batch.nextCheckpoint.offset, 4);
  await assert.rejects(connector.poll({channels, configuration, checkpoint: {...previous, botId: '123457'}}), {code: 'SOURCE_CONFLICT'});
  await assert.rejects(connector.poll({channels, configuration: {}}), {code: 'MISSING_CONFIGURATION'});
  assert.deepEqual(seen, [null]);
});
