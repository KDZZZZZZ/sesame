import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installedAdapters } from '../source-options.js';
import { ConnectorRegistry, connectorRegistry, requireThat } from './registry.js';

export async function loadDeclaredConnectors(registry, entries, base = new URL('./',import.meta.url)) {
  requireThat(Array.isArray(entries),'UNSUPPORTED_CONNECTOR','The adapter manifest must be a list of package module names.');
  for (const entry of entries) {
    const parsed = typeof entry === 'string' && /^([a-z][a-z0-9-]*\.js)(?:#([A-Za-z][A-Za-z0-9]*))?$/.exec(entry);
    requireThat(parsed,'UNSUPPORTED_CONNECTOR','A declared connector must name a local JavaScript file and export.');
    const module = await import(new URL(parsed[1],base));
    const exported = module[parsed[2] ?? 'connector'];
    for (const adapter of Array.isArray(exported) ? exported : [exported]) registry.register(adapter);
  }
  return registry;
}

export async function installedRegistry(configured = process.env.SESAME_NEWS_CONNECTOR_MODULES) {
  if (!configured) return connectorRegistry;
  const modules = JSON.parse(configured);
  requireThat(Array.isArray(modules) && modules.every(path => typeof path === 'string' && isAbsolute(path)),
    'UNSUPPORTED_CONNECTOR','SESAME_NEWS_CONNECTOR_MODULES must contain absolute trusted local module paths.');
  const registry = new ConnectorRegistry();
  for (const { adapter } of connectorRegistry.list()) registry.register(adapter);
  for (const path of modules) {
    const exported = await import(pathToFileURL(path));
    registry.register(exported.connector ?? exported.default);
  }
  return registry;
}

await loadDeclaredConnectors(connectorRegistry,installedAdapters);
