import {readPackageDirectory} from '../../protocol/directory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInventory } from '../scripts/inventory.mjs';
import { engineWithinProfile, packageDirectories } from '../scripts/plugin-lock.mjs';
import { FUNCTIONAL_CATEGORIES, IMPLEMENTATION_KINDS, validateInventoryPolicy, deriveImplementationKinds } from '../scripts/plugin-taxonomy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const policy = JSON.parse(readFileSync(join(root, 'inventory-policy.json')));

test('search is a supported functional category while unknown categories remain invalid', () => {
  const selected = structuredClone(policy);
  selected['web-sources'].functionalCategory = 'search';
  assert.equal(validateInventoryPolicy(selected, Object.keys(selected)), 'taxonomy');
  selected['web-sources'].functionalCategory = 'arbitrary-source';
  assert.throws(() => validateInventoryPolicy(selected, Object.keys(selected)), /invalid functional category/);
});

test('task responsibility groups guides with workflows and knowledge with reusable analysis independently of implementation', () => {
  const byId = Object.fromEntries(buildInventory().packages.map(item => [item.id, item]));
  for (const name of ['ict', 'price-action', 'auto-factor-mining', 'strategy-authoring']) {
    assert.equal(byId[`sesame/${name}`].functionalCategory, 'analysis', name);
  }
  for (const name of ['investment-research', 'strategy-development', 'active-trading', 'judgment-evolution', 'kurumi-replay', 'ultra', 'deep-reasoning']) {
    assert.equal(byId[`sesame/${name}`].functionalCategory, 'business', name);
  }
  for (const name of ['mt5', 'qmt', 'binance', 'news-stream', 'backtrader', 'vnpy', 'data-access', 'quantskills-catalog']) {
    assert.equal(byId[`sesame/${name}`].functionalCategory, 'integration', name);
  }
  const web = byId['sesame/web-sources'];
  assert.equal(web.functionalCategory, 'search');
  assert.equal(web.category, 'data');
  assert.equal(web.distribution, 'optional');
  assert.equal(web.version, '4.0.0');
  assert.deepEqual(web.tools.toSorted(), ['sources_channels', 'sources_extract', 'sources_fetch', 'sources_query', 'sources_search']);
  assert.deepEqual(web.hostContributions.sources.map(({ id, contract, operations }) => [id, contract, operations.query]),
    [['http', 'sesame.rows/1', 'http_query'], ['evidence', 'sesame.rows/1', 'sources_evidence_query']]);
  assert.deepEqual(web.permissions.scopes, []);
  const { exclude } = JSON.parse(readFileSync(join(root, '../optional-api-v1/bundle-profile.json')));
  assert.equal(exclude.filter(name => name.startsWith('abu-')).length, 17);
  for (const name of exclude) {
    assert.equal(byId[`sesame/${name}`], undefined, name);
    assert.ok(!Object.hasOwn(policy, name), name);
  }
  assert.deepEqual(byId['sesame/news-stream'].hostContributions.sources.map(({ id, contract }) => [id, contract]), [['feed', 'sesame.news/1']]);
  assert.deepEqual(byId['sesame/news-stream'].implementationKinds, ['workflow', 'adapter']);
  assert.deepEqual(byId['sesame/active-trading'].implementationKinds, ['service', 'workflow']);
  assert.deepEqual(byId['sesame/web-sources'].implementationKinds, ['adapter']);
  for (const name of ['canvas-control', 'reports']) assert.equal(byId[`sesame/${name}`].functionalCategory, 'presentation', name);
  for (const name of ['configuration', 'plugin-manager', 'workspace', 'memory', 'orchestration', 'user-guide']) assert.equal(byId[`sesame/${name}`].functionalCategory, 'platform', name);
  assert.deepEqual(byId['sesame/ict'].implementationKinds, ['knowledge']);
  assert.deepEqual(byId['sesame/auto-factor-mining'].implementationKinds, ['function']);
});

