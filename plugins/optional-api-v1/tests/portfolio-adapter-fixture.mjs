import { execFileSync } from 'node:child_process';
import { readPackageDirectory } from '../../protocol/directory.mjs';
import { createExecutionAdapter as mt5Adapter } from '../packages/mt5/backend/execution-adapter.js';
import { createExecutionAdapter as qmtAdapter } from '../packages/qmt/execution-adapter.js';

// The archived portfolio controller predates execution-adapter/2. Restore its
// published service and writes only in this fixture. Native reads and checks
// still use the broker declarations installed from the working tree.
const legacyRelease = 'e652bed561a83deb7649ba1be8fb165bbfec686c';
export const manifests = Object.fromEntries(['mt5', 'qmt'].map(backend => {
  const path = `plugins/optional-api-v1/packages/${backend}`;
  const archived = JSON.parse(execFileSync('git', ['show', `${legacyRelease}:${path}/capabilities.json`], {
    cwd: new URL('../../../', import.meta.url), encoding: 'utf8',
  }));
  const service = archived.services.find(item => item.contract === 'sesame.execution-adapter/1');
  const writes = archived.capabilities.filter(item => [service.operations.submit, service.operations.cancel].includes(item.id));
  if (backend === 'mt5') {
    // MT5 2.2.6 added these two demo-only fields to the v1 submit schema.
    const { properties } = writes.find(item => item.id === service.operations.submit).inputSchema;
    properties.intent.properties.expected_demo_account = structuredClone(properties.observation.properties.account);
    properties.intent.properties.expected_market_source = { type: 'string', minLength: 1 };
  }
  const current = readPackageDirectory(new URL(`../packages/${backend}/`, import.meta.url)).capabilities;
  return [backend, { ...current, services: [service], capabilities: [...current.capabilities, ...writes] }];
}));
export function registerArchivedMt5(runtime, extraTools, createCapabilities) {
  const manifest = manifests.mt5;
  const tools = [...Object.values(manifest.services[0].operations), ...extraTools];
  const capabilities = tools.map(name => {
    const declaration = manifest.capabilities.find(capability => capability.id === name);
    if (!declaration) throw new Error(`Missing archived MT5 capability: ${name}`);
    // These fixtures supply their own fictional account and native transport.
    const { configurationRequirements: _productionRequirements, ...fixtureDeclaration } = declaration;
    return fixtureDeclaration;
  });
  const definitions = capabilities.map(capability => ({ name: capability.id, label: capability.id, description: capability.description, parameters: capability.inputSchema }));
  const { main_tool_names } = readPackageDirectory(new URL('../packages/mt5/', import.meta.url)).manifest;
  runtime.plugins.register({
    id: 'sesame/mt5', apiVersion: '2', version: '2.2.6', digest: `sha256:${'c'.repeat(64)}`, title: 'Fictional account fixture', description: 'Scripted account observations and native transport.',
    default_state: 'mounted', agent_scope: 'all', execution: 'native', runtime_status: 'ready', tool_names: tools,
    main_tool_names: main_tool_names.filter(name => tools.includes(name)), definitions, resources: [], skills: [], diagnostics: [], dependency_lock: [],
    capabilityManifest: { ...manifest, capabilities, sources: [], hooks: [], views: [], knowledge: [], stateCollections: [], artifactSchemas: [] },
    module: Promise.resolve({ createCapabilities: host => createCapabilities(host, capabilities) }),
  });
}

export function declaredPlugins(read = async () => ({})) {
  return async (id, options = {}) => {
    const status = await read(id, { part: 'status' }), backend = id.split('/').at(-1);
    const version = status?.version ?? (backend === 'mt5' ? '2.1.7' : '2.0.0');
    return options.part === 'manifest' ? { ...structuredClone(manifests[backend]), id, version } : { ...status, version };
  };
}

export function nativeAdapterFixture(host, { now = Date.now } = {}) {
  const invoke = host.capabilities.invoke;
  host.plugins.read = declaredPlugins(host.plugins.read);
  const call = async (backend, name, input, signal) => (await invoke(`sesame/${backend}#${name}`, input, { signal })).value;
  const official = {
    settings: async () => (await call('mt5', 'mt5_settings', {})).settings,
    catalog: (server, query, signal) => call('mt5', 'mt5_catalog', { server, query }, signal),
    call: (args, _owner, signal) => call('mt5', args.tool === 'order_send' ? 'mt5_trade' : 'mt5_python', args, signal),
    command: command_id => call('mt5', 'mt5_command', { command_id }), redact: value => value,
  };
  const adapters = {
    mt5: mt5Adapter(host, { official }, { now, prepare: (_host, _mt5, args, signal) => call('mt5', 'mt5_trading_prepare', args, signal) }),
    qmt: qmtAdapter(host, {
      native: (action, args, signal) => call('qmt', 'qmt_read', { action, ...args }, signal),
      command: (action, args, signal) => call('qmt', action === 'order' ? 'qmt_order' : 'qmt_cancel', args, signal),
      commandRecord: operation_id => call('qmt', 'qmt_command', { operation_id }),
    }, { now, account: async () => { const { configuration: c } = await call('qmt', 'qmt_environment', { action: 'inspect' }); return { accountId: c.account_id, connectionId: c.connection_id, revision: String(c.version) }; } }),
  };
  host.capabilities.invoke = async (id, input, options = {}) => {
    const [plugin, name] = id.split('#'), backend = plugin.split('/').at(-1), prefix = `${backend}_execution_`;
    if (!name.startsWith(prefix)) return invoke(id, input, options);
    return { type: 'result', value: await adapters[backend][name.slice(prefix.length)](input, options.signal) };
  };
  return host;
}

export function delegated(backend, account) {
  const execution = { pluginId: 'sesame/portfolio-execution', applyTool: 'portfolio_execution_apply', contextTool: 'portfolio_execution_context', account, context: { backend, account } };
  return { provenance: { agent: { pluginId: 'fixture/workflow', status: 'running', sessionId: 'child', taskId: 'task', runId: 'task', input: {
    role: 'executor', runId: 'run', tradingPlan: { id: 'plan', ownerConversationId: 'owner', account }, execution,
  } }, chain: [
    { pluginId: 'fixture/workflow', capabilityId: 'fixture/workflow#apply' },
    { pluginId: 'sesame/portfolio-execution', capabilityId: 'sesame/portfolio-execution#portfolio_execution_apply' },
    { pluginId: `sesame/${backend}`, capabilityId: `sesame/${backend}#${backend}_execution_submit` },
  ] } };
}
