import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { check, digest, integer, plain, refs as normalizeRefs } from './normalize.js';
import { matchesNewsFilter, normalizeFilter } from './window.js';

const LEASE_MS = 120_000;
const TOKEN_MS = 24 * 60 * 60 * 1000;
const error = (code, message) => Object.assign(new Error(message), { code });
const sameRef = (a, b) => a.id === b.id && a.revision === b.revision;
const sameDomain = (a, b) => a.streamId === b.streamId && a.epoch === b.epoch;

function exact(value, keys) {
  return plain(value) && Object.keys(value).every(key => keys.includes(key));
}

/** Native host provenance is separate from the provider's execution identity and from its JSON input. */
export const modelConsumers = new Set(['sesame/strategy-development','sesame/strategy-authoring','sesame/active-trading','sesame/investment-research','sesame/web-sources','sesame/financial-research']);
export function newsPurpose(execution) {
  const provenance=execution?.provenance;
  return provenance?.agent || modelConsumers.has(provenance?.caller?.pluginId) || provenance?.chain?.some(step=>modelConsumers.has(step.pluginId)) ? 'useInModel' : 'readStored';
}
export function newsConsumer(execution) {
  const caller = execution?.provenance?.caller;
  check(typeof caller?.pluginId === 'string' && caller.pluginId.length, 'PERMISSION_DENIED', 'Trusted data consumer identity is required');
  return {scopeId:digest([caller.pluginId,caller.sessionId??null,caller.runId??null]),purpose:newsPurpose(execution)};
}

