import { parseYaml, readPackageDirectory } from '../../protocol/directory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { Value } from '@sesame/plugin-sdk/schema/value';
import { abuCases } from './abu-test-cases.mjs';

const root = new URL('../packages/', import.meta.url);
async function fixture(id) {
  const method = abuCases.find(entry => entry.id === id);
  assert.ok(method, id);
  const base = new URL(method.directory + '/', root);
  const { capabilities: declaration } = readPackageDirectory(base);
  const input = JSON.parse(await readFile(new URL(method.example, base), 'utf8'));
  const { analyze } = await import(new URL(method.module, base));
  return { capability: declaration.capabilities.find(cap => cap.id === id), input, analyze };
}

test('all 18 tool declarations preserve the archived caller contracts', async () => {
  const profile = JSON.parse(await readFile(new URL('../bundle-profile.json', root), 'utf8'));
  const previousIds = [];
  for (const directory of profile.exclude.filter(name => name.startsWith('abu-'))) {
    const oldTools = new URL(directory + '/tools/', root);
    for (const file of await readdir(oldTools)) {
      const original = parseYaml(await readFile(new URL(file, oldTools)), file);
      const method = abuCases.find(entry => entry.id === original.name);
      assert.ok(method, `missing ${original.name} from ${directory}`);
      const current = parseYaml(await readFile(new URL(method.directory + '/tools/' + file, root)), file);
      assert.deepEqual(current, original, original.name);
      previousIds.push(original.name);
    }
  }
  assert.equal(new Set(previousIds).size, 18);
  assert.deepEqual(abuCases.map(method => method.id).sort(), previousIds.sort());
});

test('required calculation inputs are disclosed in the callable schema before execution', async () => {
  for (const [name, fields] of Object.entries({
    abu_indicators_analyze: ['bars'], abu_exit_rules_analyze: ['bars','position'],
    abu_position_sizing_analyze: ['bars','account','instrument'],
    abu_model_lab_analyze: ['feature_names','rows'], abu_parameter_search_analyze: ['grid','trials'],
    abu_trade_judges_analyze: ['feature_names','query','completed_trades'],
    abu_trade_metrics_analyze: ['portfolio','equity_curve'], abu_similarity_analyze: ['instruments'],
  })) {
    const {capability,input,analyze} = await fixture(name);
    for (const field of fields) {
      const missing = structuredClone(input); delete missing[field];
      assert.throws(() => analyze(missing), `${name}.${field} is required by the existing implementation`);
      assert.equal(Value.Check(capability.inputSchema,{input:missing}),false,`${name}.${field} must be visible as required to the caller`);
    }
  }
});

test('parameter-search schema accepts arbitrary scalar grids, not only numeric example names', async () => {
  const {capability,input,analyze} = await fixture('abu_parameter_search_analyze');
  const value={...input,parameters:{phase:'development',objective_metric:'quality'},grid:{lookback:['short','long'],threshold:[false,true]},trials:[{split:'development',available_at:input.as_of,parameters:{lookback:'short',threshold:true},metrics:{quality:0.7}}]};
  delete value.frozen_selection;
  const result=analyze(value);
  assert.equal(result.observations.grid_points,4);
  assert.equal(Value.Check(capability.inputSchema,{input:value}),true);
});

test('feature names are dynamic and optional decision times keep the existing as_of default',async()=>{
  const {capability,input,analyze}=await fixture('abu_model_lab_analyze');
  const names=['momentum','volatility'];
  input.feature_names=names;
  // Example-named properties not selected in feature_names are unrelated JSON evidence.
  for(const row of input.rows) row.features.unused_note='caller metadata';
  assert.doesNotThrow(()=>analyze(input));
  assert.equal(Value.Check(capability.inputSchema,{input}),true);
  // The public feature schema describes arbitrary selected numeric features;
  // a real selected name is not tied to one example shape.
  const renamed=structuredClone(input);
  renamed.feature_names=['alpha','beta'];
  for(const row of renamed.rows) row.features={alpha:row.features.momentum,beta:row.features.volatility};
  assert.equal(Value.Check(capability.inputSchema,{input:renamed}),true);
  assert.doesNotThrow(()=>analyze(renamed));
  const ml=await fixture('abu_ml_features_analyze');delete ml.input.decision_times;
  assert.equal(Value.Check(ml.capability.inputSchema,{input:ml.input}),true);
  assert.equal(ml.analyze(ml.input).observations[0].decision_time,ml.input.as_of);
});

test('backtest audit accepts order and fill evidence without optional market bars',async()=>{
  const {capability,input,analyze}=await fixture('abu_trade_results_audit');
  delete input.bars;
  assert.doesNotThrow(()=>analyze(input));
  assert.equal(Value.Check(capability.inputSchema,{input}),true,'optional bars must not be invented just to satisfy the tool schema');
});

test('independent trade diagnostics consume supplied evidence without adding source or execution ports', async () => {
  const { manifest: plugin, capabilities: declaration } = readPackageDirectory(new URL('abu-risk-eval/', root));
  assert.deepEqual(declaration.capabilities.map(cap => cap.id), [
    'abu_position_sizing_analyze', 'abu_exit_rules_analyze', 'abu_trade_metrics_analyze',
    'abu_trade_results_audit', 'abu_parameter_search_analyze',
  ]);
  assert.deepEqual(declaration.sources, []);
  assert.deepEqual(declaration.services, []);
  assert.deepEqual(plugin.permissions?.calls ?? [], []);
  for (const capability of declaration.capabilities) {
    assert.equal(capability.kind, 'function');
    assert.equal(capability.execution, 'immediate');
    assert.deepEqual(capability.inputSchema.required, ['input']);
    assert.ok(!capability.effects.some(effect => /network|process|trade|execution/.test(effect)));
  }
});
