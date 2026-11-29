import {readPackageDirectory} from '../../protocol/directory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWorkflow } from '../../protocol/workflow/definition.mjs';
import { createTodoPlan, reportTodo } from '../../protocol/workflow/todos.mjs';

const hostRoot = process.env.SESAME_HOST_ROOT;
const references = new URL('../packages/orchestration/references/', import.meta.url);
const integration = (name, run) => test(name, { skip: !hostRoot }, run);
async function example(file, heading) {
  const text = (await readFile(new URL(file, references), 'utf8')).replaceAll('\r\n', '\n');
  const section = text.split(`### ${heading}\n`)[1]?.split('\n### ')[0];
  assert.ok(section, `${file}: missing ${heading}`);
  const body = /^```json\r?\n([\s\S]*?)^```/m.exec(section)?.[1];
  assert.ok(body, `${heading}: missing JSON input example`);
  return JSON.parse(body);
}
function validator() {
  const require = createRequire(join(hostRoot, 'package.json'));
  const Ajv = require('ajv');
  const ajv = new Ajv({ strict: false });
  return (schema, value) => {
    const validate = ajv.compile(schema);
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    return validate;
  };
}

integration('documented todo navigation calls validate against the same schemas advertised to the Agent', async () => {
  const {capabilities} = readPackageDirectory(new URL('../packages/orchestration/', import.meta.url));
  const schemas = new Map(capabilities.capabilities.map(cap => [cap.id, cap.inputSchema]));
  const guide = await readFile(new URL('workflow-navigation.md', references), 'utf8');
  const check = validator(), examples = [];
  for (const block of guide.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)) {
    for (const [, tool, json] of block[1].matchAll(/^(workflow_\w+)\((\{[\s\S]*?\})\)\s*$/gm)) {
      const input = JSON.parse(json);
      check(schemas.get(tool), input);
      examples.push(input);
    }
  }
  assert.ok(examples.some(plan => plan.workflow && plan.steps?.some(todo => todo.presets?.length > 1)));
  assert.ok(examples.some(report => report.status === 'done' && report.presets?.length === 1));
  const plan = {action:'open', title:'Report', steps:[{step:'tell', title:'Report findings', description:'Summarize the evidence.'}]};
  const valid = check(schemas.get('workflow_plan'), plan);
  assert.equal(valid({...plan, workflow:'factor.development', steps:undefined}), true);
  for (const description of [undefined, '', 'x'.repeat(201)]) {
    assert.equal(valid({...plan, steps:[{...plan.steps[0], description}]}), false);
  }
  assert.equal(valid({...plan, steps:[{...plan.steps[0], title:'x'.repeat(41)}]}), false);
});

integration('the IPS example starts both research tracks and releases the first limit order independently of strategy results', async () => {
  const input = await example('investment-mandate.md', '完整 IPS 下的默认双轨');
  const { tools } = readPackageDirectory(new URL('../packages/orchestration/', import.meta.url));
  validator()(tools.find(tool => tool.name === 'workflow_plan').inputSchema, input);
  assert.equal(input.action, 'open');
  assert.equal(input.workflow, 'strategy.development');
  const workflow = new URL('../../optional-api-v1/packages/strategy-development/workflows/strategy.development.yaml', import.meta.url);
  const definition = parseWorkflow(await readFile(workflow, 'utf8'), 'sesame/strategy-development');
  let result = createTodoPlan({ ...input, id: 'ips-example', definition });
  const ready = () => result.view.todos.filter(todo => todo.state === 'ready').map(todo => todo.step).sort();
  const complete = step => {
    result = reportTodo(definition, result.plan, { step, status: 'done' });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.violation, false);
  };
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(ready(), ['mandate', 'quant_prep', 'scan']);
  complete('quant_prep');
  complete('scan');
  assert.deepEqual(ready(), ['mandate']);
  complete('mandate');
  assert.deepEqual(ready(), ['first_limit', 'quant_inputs']);
  assert.deepEqual(result.plan.todos.find(todo => todo.step === 'quant_inputs').presets, ['market', 'factors']);
});

test('the HTML delegation example grants the published offline extractor', async () => {
  const guide = await readFile(new URL('agent-runs.md', references), 'utf8');
  const serialized = guide.match(/\x60(\{pluginId:"sesame\/web-sources",capabilityId:"(\w+)"\})\x60/)?.[2];
  const { tools } = readPackageDirectory(new URL('../../optional-api-v1/packages/web-sources/', import.meta.url));
  assert.equal(serialized, 'sources_extract');
  assert.ok(tools.find(tool => tool.name === serialized)?.inputSchema.properties.source_ref);
});

test('report and method grants in the examples resolve to current public plugin capabilities', async () => {
  const manifests = new Map(await Promise.all(['reports','research','data-access','workspace','plugin-manager'].map(async name => [
    `sesame/${name}`, readPackageDirectory(new URL(`../packages/${name}/`, import.meta.url)).capabilities,
  ])));
  const stage = await example('agent-runs.md', '单阶段调用：host_agent_run');
  const coordinator = (await example('workflow-plans.md', '自定义协调者：host_capabilities_invoke')).input;
  for (const input of [stage,coordinator]) {
    assert.ok(input.allowedCalls.some(call=>call.pluginId==='sesame/reports' && call.capabilityId==='components_show'));
    for (const call of input.allowedCalls.filter(call=>call.pluginId!=='host')) {
      const cap=manifests.get(call.pluginId)?.capabilities.find(cap=>cap.id===call.capabilityId);
      assert.ok(cap?.consumers.includes('agent'), `Example grants removed or non-Agent capability ${call.pluginId}#${call.capabilityId}`);
    }
  }
});