export class NewsFeed {
  constructor({ store, windows, catalog, clock = Date.now, maxBacklog = 256, heartbeatMs = 15_000 }) {
    check(integer(maxBacklog) && maxBacklog > 0 && integer(heartbeatMs) && heartbeatMs > 0, 'INVALID_ARGUMENT', 'Invalid feed buffer or heartbeat');
    Object.assign(this, { store, windows, catalog, clock, maxBacklog, heartbeatMs });
    this.owner = randomUUID();
    this.streams = new Set();
    this.closed = false;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS news_feed_bindings (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, consumer TEXT NOT NULL, expires_at INTEGER NOT NULL, binding TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS news_feed_bindings_owner ON news_feed_bindings(owner);
    `);
    this.secret = createHmac('sha256', Buffer.from(store.identity.secret, 'hex')).update('sesame.news.feed/resume/1').digest();
  }

  access(refs, context) {
    check(!this.closed, 'SOURCE_UNAVAILABLE', 'News feed is closed');
    check(typeof context?.scopeId === 'string' && context.scopeId, 'PERMISSION_DENIED', 'Trusted data consumer is required');
    this.catalog.resolveAccess(refs, 'readStored', context);
    if(context.purpose==='useInModel') this.catalog.resolveAccess(refs,'useInModel',context);
    for (const ref of refs) {
      const channel = this.catalog.channel(ref.id);
      check(sameRef(channel.ref, ref) && channel.spec.state === 'active', 'BINDING_INVALIDATED', 'A bound channel changed or retired');
      const source = this.catalog.source(channel.spec.sourceRef.id);
      check(sameRef(source.ref, channel.spec.sourceRef), 'BINDING_INVALIDATED', 'A bound source changed');
    }
  }

  bind(config, context) {
    check(!this.closed, 'SOURCE_UNAVAILABLE', 'News feed is closed');
    check(exact(config, ['channelRefs', 'requiredLookbackMs']) && integer(config.requiredLookbackMs), 'INVALID_BINDING', 'Invalid news binding configuration');
    const refs = normalizeRefs(config.channelRefs);
    check(new Set(refs.map(ref => ref.id)).size === refs.length, 'INVALID_BINDING', 'Each bound channel must have exactly one revision');
    const binding = this.store.transaction(() => {
      this.access(refs, context);
      for (const ref of refs) check((this.catalog.retentionMs(ref) ?? 0) >= config.requiredLookbackMs,
        'RETENTION_CONFLICT', 'A channel does not guarantee the requested lookback');
      const createdAt = this.clock();
      const value = { bindingId: randomUUID(), channelRefs: refs, requiredLookbackMs: config.requiredLookbackMs, createdAt,
        scopeHash: digest([context.scopeId, refs, config.requiredLookbackMs]) };
      this.store.db.prepare('DELETE FROM news_feed_bindings WHERE expires_at<=?').run(createdAt);
      this.store.db.prepare('INSERT INTO news_feed_bindings VALUES (?,?,?,?,?)')
        .run(value.bindingId, this.owner, context.scopeId, createdAt + LEASE_MS, JSON.stringify(value));
      return value;
    });
    if (!this.renewal) {
      this.renewalFailed = false;
      this.renewal = setInterval(() => {
        const now = this.clock();
        try {
          this.store.db.prepare('UPDATE news_feed_bindings SET expires_at=? WHERE owner=? AND expires_at>?').run(now + LEASE_MS, this.owner, now);
          this.renewalFailed = false;
        } catch { this.renewalFailed = true; }
      }, LEASE_MS / 4);
      this.renewal.unref();
    }
    return binding;
  }

  registered(binding, context, includeExpired = false) {
    check(typeof binding?.bindingId === 'string' && typeof context?.scopeId === 'string', 'INVALID_BINDING', 'Missing news binding or consumer');
    const row = this.store.db.prepare('SELECT * FROM news_feed_bindings WHERE id=?').get(binding.bindingId);
    if (!row) return null;
    check(row.consumer === context.scopeId && row.owner === this.owner, 'PERMISSION_DENIED', 'News binding belongs to another consumer');
    const pinned = JSON.parse(row.binding);
    check(binding.scopeHash === pinned.scopeHash && binding.createdAt === pinned.createdAt &&
      binding.requiredLookbackMs === pinned.requiredLookbackMs && Array.isArray(binding.channelRefs) &&
      binding.channelRefs.length === pinned.channelRefs.length && binding.channelRefs.every((ref, i) => ref && sameRef(ref, pinned.channelRefs[i])),
    'INVALID_BINDING', 'Bound configuration was altered');
    return includeExpired || row.expires_at > this.clock() ? pinned : null;
  }

  bindingUsage(refs) {
    const rows = this.store.db.prepare('SELECT binding FROM news_feed_bindings WHERE expires_at>?').all(this.clock());
    let count = 0, maxLookbackMs = 0;
    for (const { binding } of rows) {
      const value = JSON.parse(binding);
      if (value.channelRefs.some(ref => refs.some(other => sameRef(ref, other)))) {
        count++; maxLookbackMs = Math.max(maxLookbackMs, value.requiredLookbackMs);
      }
    }
    return { count, maxLookbackMs };
  }

  unbind(binding, context) {
    if (this.closed || !this.registered(binding, context, true)) return { closed: true };
    for (const stream of this.streams) if (stream.bindingId === binding.bindingId) stream.close();
    this.store.db.prepare('DELETE FROM news_feed_bindings WHERE id=? AND owner=?').run(binding.bindingId, this.owner);
    if (!this.store.db.prepare('SELECT 1 FROM news_feed_bindings WHERE owner=? LIMIT 1').get(this.owner)) {
      clearInterval(this.renewal); this.renewal = null;
    }
    return { closed: true };
  }

  queryPage(binding, query, page, context, signal) {
    signal?.throwIfAborted();
    const pinned = this.registered(binding, context);
    check(pinned, 'INVALID_BINDING', 'News binding has been released');
    this.access(pinned.channelRefs, context);
    check(exact(query, ['request']) && exact(query.request, ['window', 'timeBasis', 'dataCutoffAt', 'revisionPolicy', 'representation', 'filter']),
      'INVALID_ARGUMENT', 'News query requires a window request scoped by the binding');
    check(exact(page, ['limit', 'cursor']) && integer(page.limit) && page.limit >= 1 && page.limit <= 200, 'INVALID_ARGUMENT', 'News page limit must be 1–200');
    return this.windows.page({ ...query.request, channelRefs: pinned.channelRefs }, page, context);
  }

  token(scope, phase, barrier, journal, position) {
    const expiresAt = this.clock() + TOKEN_MS;
    const body = Buffer.from(JSON.stringify({ v: 1, scope, phase, barrier, journal, position, expiresAt })).toString('base64url');
    const signature = createHmac('sha256', this.secret).update(body).digest('base64url');
    return { resumeToken: body + '.' + signature, expiresAt };
  }

  readToken(token, scope) {
    check(typeof token === 'string' && token.length <= 4096, 'CURSOR_MISMATCH', 'Invalid news resume token');
    const [body, signature, extra] = token.split('.');
    const expected = createHmac('sha256', this.secret).update(body).digest('base64url');
    check(extra === undefined && typeof signature === 'string' && Buffer.byteLength(signature) === expected.length &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)), 'CURSOR_MISMATCH', 'Invalid news resume token signature');
    const value = JSON.parse(Buffer.from(body, 'base64url'));
    check(value.v === 1 && value.scope === scope && sameDomain(value.barrier, this.store.barrier()), 'CURSOR_MISMATCH', 'News scope or journal epoch changed');
    check(this.clock() < value.expiresAt, 'CURSOR_EXPIRED', 'News resume token expired');
    return value;
  }

  subscribe(binding, query, context, signal) {
    signal?.throwIfAborted();
    const pinned = this.registered(binding, context);
    check(pinned, 'INVALID_BINDING', 'News binding has been released');
    this.access(pinned.channelRefs, context);
    check(exact(query, ['lookbackMs', 'filter', 'resumeToken', 'initialPageSize']) && integer(query.lookbackMs), 'INVALID_ARGUMENT', 'News watch requires lookbackMs');
    const chunkSize = query.initialPageSize ?? 100;
    check(integer(chunkSize) && chunkSize >= 1 && chunkSize <= 200, 'INVALID_ARGUMENT', 'Snapshot chunk size must be 1–200');
    const filter = normalizeFilter(query.filter), scope = digest([pinned.scopeHash, query.lookbackMs, filter]);
    let resumed = query.resumeToken === undefined ? null : this.readToken(query.resumeToken, scope);
    if (resumed?.phase === 'live') {
      try { this.store.scanJournal(resumed.journal, 1); }
      catch (cause) { if (cause.code !== 'CURSOR_EXPIRED') throw cause; resumed = null; }
    }
    let baseline, replayThrough, barrier, journal, position;
    if (resumed?.phase === 'live') {
      ({ barrier, journal, position } = resumed);
      replayThrough = this.store.barrier();
    } else {
      const endAt = this.clock(), startAt = Math.max(0, endAt - query.lookbackMs);
      const request = { channelRefs: pinned.channelRefs, window: { startAt, endAt }, dataCutoffAt: endAt, timeBasis: 'availableAt', filter };
      baseline = this.windows.openSnapshot(request, { ...context, emptyBaseline: startAt === endAt }, signal);
      barrier = baseline.barrier;
      journal = barrier;
      position = { streamId: 'news-delivery-' + scope, epoch: randomUUID(), seq: '0' };
    }
    const id = randomUUID(), feed = this;
    let stopped = false, changed = 0, wake, consumed = false;
    const off = this.store.onCommit(() => { changed++; wake?.(); });
    const stream = { bindingId: pinned.bindingId, close };
    this.streams.add(stream);
    signal?.addEventListener('abort', close, { once: true });

    function close() {
      if (stopped) return;
      stopped = true; off(); wake?.(); signal?.removeEventListener('abort', close); feed.streams.delete(stream);
      baseline?.close(); baseline = null;
    }
    function waitForChange(generation, timeout) {
      if (stopped || changed !== generation) return Promise.resolve();
      return new Promise(resolve => {
        const finish = () => { clearTimeout(timer); wake = null; resolve(); };
        const timer = setTimeout(finish, timeout); wake = finish;
      });
    }
    function activeBinding() {
      check(!feed.renewalFailed, 'SOURCE_UNAVAILABLE', 'News binding renewal failed');
      check(feed.registered(pinned, context), 'BINDING_INVALIDATED', 'News binding lease expired');
      feed.access(pinned.channelRefs, context);
    }
    function delta(type, payload) {
      position = { ...position, seq: String(BigInt(position.seq) + 1n) };
      return { type, ...position, schemaVersion: 'sesame.news.frame/1',
        eventId: digest([position.streamId, position.epoch, position.seq]), observedAt: feed.clock(), payload,
        resumeToken: feed.token(scope, 'live', barrier, journal, position).resumeToken };
    }
    async function* frames() {
      let live = !baseline, nextHeartbeat = feed.clock() + feed.heartbeatMs;
      try {
        if (baseline) {
          for (let chunkIndex = 0; !stopped; chunkIndex++) {
            activeBinding();
            const { items, last: isLastChunk } = baseline.read(chunkSize);
            const frame = { type: 'snapshot_chunk', chunkIndex, isLastChunk,
              items, position, consistency: { mode: 'barrier', journalBarriers: [barrier] },
              recovery: feed.token(scope, isLastChunk ? 'live' : 'snapshot', barrier, journal, position) };
            if (isLastChunk) { frame.manifest = baseline.manifest; baseline = null; live = true; }
            yield frame;
            if (stopped || isLastChunk) break;
          }
        }
        while (!stopped) {
          activeBinding();
          const generation = changed, head = replayThrough ?? feed.store.barrier(), pending = [];
          check(sameDomain(journal, head), 'CURSOR_MISMATCH', 'News journal epoch changed');
          let through = journal;
          while (BigInt(through.seq) < BigInt(head.seq)) {
            const rows = feed.store.scanJournal(through, Math.min(feed.maxBacklog + 1, 200));
            check(rows.length, 'SUBSCRIPTION_OVERFLOW', 'News journal no longer covers the delivery position');
            for (const event of rows) {
              if (BigInt(event.logPosition.seq) > BigInt(head.seq)) break;
              through = event.logPosition;
              if (event.channelRefs.some(ref => pinned.channelRefs.some(other => sameRef(ref, other))) && matchesNewsFilter(event, filter)) pending.push(event);
              if (replayThrough && pending.length === feed.maxBacklog) break;
              check(pending.length <= feed.maxBacklog, 'SUBSCRIPTION_OVERFLOW', 'News consumer exceeded the pending event limit');
            }
            if (replayThrough && pending.length === feed.maxBacklog) break;
            if (BigInt(through.seq) < BigInt(head.seq)) {
              await new Promise(resolve => setImmediate(resolve));
              if (stopped) return;
            }
          }
          for (const event of pending) {
            if (stopped) return;
            activeBinding();
            const visible = feed.store.projectEvent(event, context);
            journal = event.logPosition;
            yield delta('event', visible);
          }
          journal = through;
          if (pending.length) nextHeartbeat = feed.clock() + feed.heartbeatMs;
          if (replayThrough) {
            if (through.seq === replayThrough.seq) replayThrough = null;
            continue;
          }
          if (!stopped && feed.clock() >= nextHeartbeat) {
            nextHeartbeat = feed.clock() + feed.heartbeatMs;
            yield { type: 'heartbeat', observedAt: feed.clock(), lastPosition: position };
          }
          if (!stopped) await waitForChange(generation, Math.max(1, Math.min(1000, nextHeartbeat - feed.clock())));
        }
      } catch (cause) {
        if (stopped) return;
        if (cause.code === 'CURSOR_EXPIRED') throw error('SUBSCRIPTION_OVERFLOW', 'News journal was pruned; reconnect to rebuild the baseline');
        if (!live || !['BINDING_INVALIDATED', 'PERMISSION_DENIED'].includes(cause.code)) throw cause;
        const replacementChannelRefs = [];
        for (const ref of pinned.channelRefs) {
          const current = feed.catalog.channel(ref.id);
          if (!sameRef(current.ref, ref) && current.spec.state === 'active') replacementChannelRefs.push(current.ref);
        }
        yield delta('binding_invalidated', { bindingId: pinned.bindingId, reason: cause.code, replacementChannelRefs });
      } finally { close(); }
    }
    return { id, close: async () => close(), events: { [Symbol.asyncIterator]() {
      check(!consumed, 'INVALID_ARGUMENT', 'News subscription supports one iterator'); consumed = true;
      const iterator = frames();
      return { next: () => iterator.next(), return: () => { close(); return iterator.return(); }, [Symbol.asyncIterator]() { return this; } };
    } } };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams) stream.close();
    clearInterval(this.renewal);
    this.store.db.prepare('DELETE FROM news_feed_bindings WHERE owner=?').run(this.owner);
  }
}
