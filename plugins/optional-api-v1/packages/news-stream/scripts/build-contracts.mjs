import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSurfaceLock, readSurfaceFiles } from '@sesame/plugin-sdk/surface';
import { inboxInput, inboxOutput } from '../src/inbox-contract.js';
import { configurationFields } from '../src/source-options.js';

const root = new URL('../', import.meta.url);
const writing = process.argv.includes('--write');
const read = path => readFileSync(new URL(path, root), 'utf8');
const schemas = Object.fromEntries(['domain', 'tools', 'wire'].map(name => [name, JSON.parse(read('schemas/' + name + '.json')).$defs]));
Object.assign(schemas.tools,{InboxInput:inboxInput,InboxOutput:inboxOutput});
// Each published JSON Schema is self-contained, including when the host installs just the package.
function compile(file, name) {
  const definitions = {};
  function visit(value, source) {
    if (Array.isArray(value)) return value.map(item => visit(item, source));
    if (!value || typeof value !== 'object') return value;
    if (value.$ref) {
      const match = /^(?:(domain|tools|wire)\.json)?#\/\$defs\/(\w+)$/.exec(value.$ref);
      if (!match) throw new Error('Unsupported schema reference ' + value.$ref);
      const [, declared, key] = match, target = declared ?? source;
      if (!Object.hasOwn(schemas[target], key)) throw new Error('Unknown schema reference ' + value.$ref);
      if (!Object.hasOwn(definitions, key)) {
        definitions[key] = null;
        definitions[key] = visit(schemas[target][key], target);
      }
      return { $ref: '#/$defs/' + key };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, source)]));
  }
  const body = visit(schemas[file][name], file);
  return { type: 'object', ...body, ...(Object.keys(definitions).length ? { $defs: definitions } : {}) };
}
const generated = (path, data) => {
  const bytes = JSON.stringify(data, null, 2) + '\n';
  if (writing) writeFileSync(new URL(path, root), bytes);
  else if (read(path).replaceAll('\r\n', '\n') !== bytes) throw new Error('Rebuild ' + path);
};
const native = name => ({ type: 'native', name });
const notes = {
  news_channels: ['消息渠道目录', 'Discover installed connectors, pinned channels, access requirements and observed health.', 'Use the connectors view with access_profile=anonymous_no_fee and include_schemas to find built-in public selectors, or resume a catalog cursor.', 'Catalog entries, verification evidence and the next cursor.'],
  news_collect: ['管理消息采集', 'Set up durable collection, change desired state, or run a bounded historical backfill.', 'Use a stable operation_id for each mutation. Setup accepts a discovered connector and its selector.', 'A finite Run returns the control receipt, observed runtime or resumable backfill progress.'],
  news_query: ['查询与冻结消息', 'Query as-of news, freeze a window, or publish its revision timeline as a native Backtrader semantic DataRef.', 'Pass channel versions and a time window, a prior query cursor, or an idempotent freeze request.', 'Point-in-time records or a verifiable window reference and its materialization manifest.'],
};
Object.assign(notes,{
  news_fetch:['按需读取消息源','Read one authorized page for a pinned channel and commit the observed events.','Supply operation_id, channel_ref and the connector’s optional query parameters.','An idempotent commit receipt with counts and page coverage.'],
  news_parse_feed:['解析 RSS 或 Atom 快照','Parse supplied RSS or Atom XML without network access.','Supply exactly one of xml_content, source_ref or file_path=sample.atom.','Feed metadata, up to 100 entries, and the immutable source reference when provided.'],
  news_inbox:['订阅消息与确认收件','Manage durable per-consumer subscriptions, read references and acknowledge processed deliveries.','Select an inbox action and stable consumer_id.','Subscriptions, scanned and settledThrough positions, paged delivery history (after_seq / nextAfterSeq), acknowledgements and detected gaps.'],
});
const ids = Object.keys(notes);
const runWire = { type:'object',properties:{type:{const:'run'},run:{type:'object'},receipt:{type:'object'}},required:['type','run'],additionalProperties:false };
mkdirSync(new URL('tools/',root), {recursive:true});
for (const [i, name] of ids.entries()) {
  const [title, purpose, inputs, outputs] = notes[name], run = name === 'news_collect';
  const prefix = ['Channels','Collect','Query','Fetch','Parse','Inbox'][i], result = compile('tools', prefix + 'Output');
  generated('tools/' + name + '.yaml', {name,title,description:purpose,inputSchema:compile('tools',prefix+'Input'),outputSchema:run ? runWire : result,
    annotations:{readOnlyHint:name==='news_channels'},errors:{internal_error:{message:'Message operation failed.',recovery:'Inspect the error and the current stored state before retrying.'}},
    'x-sesame':{kind:run?'workflow':'function',consumers:['agent','host'],execution:run?'run':'immediate',effects:({news_channels:['backend.read'],news_collect:['plugin.state.write','backend.read'],news_query:['backend.read','resources.write'],
        news_fetch:['backend.read','plugin.state.write'],news_parse_feed:['resources.read','resources.publish'],news_inbox:['backend.read','plugin.state.write']})[name],
      binding:native(name),usage:{purpose,inputs,outputs,prerequisites:[],limitations:['The installed adapters determine available channels and rights.']},...(run?{resumable:true,finalOutputSchema:result}:{})}});
}
const empty={type:'object',properties:{},additionalProperties:false};
const lifecycle={type:'object'}; // Standard host lifecycle envelopes are versioned by Sesame.
const wires=[['news_feed_bind','BindIn','BindOut'],['news_feed_unbind','UnbindIn','UnbindOut'],['news_feed_query','PageIn','PageOut'],['news_feed_subscribe','SubscribeIn','Frame'],['news_activate',null,'ActivateOut'],['news_dispose',null,'DisposeOut']];
const caps=wires.map(([id,input,output])=>({id,kind:'function',description:id.replaceAll('_',' '),consumers:['host'],execution:'immediate',
  ...(id==='news_feed_subscribe'?{transport:'subscription'}:{}),effects:['news_feed_query','news_feed_subscribe'].includes(id)?['backend.read']:['plugin.state.write'],
  binding:native(id),inputSchema:input?compile('wire',input):lifecycle,outputSchema:compile('wire',output),usage:{purpose:id.replaceAll('_',' '),inputs:'Host data or lifecycle envelope.',outputs:'The declared wire result.',prerequisites:[],limitations:[]}}));