integration('documented Agent and custom coordination calls match the actual host schemas without runtime side effects', async () => {
  const { createExecutionCapabilities } = await import(pathToFileURL(join(hostRoot, 'modules/plugins/host-v2/execution.js')));
  const { createHostAgentCapabilities } = await import(pathToFileURL(join(hostRoot, 'modules/plugins/host-v2/agent-tools.js')));
  const runtime = new Proxy({}, { get(_target, name) { throw new Error(`Documentation validation must not access runtime.${String(name)}`); } });
  const descriptors = new Map([...createExecutionCapabilities(runtime), ...createHostAgentCapabilities(runtime)].map(item => [item.descriptor.id, item.descriptor]));
  const validate = validator(), agentSchema = descriptors.get('host.agent.run').inputSchema;
  const stage = await example('agent-runs.md', '单阶段调用：host_agent_run');
  const stageCheck = validate(agentSchema, stage);
  assert.equal(stageCheck({ ...stage, dependsOn: ['run_previous'] }), false, 'host Agent input is not an arbitrary DAG');
  const coordinator = await example('workflow-plans.md', '自定义协调者：host_capabilities_invoke');
  const member = await example('workflow-plans.md', '成员绑定：host_capabilities_invoke');
  for (const call of [coordinator, member]) {
    assert.equal(call.id, 'host.agent.run');
    validate(descriptors.get('host.capabilities.invoke').inputSchema, call);
    validate(agentSchema, call.input);
  }
  const granted = new Set(coordinator.input.allowedCalls.map(call => `${call.pluginId}#${call.capabilityId}`));
  for (const id of ['host#agent.run', 'host#capabilities.invoke']) assert.ok(granted.has(id), `coordinator needs ${id}`);
  for (const call of member.input.allowedCalls) assert.ok(granted.has(`${call.pluginId}#${call.capabilityId}`), 'member grants must be within coordinator grants');
  const ids = new Set(coordinator.task.collaboration.agents.map(item => item.id));
  assert.ok(ids.has(member.task.agentId));
  for (const edge of coordinator.task.collaboration.relationships) assert.ok(ids.has(edge.from) && ids.has(edge.to));
  assert.equal(coordinator.input.output.type, 'report');
  assert.deepEqual(member.input.output, { type: 'none' }, 'the example member only prepares evidence for the parent report');
});

integration('documented workflow and factor calls satisfy declared schemas and semantic rules', async () => {
  const validate = validator();
  const declaration = async name => readPackageDirectory(new URL(`../../optional-api-v1/packages/${name}/`, import.meta.url)).capabilities;
  const capability = async (name, id) => (await declaration(name)).capabilities.find(item => item.id === id).inputSchema;
  const { researchPlan } = await import('../../optional-api-v1/packages/investment-research/src/workflow.js');
  const { validateComputeInput } = await import('../../optional-api-v1/packages/auto-factor-mining/contracts.js');

  const research = await example('workflow-plans.md', 'Investment Research：workflow');
  validate((await capability('investment-research', 'investment_research_analyze')).properties.workflow, research);
  const normalizedResearch = researchPlan(research);
  assert.deepEqual(normalizedResearch.stages, [['facts', 'method'], ['editor']]);
  assert.equal(normalizedResearch.synthesis, 'editor');

  const factor = await example('workflow-plans.md', '因子研究：factor_compute');
  validate(await capability('auto-factor-mining', 'factor_compute'), factor);
  assert.equal(validateComputeInput(factor), factor);
  assert.equal(factor.partition, 'development');
  assert.ok(factor.formulas.length > 0);
  assert.equal(Object.hasOwn(factor, 'space'), false, 'Independent calculation does not require a search space');
});

test('the trading workflow guide names the six published tools and valid plan actions', async () => {
  const guide = await readFile(new URL('workflow-plans.md', references), 'utf8');
  const section = guide.split('### Active Trading：trade_plan')[1]?.split(/^## /m)[0];
  assert.ok(section, 'the orchestration guide must include the active trading workflow');
  const { tools } = readPackageDirectory(new URL('../../optional-api-v1/packages/active-trading/', import.meta.url));
  const documentedTools = [...new Set(section.match(/\btrade_\w+/g))].sort();
  assert.deepEqual(documentedTools, tools.map(tool => tool.name).sort());
  const actions = section.matchAll(/trade_plan\(([a-z_|]+)/g);
  const documentedActions = [...actions].flatMap(match => match[1].split('|'));
  assert.deepEqual(documentedActions, ['create', 'validate', 'activate', 'pause', 'stop']);
  const plan = tools.find(tool => tool.name === 'trade_plan');
  for (const action of documentedActions) assert.ok(plan.inputSchema.oneOf.some(branch => branch.properties.action.const === action), action);
});