test('each included package has its declared catalog text and supported classification', () => {
  const inventory = buildInventory();
  assert.equal(inventory.packages.length, packageDirectories(root).length + packageDirectories(join(root, '../optional-api-v1')).length);
  assert.equal(new Set(inventory.packages.map(item => item.id)).size, inventory.packages.length);
  assert.deepEqual(inventory.taxonomy, { functionalCategories: FUNCTIONAL_CATEGORIES, implementationKinds: IMPLEMENTATION_KINDS });
  for (const item of inventory.packages) {
    const catalog = readPackageDirectory(join(root, '../..', item.sourcePath)).catalog ?? policy[item.id.split('/')[1]];
    for (const field of ['category', 'functionalCategory', 'title', 'summary', 'dependencies']) assert.deepEqual(item[field], catalog[field], item.id);
    assert.ok(item.implementationKinds.length > 0);
    for (const kind of item.implementationKinds) assert.ok(IMPLEMENTATION_KINDS.some(entry => entry.id === kind));
  }
  const byId = Object.fromEntries(inventory.packages.map(item => [item.id, item]));
  assert.deepEqual(byId['sesame/ict'].implementationKinds, ['knowledge']);
  assert.deepEqual(byId['sesame/mt5'].implementationKinds, ['adapter']);
  assert.deepEqual(byId['sesame/binance'].implementationKinds, ['adapter']);
  assert.deepEqual(byId['sesame/investment-research'].implementationKinds, ['workflow']);
  assert.deepEqual(byId['sesame/ultra'].implementationKinds, ['workflow', 'service']);
  assert.deepEqual(byId['sesame/orchestration'].implementationKinds, ['function']);
  assert.deepEqual(byId['sesame/user-guide'].implementationKinds, ['knowledge']);
  assert.deepEqual(byId['sesame/deep-reasoning'].implementationKinds, ['knowledge']);
  assert.equal(byId['sesame/research'].functionalCategory, 'business');
  assert.equal(byId['sesame/research'].state, 'mounted');
  assert.deepEqual(byId['sesame/research'].implementationKinds, ['function']);
  assert.deepEqual(byId['sesame/research'].tools, ['research_methods', 'research_read']);
});

test('inventory projects current declared abilities and versions, including research follow-up questions', () => {
  const inventory = buildInventory();
  for (const item of inventory.packages) {
    const directory = join(root, '../..', item.sourcePath);
    const manifest = readPackageDirectory(join(directory)).manifest;
    const declaration = readPackageDirectory(directory).capabilities;
    assert.equal(item.version, manifest.version);
    assert.deepEqual(item.permissions, manifest.permissions ?? { scopes: [], calls: [] });
    assert.deepEqual(item.tools, declaration.capabilities.filter(capability => capability.consumers.includes('agent')).map(capability => capability.id));
    assert.deepEqual(item.capabilities, declaration.capabilities.map(({ id, kind, consumers, execution }) => ({ id, kind, consumers, execution })));
  }
  assert.ok(inventory.packages.find(item => item.id === 'sesame/investment-research').tools.includes('investment_research_ask'));
});

test('ABU navigation and reviewed policy cover the four official domains and their 18 public tools', () => {
  const entries = JSON.parse(readFileSync(join(root, '../optional-api-v1/abu-plugins.json')));
  const actual = buildInventory().packages.filter(item => item.id.startsWith('sesame/abu-'));
  assert.deepEqual(entries.map(entry => entry.directory).sort(), ['abu-market', 'abu-ml', 'abu-risk-eval', 'abu-signals']);
  assert.equal(entries.reduce((count, entry) => count + entry.tools.length, 0), 18);
  assert.deepEqual(entries.map(entry => entry.id).sort(), actual.map(entry => entry.id).sort());
  for (const entry of entries) {
    const domain = actual.find(item => item.id === entry.id);
    assert.deepEqual(entry.tools.map(method => method.id), domain.tools);
    assert.equal(domain.version, '1.0.0');
    assert.equal(domain.distribution, 'optional');
    assert.equal(domain.category, 'research');
    assert.equal(domain.functionalCategory, 'analysis');
    assert.deepEqual(domain.implementationKinds, ['function']);
    const { manifest, catalog } = readPackageDirectory(join(root, '../optional-api-v1/packages', entry.directory));
    assert.equal(entry.title, manifest.title);
    assert.deepEqual(policy[entry.directory], catalog);
  }
  const diagnostics = actual.find(item => item.id === 'sesame/abu-risk-eval');
  assert.deepEqual(diagnostics.tools, ['abu_position_sizing_analyze', 'abu_exit_rules_analyze',
    'abu_trade_metrics_analyze', 'abu_trade_results_audit', 'abu_parameter_search_analyze']);
  assert.ok(!actual.some(item => item.tools.includes('abu_backtest_lab_analyze')));
});

test('remediation version pairs exceed documented installed QA floors without reading live state', () => {
  // Frozen facts from 发布-dev-本地差异与测试修改汇总-20261021.md, sections 4/7.
  // These are installed-version floors, not expected current-source versions.
  // Keeping them in the test makes clean checkouts independent of local reports
  // and AppData; changing implementation bytes must not reuse these versions.
  const installed = [
    ['api-v1', 'data-access', '3.0.1'],
    ['api-v1', 'memory', '3.1.1'],
    ['api-v1', 'workspace', '3.0.1'],
    ['optional-api-v1', 'judgment-evolution', '3.0.2'],
    ['optional-api-v1', 'quantskills-catalog', '3.0.1'],
    ['optional-api-v1', 'vnpy', '2.0.3'],
  ];
  const newer = (candidate, floor) => candidate !== floor && engineWithinProfile(`>=${candidate}`, `>=${floor}`);
  assert.equal(newer('3.0.1', '3.0.1'), false, 'reusing an installed label must fail');
  assert.equal(newer('2.0.2', '2.0.3'), false, 'a source label below the installed version must fail');
  for (const [distribution, name, floor] of installed) {
    const directory = join(root, '..', distribution, 'packages', name);
    const manifest = readPackageDirectory(join(directory)).manifest;
    const npm = JSON.parse(readFileSync(join(directory, 'package.json')));
    assert.equal(npm.version, manifest.version, `${name}: paired version files differ`);
    assert.equal(newer(manifest.version, floor), true, `${name}: source ${manifest.version} must exceed known installed ${floor}`);
  }
});

