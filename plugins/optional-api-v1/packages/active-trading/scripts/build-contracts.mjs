import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSurfaceLock, readSurfaceFiles } from '@sesame/plugin-sdk/surface';
import { planInput, eventInput } from '../lib/plan-contract.js';

const root = new URL('../', import.meta.url), writing = process.argv.includes('--write');
function generate(path, value) {
  const data = JSON.stringify(value, null, 2) + '\n', file = new URL(path, root);
  if (writing) writeFileSync(file, data);
  else if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== data) throw Error('Rebuild ' + path);
}
if (writing) rmSync(new URL('tools/trade_order.yaml', root), { force: true });

const id = { type: 'string', minLength: 1, maxLength: 160 }, version = { type: 'integer', minimum: 1 }, instant = { type: 'integer', minimum: 1 };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false }), arr = items => ({ type: 'array', items });
const ref = obj({ id, revision: id, digest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' }, kind: id, schemaVersion: id }, ['id', 'revision', 'digest', 'kind', 'schemaVersion']);
const b = { binding_id: id }, op = { operation_id: id }, any = { type: 'object', additionalProperties: true };
const action = (name, props, required = []) => obj({ action: { const: name }, ...props }, ['action', ...required]);

const schemas = {
  trade_bind: {
    type: 'object',
    oneOf: [
      action('list', {}),
      action('bind', { connection_id: { enum: ['mt5', 'qmt', 'binance'] }, account_id: id, environment: { enum: ['demo', 'paper', 'testnet', 'live'] }, ...op }, ['account_id', 'connection_id', 'environment', 'operation_id']),
    ],
  },
  trade_account: obj({ ...b, symbols: { ...arr(id), maxItems: 20 }, max_age_ms: { type: 'integer', minimum: 0, maximum: 86400000 } }, ['binding_id']),
  trade_plan: planInput,
  trade_event: eventInput,
  trade_status: obj({ ...b, operation_id: id, receipt_id: id, order_ref: id, plan_id: id, reconcile: { type: 'boolean' } }, ['binding_id']),
  trade_review: obj({ ...b, receipt_id: id, plan_id: id, baseline_ref: ref, as_of: { oneOf: [instant, { type: 'string', format: 'date-time' }] } }, ['binding_id']),
};

const descriptions = {
  trade_bind: ['交易账户绑定', 'List available broker connections or bind an exact account and environment. Returns capabilities and current conversation auto-trading switch state.', 'Returns binding_id, binding_revision, capability matrix, and auto_trading switch state.'],
  trade_account: ['交易账户快照', 'Inspect broker balances, positions, orders, quotes, native units and local reservations for the bound account.', 'Returns fresh account snapshot, native step/unit rules, reservations and auto_trading state.'],
  trade_plan: ['交易计划（唯一执行入口）', 'Create, validate, activate, pause, resume, stop or update a limit-only trading plan from a built strategy_ref or a built-in limit_order rule. Backtest and bar feeds are optional; live/sim execution is governed by the conversation auto-trading switch and account IPS risk rules.', 'Returns plan state, revision, epoch, honest verification flags, and current auto_trading status.'],
  trade_event: ['策略事件与人工限价退出', 'Submit a verified external observation or an explicit manual reduce-only limit exit to an active trading plan.', 'Returns durable event receipt and processing state.'],
  trade_status: ['交易回执与对账', 'Read plan state, order receipts and protection status. Set reconcile=true to query the broker using the original operation identity.', 'Returns broker acceptance, filled/remaining quantities, protection state and coverage gaps.'],
  trade_review: ['交易复盘', 'Freeze fills, fees, slippage, protection status and signal/model attribution up to a cutoff time.', 'Returns immutable review_ref with fills, costs, slippage, attribution and gaps.'],
};

const ids = Object.keys(schemas);
const usage = name => ({
  purpose: descriptions[name][1],
  inputs: 'Use declared fields and exact IDs/revisions returned by trade_bind, trade_account, or trade_plan. All active order prices must be explicit decimal strings; market orders are forbidden.',
  outputs: descriptions[name][2],
  prerequisites: ['An enabled broker adapter, the owning main conversation, and confirmed account IPS risk rules for risk-increasing execution.'],
  limitations: ['Market orders are forbidden. Turning off the conversation auto-trading switch immediately blocks new entries while keeping protection, cancellations and limit exits available.'],
});

for (const name of ids) {
  const readOnly = ['trade_account', 'trade_review'].includes(name);
  const effects = name === 'trade_review'
    ? ['state.read', 'plugin.state.write']
    : name === 'trade_account'
      ? ['backend.read', 'state.read']
      : ['trade_plan', 'trade_event', 'trade_status'].includes(name)
        ? ['backend.read', 'plugin.state.write', 'external-trading']
        : ['backend.read', 'plugin.state.write'];
  generate('tools/' + name + '.yaml', {
    name,
    title: descriptions[name][0],
    description: descriptions[name][1],
    inputSchema: schemas[name],
    outputSchema: any,
    annotations: { readOnlyHint: readOnly },
    errors: { internal_error: { message: 'Trading operation failed.', recovery: 'Inspect the original durable status and its evidence with trade_status.' } },
    'x-sesame': {
      kind: 'function',
      consumers: ['agent', 'host'],
      execution: 'immediate',
      effects,
      binding: { type: 'native', name },
      usage: usage(name),
    },
  });
}

const empty = obj({}), hooks = ['activate', 'dispose'].map(op => ({ id: 'active-' + op, contract: 'sesame.lifecycle/1', event: 'lifecycle.' + op, consumer: 'host', configSchema: empty, operations: { handle: 'active_plan_' + op } }));
const optional = ['active_plan_activate', 'active_plan_dispose', 'active_plan_run', 'active_account_maintain'].map(id => {
  const loop = id === 'active_plan_run' || id === 'active_account_maintain', description = id.replaceAll('_', ' ');
  return { id, kind: loop ? 'workflow' : 'function', description, consumers: ['host'], inputSchema: loop ? (id === 'active_plan_run' ? obj({ plan_id: { type: 'string' } }, ['plan_id']) : obj(b, ['binding_id'])) : any, outputSchema: any, execution: loop ? 'run' : 'immediate', ...(loop ? { resumable: true } : {}), effects: loop ? ['backend.read', 'plugin.state.write', 'external-trading'] : ['manage:scheduler'], binding: { type: 'native', name: id }, usage: { purpose: description, inputs: 'Host-owned lifecycle or registered workflow identity.', outputs: 'Current lifecycle state.', prerequisites: ['A host-admitted workflow.'], limitations: ['Offline broker monitoring resumes on startup.'] } };
});

const brokerOps = ['identity', 'snapshot', 'check', 'submit', 'modify', 'cancel', 'recover', 'protect', 'subscribeQuotes'];
const calls = ['mt5', 'qmt', 'binance'].flatMap(name => brokerOps.map(operation => ({ pluginId: 'sesame/' + name, serviceId: 'execution-v2', operation })));
calls.push('sesame/memory#memory_trading_context', 'sesame/backtrader#backtrader_program_step', 'sesame/strategy-authoring#strategy_decision', 'sesame/news-stream#news_inbox', 'sesame/news-stream#news_channels', 'sesame/news-stream#news_query', 'sesame/data-access#market_read', 'sesame/data-access#market_instruments', 'sesame/active-trading#active_plan_run', 'sesame/active-trading#active_account_maintain', 'host.runs.wait', 'host.resources.read', 'host.resources.create', 'host.resources.publish', 'sesame/data-access#data_snapshot', 'host.process.exec');

generate('plugin.yaml', {
  formatVersion: 1,
  protocolVersion: '2026-07-28',
  id: 'sesame/active-trading',
  title: '主动交易 · Active Trading',
  description: '唯一交易执行入口：将规则限价单与量化策略统一为 trade_plan，全局禁止市价单，由聊天框自动交易开关与账户 IPS 红线双重护航。',
  version: '1.0.0',
  license: 'MIT',
  engines: { sesame: '>=0.3.0-dev.2 <0.4.0' },
  entry: 'index.js',
  'x-sesame': {
    catalog: {
      category: 'strategy',
      functionalCategory: 'business',
      implementationKinds: ['service', 'workflow'],
      implementationReason: 'A persistent account reconciliation service and owner-bound strategy workflows share unified IPS risk reservations and broker ledgers.',
      title: { en: 'Active trading', zh: '主动交易' },
      summary: { en: 'Run limit-only rules and strategies under the conversation auto-trading switch and account IPS limits.', zh: '在聊天框自动交易开关与账户 IPS 红线约束下，统一运行限价规则单与量化策略。' },
      dependencies: { en: 'An installed execution-v2 broker adapter, confirmed account IPS risk limits and the conversation auto-trading toggle.', zh: '已有 execution-v2 券商适配器、已确认的账户 IPS 风险红线与聊天框自动交易开关。' },
    },
    default_state: 'discoverable',
    agent_scope: 'all',
    main_tool_names: ids,
    prompts: ['instructions.md'],
    skills: ['skills/active-trading/SKILL.md'],
    resources: ['README.md'],
    permissions: { scopes: ['capabilities.compose', 'process.execute'], calls },
    contributions: {
      configSchema: empty,
      capabilities: [...ids.map(id => 'tool/' + id), ...optional],
      services: [],
      hooks,
      knowledge: [{ id: 'instructions', kind: 'prompt', path: 'instructions.md', description: 'Single-track limit trading, auto-trading toggle, IPS limits, and recovery rules.' }],
      stateCollections: [],
      artifactSchemas: [{
        id: 'active-trading-evidence',
        kind: 'resource',
        schemaVersion: '1.0.0',
        schema: {
          type: 'object',
          properties: {
            type: { const: 'active-trading.online-choice' },
            path: { const: 'record.json' },
            digest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
          },
          required: ['type', 'path', 'digest'],
          additionalProperties: false,
        },
      }],
    },
  },
});
generate('surface.lock.json', buildSurfaceLock(readSurfaceFiles(fileURLToPath(root))));