const hooks=['activate','dispose'].map(action=>({id:'news-'+action,contract:'sesame.lifecycle/1',event:'lifecycle.'+action,consumer:'host',configSchema:empty,operations:{handle:'news_'+action}}));
const catalog={category:'backend',functionalCategory:'integration',implementationKinds:['workflow','adapter'],implementationReason:'A finite collection workflow and a queryable, subscribable host data source are both public interfaces.',title:{en:'News Stream',zh:'消息流'},
  summary:{en:'Retain versioned news with as-of queries and resumable subscriptions.',zh:'持久采集消息，按可得时间查询修订并交付可恢复订阅。'},
  dependencies:{en:'Requires the Sesame host and Node SQLite. Some optional news sources need a configured credential or contact.',zh:'依赖 Sesame 宿主与 Node SQLite。可选消息源的凭据和联系信息见 source-options.yaml。'}};
generated('plugin.yaml',{formatVersion:1,protocolVersion:'2026-07-28',id:'sesame/news-stream',title:'消息流 · News Stream',description:catalog.summary.zh,version:JSON.parse(read('package.json')).version,license:'MIT',engines:{sesame:'>=0.3.0-dev.2 <0.4.0'},entry:'index.js','x-sesame':{
  catalog,default_state:'discoverable',agent_scope:'all',main_tool_names:['news_collect'],prompts:['instructions.md'],resources:['README.md','PROVENANCE.md','source-options.yaml'],
  permissions:{scopes:[],calls:[]},contributions:{capabilities:[...ids.map(id=>'tool/'+id),...caps],configSchema:empty,
    configuration:{title:'可选消息源凭据与联系方式',fields:configurationFields()},
    sources:[{id:'feed',description:'Local versioned news journal',consumer:'host',contract:'sesame.news/1',configSchema:compile('domain','BindingConfig'),operations:{bind:'news_feed_bind',unbind:'news_feed_unbind',queryNews:'news_feed_query',subscribeNews:'news_feed_subscribe'}}],
    hooks,views:[],services:[],knowledge:[
      {id:'connector-authoring',kind:'reference',path:'references/connector-authoring.md',description:'Declare, verify and install a bounded news adapter.'},
      {id:'contracts',kind:'reference',path:'references/contracts.md',description:'Pinned scopes, queries, stored evidence and subscription frames.'},
      {id:'recovery',kind:'reference',path:'references/recovery.md',description:'Recover a control operation, collection checkpoint, frozen window or data subscription.'}
    ],stateCollections:[],artifactSchemas:[
      {id:'news-window',kind:'news.window',schemaVersion:'sesame.news.window/1',schema:compile('domain','WindowFile')},
      {id:'news-data',kind:'data',schemaVersion:'1.0.0',schema:{type:'object',properties:{format:{const:'json-rows'},path:{const:'rows.json'},
        rowCount:{type:'integer',minimum:0},columns:{type:'array',items:{type:'object'}},coverage:{type:'object'},provenance:{type:'object'},text:{type:'object'}},
        required:['format','path','rowCount','columns','provenance'],additionalProperties:false}},
      {id:'news-content',kind:'resource',schemaVersion:'1.0.0',schema:{type:'object',properties:{type:{enum:['news.evidence','news.evidence.part','news.evidence.parts']},path:{enum:['content.bin','parts.json']},digest:{type:'string',pattern:'^sha256:[a-f0-9]{64}$'},byteLength:{type:'integer',minimum:0},mediaType:{type:'string'}},required:['type','path','digest','byteLength'],additionalProperties:false}}]}}});
generated('surface.lock.json',buildSurfaceLock(readSurfaceFiles(fileURLToPath(root))));