test('configuration readers and workflow probes explicitly declare truthful read-only effects', () => {
  for (const [name, id, effects] of [
    ['web-sources', 'sources_channels', ['state.read']],
    ['trading-decision', 'trading_decision_workflow_dependencies', ['read']],
    ['auto-factor-mining', 'factor_configuration_read', ['read']],
  ]) {
    const declaration = readPackageDirectory(join(root, '../optional-api-v1/packages', name)).capabilities;
    const capability = declaration.capabilities.find(item => item.id === id);
    assert.equal(capability.kind, 'function');
    assert.equal(capability.execution, 'immediate');
    assert.deepEqual(capability.effects, effects, id);
    assert.deepEqual(capability.configurationRequirements ?? [], [], 'configuration reads/probes cannot require the configuration they inspect');
    if (name === 'web-sources') {
      assert.deepEqual(capability.configurationRequirements, []);
      assert.deepEqual(declaration.configuration.fields.map(field => field.id), ['fmp_api_key', 'sec_user_agent']);
      assert.deepEqual(declaration.configuration.fields.map(field => field.binding), [
        { type: 'environment', name: 'SESAME_FINANCIAL_FMP_API_KEY' },
        { type: 'environment', name: 'SESAME_FINANCIAL_SEC_USER_AGENT' },
      ]);
      assert.ok(declaration.configuration.fields.every(field => field.schema.writeOnly));
    }
  }
});

test('permission requests follow actual privileged ports, not category or native subprocess labels', () => {
  const expectedScopes = {
    orchestration:['workflows.navigate'], ultra: ['capabilities.compose'],
    'canvas-control': ['capabilities.compose'], configuration: ['application.configure'], 'data-access': ['capabilities.compose'], memory: ['workspace.messages.read'], 'plugin-manager': ['plugins.manage'], workspace: ['process.execute'],
    'auto-factor-mining': ['capabilities.compose', 'process.execute'], backtrader: ['process.execute'], ccxt: ['process.execute'], 'investment-research': ['capabilities.compose'], 'strategy-development': ['capabilities.compose', 'process.execute'],
    'judgment-evolution': ['capabilities.compose', 'workspace.messages.read'], 'kurumi-replay': ['plugins.manage', 'workspace.messages.read'], mt5: ['workspace.messages.read'], vnpy: ['process.execute'],
  };
  const packages = buildInventory().packages, byId = new Map(packages.map(item => [item.id, item]));
  for (const item of packages) {
    if (Object.hasOwn(policy, item.id.split('/')[1]) && item.id.startsWith('sesame/')) {
      assert.deepEqual(item.permissions.scopes, expectedScopes[item.id.slice('sesame/'.length)] ?? [], item.id);
    }
    assert.equal(Object.hasOwn(item.permissions, 'granted'), false);
    for (const call of item.permissions.calls) if (typeof call === 'object') {
      const target = byId.get(call.pluginId);
      assert.ok(target, `Unknown selected plugin ${call.pluginId}`);
      const service = target.hostContributions.services.find(item => item.id === call.serviceId);
      assert.ok(service?.operations?.[call.operation], `Unknown selected service operation ${JSON.stringify(call)}`);
    }
  }
  // Report presentation needs only the host artifact, style and publication ports.
  const reports = byId.get('sesame/reports');
  assert.deepEqual(reports.permissions.scopes, []);
  assert.deepEqual(reports.permissions.calls, ['host.artifacts.query', 'host.records.query', 'host.reports.publish', 'host.reports.describe']);
  const trading = byId.get('sesame/active-trading').permissions;
  assert.deepEqual(trading.scopes, ['capabilities.compose', 'process.execute']);
  const brokers = ['sesame/mt5', 'sesame/qmt', 'sesame/binance'];
  const operations = ['identity', 'snapshot', 'check', 'submit', 'modify', 'cancel', 'recover', 'protect', 'subscribeQuotes'];
  assert.deepEqual(trading.calls.filter(call => typeof call === 'object'),
    brokers.flatMap(pluginId => operations.map(operation => ({ pluginId, serviceId: 'execution-v2', operation }))));
  assert.deepEqual(trading.calls.filter(call => typeof call === 'string'), [
    'sesame/memory#memory_trading_context', 'sesame/backtrader#backtrader_program_step', 'sesame/strategy-authoring#strategy_decision',
    'sesame/news-stream#news_inbox', 'sesame/news-stream#news_channels', 'sesame/news-stream#news_query',
    'sesame/data-access#market_read', 'sesame/data-access#market_instruments',
    'sesame/active-trading#active_plan_run', 'sesame/active-trading#active_account_maintain',
    'host.runs.wait', 'host.resources.read', 'host.resources.create', 'host.resources.publish', 'sesame/data-access#data_snapshot', 'host.process.exec',
  ]);
  for (const id of ['sesame/mt5', 'sesame/qmt']) assert.equal(byId.get(id).permissions.scopes.includes('process.execute'), false);
});

