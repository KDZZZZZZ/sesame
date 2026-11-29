import { AsyncLocalStorage } from 'node:async_hooks';
import { installedRegistry } from './src/connectors/installed.js';
import { NewsSubscriptions } from './src/subscriptions.js';
import { parseNewsFeed } from './src/parse-feed.js';
import { fetchNews } from './src/on-demand.js';
import { openNewsStore } from './src/storage.js';
import { createWindows } from './src/window.js';
import { CollectorController } from './src/collector.js';
import { NewsFeed, newsConsumer, newsPurpose } from './src/feed.js';

const active = new Map();
const invoking = new AsyncLocalStorage();

async function initialize(host, root) {
  const registry = await installedRegistry();
  // Collector workers use the activation host; an interactive publication belongs to its own caller.
  let owner = host;
  const ports = { get resources() { return (invoking.getStore() ?? owner).resources; } };
  const store = openNewsStore(root, { host: ports });
  try {
    let feed;
    const controller = new CollectorController(store, { registry, bindingUsage: refs => feed.bindingUsage(refs) });
    const windows = createWindows(store, { host: ports, authorize: controller.catalog.resolveAccess.bind(controller.catalog), coverage: controller.windowCoverage });
    feed = new NewsFeed({ store, windows, catalog: controller.catalog });
    const subscriptions = new NewsSubscriptions({store,catalog:controller.catalog});
    return { store, controller, windows, feed, subscriptions, activate(lifecycleHost) {
      owner = lifecycleHost;
      return controller.activate();
    } };
  } catch (error) { store.close(); throw error; }
}
function open(host) {
  const root = host.context.storageRoot;
  if (!active.has(root)) active.set(root, initialize(host, root).catch(error => { active.delete(root); throw error; }));
  return active.get(root);
}

export function createCapabilities(host) {
  const use = (name, handler) => ({ name, execute: async (input, signal, execution) =>
    handler(await open(host), input, signal, execution) });
  return [
    use('news_activate', service => service.activate(host)),
    { name: 'news_dispose', execute: async () => {
      const root = host.context.storageRoot, service = await active.get(root);
      if (service) {
        try { await service.controller.dispose(); }
        finally {
          try { await service.feed.close(); }
          finally { active.delete(root); service.store.close(); }
        }
      }
      return { closed: true };
    } },
    use('news_channels', (service, input) => service.controller.discover(input)),
    use('news_inbox', (s,input,signal,execution) => s.subscriptions.execute(input,signal,execution,host.context)),
    use('news_fetch', (s,input,signal,execution) => fetchNews(s.controller,input,signal,execution,host.context)),
    {name:'news_parse_feed',execute:(input,signal) => parseNewsFeed(host,input,signal)},
    use('news_collect', (service, input, signal, execution) => service.controller.collect(input, signal, execution)),
    use('news_query', (service, input, signal, execution) => {
      const caller = execution?.provenance?.caller;
      const scopeId = JSON.stringify([caller?.pluginId ?? 'agent', host.context.ownerSessionId ?? host.context.sessionId ?? null]);
      return invoking.run(host, () => service.windows.query(input, signal, { scopeId, purpose: newsPurpose(execution) }));
    }),
    use('news_feed_bind', ({ feed }, { binding }, _, exec) => feed.bind(binding, newsConsumer(exec))),
    use('news_feed_unbind', ({ feed }, { binding }, _, exec) => feed.unbind(binding, newsConsumer(exec))),
    use('news_feed_query', ({ feed }, { binding, query, page }, signal, exec) => feed.queryPage(binding, query, page, newsConsumer(exec), signal)),
    use('news_feed_subscribe', ({ feed }, { binding, query }, signal, exec) => feed.subscribe(binding, query, newsConsumer(exec), signal)),
  ];
}