test('minimal implementation comes from exposed declarations, not scripts, effects, duration or authority', () => {
  const manifest = { id: 'fixture/example', execution: 'native', entry: 'index.js' };
  const declaration = { capabilities: [], sources: [], services: [], views: [], hooks: [], knowledge: [{ path: 'scripts/observe.py' }] };
  const files = ['index.js', 'scripts/observe.py', 'reference.js'];
  assert.deepEqual(deriveImplementationKinds(manifest, declaration, files), ['knowledge']);
  assert.throws(() => deriveImplementationKinds(manifest, declaration, files, { implementationKinds: ['function'], implementationReason: 'A reference script exists but is not an exposed operation.' }), /cannot create or hide/);
  const functionDeclaration = { ...declaration, capabilities: [{ kind: 'function', execution: 'run', effects: ['process'], binding: { type: 'native', name: 'calculate' } }], stateCollections: [{ name: 'receipts' }] };
  assert.deepEqual(deriveImplementationKinds({ ...manifest, permissions: { scopes: ['capabilities.compose'], calls: [] } }, functionDeclaration, files), ['function']);
  assert.throws(() => deriveImplementationKinds(manifest, functionDeclaration, ['scripts/observe.py']), /packaged entry/);
  assert.throws(() => deriveImplementationKinds(manifest, functionDeclaration, files, { implementationKinds: ['service'] }), /implementationReason/);
  assert.deepEqual(deriveImplementationKinds(manifest, functionDeclaration, files, { implementationKinds: ['service'], implementationReason: 'The functions adapt a host-owned persistent service.' }), ['service']);
  assert.deepEqual(deriveImplementationKinds(manifest, { ...functionDeclaration, hooks: [{ id: 'dispose' }] }, files), ['service']);
  assert.deepEqual(deriveImplementationKinds(manifest, { ...functionDeclaration, sources: [{ id: 'market' }], services: [{ id: 'execution' }], hooks: [{ id: 'dispose' }] }, files), ['adapter']);
  const workflow = { ...functionDeclaration, capabilities: [{ ...functionDeclaration.capabilities[0], kind: 'workflow' }] };
  assert.deepEqual(deriveImplementationKinds(manifest, workflow, files), ['workflow']);
  assert.throws(() => deriveImplementationKinds(manifest, workflow, files, { implementationKinds: ['function'], implementationReason: 'A workflow cannot be silently described as a calculation.' }), /cannot hide a declared workflow/);
  const mcp = { ...declaration, capabilities: [{ kind: 'function', binding: { type: 'mcp' } }] };
  assert.deepEqual(deriveImplementationKinds({ ...manifest, execution: 'mcp' }, mcp, ['mcp.json']), ['adapter']);
  assert.throws(() => deriveImplementationKinds(manifest, mcp, []), /packaged server/);
});

test('reviewed classification rejects stale coverage, unknown values and metadata that could override source identity', () => {
  const names = Object.keys(policy), example = names[0];
  assert.doesNotThrow(() => validateInventoryPolicy(policy, names));
  assert.throws(() => validateInventoryPolicy(policy, [...names, example]), /Duplicate package/);
  assert.throws(() => validateInventoryPolicy(policy, names.slice(1)), /absent packages/);
  assert.throws(() => validateInventoryPolicy(policy, [...names, 'new-plugin']), /Missing reviewed package/);
  for (const change of [{ functionalCategory: 'unknown' }, { functionalCategory: 'research' }, { implementationKinds: [] }, { implementationKinds: ['adapter', 'adapter'] }, { implementationKinds: ['native'] }, { category: 'unknown' }, { id: 'sesame/override' }]) {
    assert.throws(() => validateInventoryPolicy({ ...policy, [example]: { ...policy[example], ...change } }, names), /category|classification|implementation|Unknown policy/);
  }
});
