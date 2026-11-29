import {readPackageDirectory} from '../../protocol/directory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { digest } from '@sesame/plugin-sdk/protocol';
import { createCapabilities } from '../packages/investment-research/index.js';
import { PACKET_TYPE, publishPacket, readPacket, readRows } from '../packages/investment-research/src/artifacts.js';
import { ASK_CALL, COLLABORATION, REPORT_CALLS, ROLES, SYSTEM, roleInstructions } from '../packages/investment-research/src/team.js';
import { researchQuestion } from '../packages/investment-research/src/qa.js';
import { researchBrief } from '../packages/investment-research/src/report-research.js';
import { readOnly, selectResearch, reportSelection } from '../packages/investment-research/src/composition.js';

const clone = value => structuredClone(value);
test('report brief describes the actual task without imposing a report template', () => {
  const brief = { objective:'Assess the announced schedule', questions:['Which dates matter?'], method_ids:['event-calendar'], evidence_requirements:['Use published dates only'], delivery:'Factual schedule; no directional prediction.' };
  assert.deepEqual(researchBrief(brief), brief);
  assert.notEqual(researchBrief(brief).questions, brief.questions, 'The frozen brief owns its arrays');
  assert.deepEqual(researchBrief(), {});
  assert.deepEqual(researchBrief({questions:['Explain the change']}), {questions:['Explain the change']});
  for (const stale of [{case:'calendar'}, {template_id:'M02'}, {sections:[]}, {adjustments:'No forecast'}]) {
    assert.throws(()=>researchBrief(stale), {code:'INVALID_REPORT_BRIEF'});
  }
  for (const invalid of [{questions:'A question'}, {method_ids:['']}, {objective:42}, {evidence_requirements:[null]}]) {
    assert.throws(()=>researchBrief(invalid), {code:'INVALID_REPORT_BRIEF'});
  }
});
test('reviewed source parsing/cache functions retain their bounded effects without allowing a generic process or credential writer', () => {
  assert.equal(readOnly({id:'sesame/news-stream#news_parse_feed',kind:'function',effects:['resources.read','resources.publish']}),true);
  for(const [name,effects] of [['news_fetch',['plugin.state.write','backend.read']],['news_query',['backend.read','resources.write']]]) assert.equal(readOnly({id:'sesame/news-stream#'+name,kind:'function',effects}),true);
  assert.equal(readOnly({id:'sesame/news-stream#news_collect',kind:'workflow',effects:['plugin.state.write','backend.read']}),false);
  assert.equal(readOnly({id:'custom/source#run',kind:'function',effects:['process','filesystem']}),false);
  assert.equal(readOnly({id:'sesame/news-stream#news_parse_feed',kind:'function',effects:['resources.read','resources.publish','application-configuration']}),false);
  const { capabilities } = readPackageDirectory(new URL('../packages/web-sources/', import.meta.url));
  const research = capabilities.capabilities.filter(cap => cap.consumers.includes('agent'));
  assert.deepEqual(research.map(cap => cap.id).sort(), ['sources_channels','sources_extract','sources_fetch','sources_query','sources_search']);
  for (const cap of research) {
    const id = 'sesame/web-sources#' + cap.id;
    assert.equal(readOnly({ ...cap, id }), true, id);
    assert.equal(readOnly({ ...cap, id, effects: [...cap.effects, 'application-configuration'] }), false);
  }
  const fixedHistory = {id:'sesame/historical-evidence#historical_evidence_from_ref',kind:'function',effects:['resources.read','resources.create','resources.publish']};
  assert.equal(readOnly(fixedHistory),true);
  assert.equal(readOnly({...fixedHistory,effects:[...fixedHistory.effects,'process']}),false);
  assert.equal(readOnly({...fixedHistory,effects:[...fixedHistory.effects,'application-configuration']}),false);
});
test('real data-access capture declarations reach research members through explicit and default selection', async () => {
  const manifest = readPackageDirectory(new URL('../../api-v1/packages/data-access/', import.meta.url)).capabilities;
  const ids = ['data_snapshot', 'market_read', 'research_register'];
  const capabilities = ids.map(id => {
    const cap = manifest.capabilities.find(value => value.id === id);
    assert.ok(cap, `The actual data-access manifest must declare ${id}`);
    assert.equal(readOnly({ ...cap, id: `sesame/data-access#${id}` }), true);
    return cap;
  });
  for (const tools of [ids.map(id => `sesame/data-access#${id}`), undefined]) {
    const f = fixture(); f.addPlugin('sesame/data-access', capabilities);
    await f.run(f.input({ research: { plugins: ['sesame/data-access'], ...(tools ? { tools } : {}) } }));
    assert.deepEqual(f.requests[0].request.allowedCalls.filter(call => call.pluginId === 'sesame/data-access').map(call => call.capabilityId), ids);
    assert.equal(f.requests.length, ROLES.length, 'Evidence capture selection must not interrupt the workflow before its members start');
  }
});
test('reviewed data capture does not authorize unknown writers or expanded trading and execution effects', async () => {
  const manifest = readPackageDirectory(new URL('../../api-v1/packages/data-access/', import.meta.url)).capabilities;
  for (const id of ['data_snapshot', 'market_read', 'research_register']) {
    const cap = manifest.capabilities.find(value => value.id === id);
    assert.ok(cap);
    assert.equal(readOnly({ ...cap, id: 'sesame/data-access#unreviewed_capture' }), false, 'State-writing exceptions belong only to reviewed capabilities');
    for (const addedEffect of ['unknown.write', 'trade', 'application-configuration', 'process.exec', 'filesystem.write']) {
      const expanded = { ...cap, effects: [...cap.effects, addedEffect] };
      const f = fixture(); f.addPlugin('sesame/data-access', [expanded]);
      await assert.rejects(f.run(f.input({ research: { plugins: ['sesame/data-access'], tools: [`sesame/data-access#${id}`] } })),
        error => error.code === 'RUN_INTERRUPTED' && error.requirements[0].id === 'READ_ONLY_RESEARCH', `${id} must reject ${addedEffect}`);
      assert.equal(f.requests.length, 0, 'Rejected capabilities must never reach a research member');
    }
  }
});
test('research report instructions use research naming and preserve the parent destination', async () => {
  assert.ok(REPORT_CALLS.some(call => call.pluginId === 'host' && call.capabilityId === 'reports.describe'));
  assert.ok(REPORT_CALLS.some(call => call.pluginId === 'host' && call.capabilityId === 'reports.publish'));
  assert.ok(REPORT_CALLS.some(call => call.pluginId === 'sesame/reports' && call.capabilityId === 'report_styles'));
  assert.ok(REPORT_CALLS.some(call => call.pluginId === 'sesame/reports' && call.capabilityId === 'report_style_save'));
  assert.ok(REPORT_CALLS.some(call => call.pluginId === 'sesame/reports' && call.capabilityId === 'report_prepare'));
  for (const capabilityId of ['research_methods','research_read']) assert.ok(REPORT_CALLS.some(call => call.pluginId === 'sesame/research' && call.capabilityId === capabilityId));
  const instructions = roleInstructions('manager', true);
  assert.match(instructions, /新研究的标题与文件名表达研究主题/);
  assert.match(instructions, /不使用“手工交易日报”或“交易决策日报”/);
  assert.match(instructions, /绑定父工作流的唯一报告位置/);
  const prompt = await readFile(new URL('../packages/investment-research/instructions.md', import.meta.url), 'utf8');
  assert.match(prompt, /host_reports_describe.*inputSchema.*host_reports_publish/);
  assert.match(prompt, /不把默认 Reports 的 content\/style 当宿主通用格式/);
  assert.match(prompt, /task\.output:\{type:"report",space:"research",path:"\.\.\.html"\}.*实际交付/);
  assert.match(prompt, /task\.output:\{type:"none"\}.*仅保留完整成员 Markdown.*不会创建报告文件/);
  assert.match(prompt, /日常问答可直接回复.*无需.*启动本工作流或生成报告/);
  assert.match(prompt, /内部数据成果和聊天总结不能替代报告文件/);
  assert.match(prompt, /未成功发布.*不能宣称报告完成/);
});
test('research instructions assign report delivery to the selected synthesizer', () => {
  assert.match(SYSTEM, /由计划指定的综合者.*报告选项交付/);
  assert.match(roleInstructions('custom', true, { synthesis: true }), /你已获得 sesame\/reports/);
  assert.doesNotMatch(roleInstructions('manager', true, { synthesis: false }), /你已获得 sesame\/reports/);
});
function fixture({ reports = false, text = role => `## ${role}\nActual fixture findings; synthetic, not market evidence.` } = {}) {
  const f = { entries: new Map(), artifacts: new Map(), resources: new Map(), jobs: new Map(), history: new Map(), operations: new Map(), requests: [], events: [], checkpoints: [], models: [{ provider: 'fixture', id: 'model', configurationDigest: 'test-only' }], output: reports ? { type: 'report', space: 'research', path: 'fixture.html' } : { type: 'none' } };
  let sequence = 0;
  f.addPlugin = (id, capabilities) => f.entries.set(id, { id, state: 'mounted', runtime_status: 'ready', agent_scope: 'all', digest: digest(id), delegatable_tools: capabilities.map(cap => cap.id), capabilities });
  f.addPlugin('sesame/plugin-manager', [{ id: 'plugin_read', effects: [] }]);
  f.addPlugin('sesame/research', ['research_methods','research_read'].map(id => ({ id, effects: [] })));
  if (reports) {
    for (const id of new Set(REPORT_CALLS.map(call => call.pluginId).filter(id => id !== 'host'))) f.addPlugin(id, REPORT_CALLS.filter(call => call.pluginId === id).map(call => ({ id: call.capabilityId, effects: [] })));
  }
  f.artifact = (kind, rows, content = {}, supplied) => {
    const bytes = JSON.stringify(rows);
    const manifest = supplied ?? { kind, schemaVersion: '1.0.0', content: { format: 'json-rows', path: 'rows.json', rowCount: rows.length, provenance: { kind: 'demo' }, ...(kind === 'report' ? { runtime: 'sesame-report/1', runtimeRevision: '1.0.0' } : {}), ...content }, dependencies: [...(rows[0]?.source_refs ?? []), ...(rows[0]?.report_ref ? [rows[0].report_ref] : [])], blobs: [{ path: 'rows.json', mediaType: 'application/json', digest: digest(bytes), size: Buffer.byteLength(bytes) }] };
    const ref = { id: 'artifact_' + ++sequence, revision: 'revision_' + sequence, digest: digest(manifest), kind, schemaVersion: '1.0.0' };
    f.artifacts.set(ref.id, { ref, rows, manifest, receipts: [] }); return ref;
  };
  const resources = {
    create: async input => {
      const ref = { id: `resource_${++sequence}`, kind: input.kind, version: 1 };
      f.resources.set(ref.id, { input, ref }); return ref;
    },
    publish: async (root, manifest) => {
      const child = [...f.resources.values()].find(value => value.input.parent?.id === root.id && value.input.name === manifest.content.path);
      const rows = JSON.parse(child.input.source.content), ref = f.artifact(manifest.kind, rows, manifest.content, manifest);
      f.artifacts.get(ref.id).manifest = clone(manifest); return { ref, receipt: { status: 'published' } };
    },
    read: async (ref, options) => {
      const value = f.artifacts.get(ref.id);
      assert.ok(value, `Unknown artifact ${ref.id}`);
      assert.deepEqual(ref, value.ref, 'Read the exact frozen artifact revision');
      if (options.part === 'manifest') return clone(value.manifest);
      if (options.part === 'metadata') return { ref: clone(value.ref), producer: { id: 'sesame/investment-research', version: 'fixture', digest: digest('fixture') } };
      if (options.part === 'receipts') return { items: clone(value.receipts) };
      const bytes = Buffer.from(JSON.stringify(value.rows)), offset = options.offset ?? 0, chunk = bytes.subarray(offset, offset + Math.min(options.length ?? 256 * 1024, 4096));
      return { content: options.encoding === 'base64' ? chunk.toString('base64') : chunk.toString('utf8'), ...(offset + chunk.length < bytes.length ? { nextOffset: offset + chunk.length } : {}) };
    },
  };
  f.host = {
    context: { pluginId: 'sesame/investment-research', models: f.models }, resources,
    plugins: { read: async id => { const entry = f.entries.get(id); if (!entry) throw new Error(`Missing ${id}`); return clone(entry); } },
    capabilities: {
      list: async ({ pluginId }) => ({ items: (pluginId === 'host' ? [{ id: 'reports.describe', effects: ['state.read'] }, { id: 'reports.publish', effects: ['artifact.write'] }] : f.entries.get(pluginId)?.capabilities ?? []).map(cap => ({ ...cap, id: pluginId === 'host' ? `host.${cap.id}` : `${pluginId}#${cap.id}`, localId: cap.id, pluginId, kind: cap.kind ?? 'function', consumers: ['agent', 'host'] })) }),
      invoke: async (id, request, options) => {
        assert.equal(id, 'host.agent.run', 'The workflow never directly invokes a source or broker');
        const existing = f.operations.get(options.operationId);
        if (existing) {
          assert.deepEqual(request, existing.request, 'Uncertain admission retries keep their frozen request');
          return { type: 'run', run: existing.ref };
        }
        const role = request.input.role, ref = { id: `run_${role}_${++sequence}` }, job = { ref, id: ref.id, parentRunId: 'workflow_original', role, request: clone(request), task: clone(options.task), status: 'completed', output: { result: { text: text(role) } } };
        f.operations.set(options.operationId, job); f.jobs.set(ref.id, job); f.requests.push(job);
        if (options.task.output.type === 'report') {
          const report = f.artifact('report', [], { entry: 'index.html' });
          f.artifacts.get(report.id).receipts.push(f.inspection(report, 'rendered', 1));
          job.report = { id: 'bound_report', revision: 1, ref: report };
          f.workflow.report = clone(job.report);
        }
        await f.onInvoke?.(job);
        return { type: 'run', run: ref };
      },
    },
    runs: {
      list: async ({ parentRunId, capabilityId }) => ({ items: [...f.jobs.values()].filter(job => job.parentRunId === parentRunId && job.capabilityId === capabilityId).map(clone) }),
      read: async (ref, options = {}) => {
        const run = clone(ref.id === f.workflow.id ? f.workflow : f.jobs.get(ref.id));
        if (!options.include) return { run };
        const records = f.history.get(ref.id) ?? [], offset = options.cursor ? Number(options.cursor.slice(9)) : 0, limit = options.limit ?? 100;
        return { run, history: { items: clone(records.slice(offset, offset + limit)), ...(offset + limit < records.length ? { nextCursor: `sequence:${offset + limit}` } : {}) } };
      },
      wait: async ref => { const run = f.jobs.get(ref.id); await f.onWait?.(run); return { reason: run.status === 'interrupted' ? 'interrupted' : 'settled', run: clone(run) }; },
    },
  };
  f.workflow = { id: 'workflow_original', capabilityId: 'sesame/investment-research#investment_research_analyze', task: { output: f.output } };
  f.inspection = (artifact, status, observedAt) => ({ artifact, status, observedAt, renderer: { name: 'sesame-report-inspector' } });
  f.input = overrides => ({ title: 'Synthetic research', question: 'Compare independent evidence and state limitations.', subjects: ['FICTIONAL'], research: { plugins: [] }, model: { provider: 'fixture', id: 'model' }, ...overrides });
  f.run = async (input, mode = 'analyze') => {
    const handler = createCapabilities(f.host).find(cap => cap.name === `investment_research_${mode}`);
    return handler.execute(input, new AbortController().signal, {
      run: { id: 'workflow_original' }, task: { output: f.output }, checkpointState: clone(f.state ?? null),
      checkpoint: async state => { f.state = clone(state); f.checkpoints.push(clone(state)); },
      ...(f.legacyHost ? {} : { setCollaboration: value => { f.collaboration = clone(value); } }),
      emit: (type, value) => f.events.push({ type, value: clone(value) }),
      interrupt: ({ reason, state, requirements }) => { f.state = clone(state); throw Object.assign(new Error(reason), { code: 'RUN_INTERRUPTED', requirements }); },
    });
  };
  return f;
}

test('eight roles research without any account or report dependencies; fixed packet retains full Markdown and references', async () => {
  const f = fixture(), source = f.artifact('data', [{ x: 1, fixture: true }]);
  const result = await f.run(f.input({ evidence_refs: [source], as_of: '2026-10-18T00:00:00Z', horizon: 'One month' }));
  assert.deepEqual(f.requests.map(job => job.role), ROLES);
  assert.ok(f.requests.every(job => job.task.agentId === job.role && job.task.output.type === 'none'));
  for (const job of f.requests) assert.deepEqual(job.request.allowedCalls, ['bull', 'bear', 'risk', 'manager'].includes(job.role) ? [ASK_CALL] : []);
  const packet = await readPacket(f.host, result.result_ref);
  assert.equal(packet.members.length, 8); assert.equal(packet.as_of, '2026-10-18T00:00:00Z');
  assert.deepEqual(packet.source_refs, [source]); assert.equal(packet.horizon, 'One month');
  assert.deepEqual(packet.members.map(member => member.markdown), f.requests.map(job => job.output.result.text));
  assert.equal(result.report_ref, undefined);
  assert.equal(f.artifacts.get(result.result_ref.id).manifest.content.provenance.kind, 'demo');
  assert.equal(f.requests.find(job => job.role === 'bear').request.input.research.members.length, 5);
});

test('explicit research stages execute only selected members, preserve custom responsibilities and freeze their output plan', async () => {
  const f = fixture();
  const workflow = { stages: [[{ id: 'facts', role: 'fundamentals' }], [{ id: 'challenge', role: 'custom', instructions: 'Test concentration in the fixed evidence.' }], [{ id: 'editor', role: 'manager' }]], synthesis: 'editor' };
  const result = await f.run(f.input({ workflow }));
  assert.deepEqual(f.requests.map(job => job.role), ['facts', 'challenge', 'editor']);
  assert.deepEqual(f.collaboration.agents.map(member => member.id), ['facts', 'challenge', 'editor']);
  assert.match(f.requests[1].request.instructions, /Test concentration/);
  assert.deepEqual(Object.keys(f.requests[2].request.input.qa_context.members), ['facts', 'challenge']);
  const packet = await readPacket(f.host, result.result_ref);
  assert.equal(packet.workflow.synthesis, 'editor'); assert.equal(packet.summary, packet.members[2].markdown);
  assert.equal(packet.members.some(member => member.role === 'news'), false);
  const calls = f.requests.length;
  await f.run(f.input({ workflow }));
  assert.equal(f.requests.length, calls, 'completed custom members are not dispatched twice');
  await assert.rejects(f.run(f.input({ workflow: { ...workflow, synthesis: 'challenge' } })), /frozen input/);
});

test('only a custom research plan requires the new host declaration hook', async () => {
  const original=fixture();original.legacyHost=true;
  assert.equal((await readPacket(original.host,(await original.run(original.input())).result_ref)).members.length,8);
  const custom=fixture();custom.legacyHost=true;
  await assert.rejects(custom.run(custom.input({workflow:{stages:[[{id:'editor',role:'manager'}]],synthesis:'editor'}})),error=>error.code==='RUN_INTERRUPTED'&&error.requirements[0].id==='HOST_WORKFLOW_PLAN_UNAVAILABLE');
  assert.equal(custom.requests.length,0);
  const current=fixture();await current.run(current.input({workflow:{stages:[[{id:'editor',role:'manager'}]],synthesis:'editor'}}));
  assert.equal(current.collaboration,null);assert.equal(current.requests.length,1);assert.equal(current.requests[0].task.agentId,undefined);
});

test('custom research QA uses the actual preceding member and rejects omitted default analysts', async () => {
  const f=fixture(),workflow={stages:[[{id:'facts',role:'custom',instructions:'Verify the source scope.'}],[{id:'editor',role:'manager'}]],synthesis:'editor'};
  await f.run(f.input({workflow}));
  const editor=f.requests.find(job=>job.role==='editor');
  const ask=input=>researchQuestion(f.host,input,new AbortController().signal,{
    run:{id:'custom_question'},provenance:{parentRunId:editor.id,agent:{runId:editor.id,input:editor.request.input}},checkpoint:async()=>{},
    interrupt:({reason})=>{throw Object.assign(new Error(reason),{code:'RUN_INTERRUPTED'});},
  });
  await assert.rejects(ask({analyst:'news',question:'Was this omitted role consulted?'}),/preceding member/);
  assert.equal(f.requests.length,2);
  const answer=await ask({analyst:'facts',question:'What exact source scope was checked?'});
  assert.equal(answer.from,'editor');assert.equal(answer.to,'facts');
  assert.match(f.requests.at(-1).request.instructions,/Verify the source scope/);
  assert.equal(f.requests.at(-1).task.agentId,'facts');
  assert.equal(f.requests.at(-1).request.allowedCalls.some(call=>call.capabilityId==='investment_research_ask'),false);
});

test('custom report synthesis retains selected plugins for QA without direct source tools', async () => {
  const f=fixture({reports:true});f.addPlugin('custom/source',[{id:'query',effects:['network']}]);
  const result=await f.run(f.input({research:{plugins:['custom/source']},workflow:{stages:[[{id:'facts',role:'manager'}],[{id:'editor',role:'custom',instructions:'Synthesize the fixed evidence.'}]],synthesis:'editor'}}));
  const facts=f.requests[0],editor=f.requests[1];
  assert.equal(facts.task.output.type,'none');assert.equal(editor.task.output.type,'report');
  assert.ok(editor.request.plugins.includes('custom/source'));
  assert.equal(editor.request.allowedCalls.some(call=>call.capabilityId==='query'),false);
  assert.equal(facts.request.instructions.includes('本轮没有可追问'),false,'A manager-like member is not the designated report author.');
  assert.equal(result.report_ref.kind,'report');
});

test('text-only synthesis retains selected Research methods without gaining direct source access', async () => {
  const f=fixture();f.addPlugin('custom/source',[{id:'query',effects:['network']}]);
  await f.run(f.input({research:{plugins:['custom/source','sesame/research']}}));
  const editor=f.requests.at(-1).request;
  assert.deepEqual(editor.allowedCalls.filter(call=>call.pluginId==='sesame/research').map(call=>call.capabilityId),['research_methods','research_read']);
  assert.equal(editor.allowedCalls.some(call=>call.pluginId==='custom/source'),false);
});

test('declared trading/process writes are excluded, explicit writes pause before any member; knowledge remains available', async () => {
  const f = fixture();
  f.addPlugin('custom/source', [{ id: 'query', effects: ['network', 'resources.publish'] }, { id: 'trade', effects: ['external-trading'] }, { id: 'command', effects: ['process.exec'] }]);
  const input = f.input({ research: { plugins: ['custom/source'], tools: ['trade'] } });
  await assert.rejects(f.run(input), error => error.code === 'RUN_INTERRUPTED' && /trading/.test(error.message));
  assert.equal(f.requests.length, 0);
  const g = fixture(); g.addPlugin('custom/source', f.entries.get('custom/source').capabilities);
  await g.run(g.input({ research: { plugins: ['custom/source'] } }));
  assert.deepEqual(g.requests[0].request.allowedCalls.map(call => call.capabilityId), ['query', 'plugin_read']);
  assert.deepEqual(g.requests.at(-1).request.allowedCalls.map(call => call.capabilityId), ['plugin_read', ASK_CALL.capabilityId], 'Synthesis asks original analysts instead of directly fetching');
  assert.ok(g.requests.every(job => job.request.plugins.includes('custom/source')));
});

test('complete tool data references survive prose-only final answers and paginated resource history', async () => {
  const f = fixture(), first = f.artifact('data', [{ source: 'original', fixture: true }]), second = f.artifact('data', [{ calculation: 42, fixture: true }]);
  f.onInvoke = job => {
    if (job.role === 'market') f.history.set(job.id, [
      ...Array.from({ length: 200 }, () => ({ type: 'artifact', data: { ref: first } })),
      { type: 'artifact', data: { ref: second } },
    ]);
  };
  const result = await f.run(f.input()), packet = await readPacket(f.host, result.result_ref);
  assert.deepEqual(packet.members.find(member => member.role === 'market').source_refs, [first, second]);
  assert.deepEqual(packet.source_refs, [first, second]);
  assert.ok(!packet.members[0].markdown.includes('sha256:'), 'Citation transport does not impose JSON copying on the Agent');
  assert.deepEqual(f.requests.find(job => job.role === 'bull').request.input.research.source_refs, [first, second]);
  assert.deepEqual(packet.members.find(member => member.role === 'news').source_refs, [], 'Other members do not inherit false source authorship');
});

test('suffix rerun retains only the completed prefix and its QA, inheriting the original research question', async () => {
  for (const role of ['risk', 'manager']) {
    const f = fixture(), seed = f.artifact('data', [{ seed: true }]), earlier = f.artifact('data', [{ earlier: true }]), later = f.artifact('data', [{ later: true }]);
    const members = ROLES.map(value => ({ role: value, markdown: `Original ${value}`, run_ref: { id: `original_${value}` }, source_refs: [] }));
    const qa = [{ from: 'bull', to: 'fundamentals', markdown: 'Earlier QA', qa_run_ref: { id: 'earlier_qa' }, run_ref: { id: 'earlier_answer' }, source_refs: [earlier] },
      { from: 'manager', to: 'fundamentals', markdown: 'Later QA must not leak backward', qa_run_ref: { id: 'later_qa' }, run_ref: { id: 'later_answer' }, source_refs: [later] }];
    const original = { schemaVersion: '1.0.0', type: PACKET_TYPE, status: 'complete', title: 'Original question', question: 'Original research question?', subjects: ['FICTIONAL'], as_of: '2026-10-18T00:00:00Z', horizon: 'Original horizon', members, qa, summary: 'Original manager', source_refs: [seed, earlier, later] };
    const resultRef = f.artifact('data', [original]), before = clone(original);
    const input = { start_from: { result_ref: resultRef, role }, research: { plugins: [] }, model: { provider: 'fixture', id: 'model' } };
    let interrupted = false;
    f.onInvoke = job => { if (!interrupted) { interrupted = true; job.status = 'interrupted'; } };
    await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' });
    f.requests[0].status = 'completed';
    const result = await f.run(input), packet = await readPacket(f.host, result.result_ref);
    const prefix = members.slice(0, ROLES.indexOf(role));
    assert.deepEqual(f.requests.map(job => job.role), ROLES.slice(ROLES.indexOf(role)), 'Only the requested suffix executes; resume reuses its accepted first job');
    assert.deepEqual(packet.members.slice(0, prefix.length), prefix);
    assert.deepEqual(f.requests[0].request.input.research.members, prefix);
    assert.equal(f.requests[0].request.input.research.start_from, undefined, 'The original full packet is provenance of the final result, not an input containing later conclusions');
    assert.deepEqual(packet.qa, [qa[0]]);
    assert.deepEqual(packet.source_refs, [seed, earlier]);
    assert.deepEqual(packet.evidence_refs, [seed]);
    assert.deepEqual(packet.start_from, input.start_from);
    assert.equal(packet.question, original.question);
    assert.equal(packet.as_of, original.as_of);
    assert.equal(packet.horizon, original.horizon);
    assert.ok(f.requests.every(job => job.request.input.qa_context?.selection));
    assert.ok(f.events.filter(event => event.type === 'handoff').every(event => f.jobs.has(event.value.fromRunId)), 'Reused prefix Runs belong to the original workflow, not new live handoffs');
    assert.deepEqual(await readPacket(f.host, resultRef), before, 'Old report and completed packet remain immutable');
  }
});

test('identical frozen handoffs in different reruns have distinct resource roots', async () => {
  const f = fixture(), roots = new Set(), create = f.host.resources.create;
  f.host.resources.create = async (...args) => {
    const [input] = args;
    if (!input.parent) {
      assert.ok(!roots.has(input.name), 'The host rejects duplicate durable resource names across operations');
      roots.add(input.name);
    }
    return create(...args);
  };
  const packet = { type: PACKET_TYPE, schemaVersion: '1.0.0', status: 'complete', title: 'Same prefix', question: 'Same question', subjects: ['FICTIONAL'], as_of: '2026-10-18', workflow: { stages: [[{ id: 'manager', role: 'manager' }]], synthesis: 'manager' }, members: [{ role: 'manager', markdown: 'Retained summary', run_ref: { id: 'fixed-manager' }, source_refs: [] }], summary: 'Retained summary', source_refs: [] };
  const first = await publishPacket(f.host, packet, 'first-workflow:handoff:manager');
  const second = await publishPacket(f.host, packet, 'second-workflow:handoff:manager');
  assert.deepEqual(await readPacket(f.host, first), await readPacket(f.host, second));
  assert.notEqual(first.id, second.id);
});

test('missing selected model pauses before research and resumes the original checkpoint after configuration is repaired', async () => {
  const f = fixture(), input = f.input({ model: { provider: 'fixture', id: 'missing' } });
  await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' }); assert.equal(f.requests.length, 0);
  f.models.push({ provider: 'fixture', id: 'missing', configurationDigest: 'repaired' });
  const result = await f.run(input);
  assert.equal((await readPacket(f.host, result.result_ref)).members.length, 8);
});

test('interrupted research rejoins the original member Run, preserving completed members and the same root', async () => {
  const f = fixture(), input = f.input();
  f.onInvoke = job => { if (job.role === 'news') { job.status = 'interrupted'; job.interrupts = [{ reason: 'Source credential missing.' }]; } };
  await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' });
  await new Promise(resolve => setImmediate(resolve));
  const original = f.requests.find(job => job.role === 'news').ref;
  const retained = clone(f.state.members);
  delete f.state.plan; // An accepted checkpoint from before optional plans must still resume.
  f.jobs.get(original.id).status = 'completed'; f.onInvoke = null;
  const result = await f.run(input), packet = await readPacket(f.host, result.result_ref);
  assert.equal(f.requests.length, 8);
  assert.deepEqual(packet.members.find(member => member.role === 'news').run_ref, original);
  for (const [role, value] of Object.entries(retained)) assert.deepEqual(packet.members.find(member => member.role === role), value);
  assert.ok([...f.operations.keys()].every(id => id.startsWith('workflow_original:')));
});

test('a custom research interruption retains the exact plan and accepted member identity', async () => {
  const f=fixture(),workflow={stages:[[{id:'facts',role:'fundamentals'}],[{id:'editor',role:'manager'}]],synthesis:'editor'},input=f.input({workflow});
  f.onInvoke=job=>{if(job.role==='editor'){job.status='interrupted';job.interrupts=[{reason:'Synthetic missing dependency'}];}};
  await assert.rejects(f.run(input),{code:'RUN_INTERRUPTED'});
  const savedPlan=clone(f.state.plan),facts=clone(f.state.members.facts),editor=f.requests.at(-1);
  editor.status='completed';f.onInvoke=null;
  const result=await f.run(input),packet=await readPacket(f.host,result.result_ref);
  assert.equal(f.requests.length,2);assert.deepEqual(f.state.plan,savedPlan);assert.deepEqual(packet.members[0],facts);assert.deepEqual(packet.members[1].run_ref,editor.ref);
});

test('custom suffix reruns reject changed retained responsibilities and predecessor stages before dispatch', async () => {
  const f=fixture(),workflow={stages:[[{id:'facts',role:'fundamentals'},{id:'context',role:'market'}],[{id:'editor',role:'manager'}]],synthesis:'editor'};
  const original=await f.run(f.input({workflow})),calls=f.requests.length;
  const changedDuties=clone(workflow);changedDuties.stages[0][0].instructions='A changed upstream responsibility';
  const changedPredecessors={...workflow,stages:[[workflow.stages[0][0]],[workflow.stages[0][1]],workflow.stages[1]]};
  for(const changed of [changedDuties,changedPredecessors]) {
    f.state=undefined;
    await assert.rejects(f.run(f.input({workflow:changed,start_from:{result_ref:original.result_ref,role:'editor'}})),error=>error.code==='RUN_INTERRUPTED'&&error.requirements[0].id==='INVALID_RESTART_PREFIX');
    assert.equal(f.requests.length,calls);
  }
});

test('uncertain child acceptance retries the same request and operation ID, without a second paid Agent', async () => {
  const f = fixture(), input = f.input(); let dropped = false;
  f.onInvoke = job => { if (job.role === 'news' && !dropped) { dropped = true; throw Object.assign(new Error('Reply lost after acceptance'), { code: 'CONNECTION_LOST' }); } };
  await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' });
  await new Promise(resolve => setImmediate(resolve));
  await f.run(input);
  assert.equal(f.requests.length, 8); assert.equal(f.requests.filter(job => job.role === 'news').length, 1);
});

test('question interruption and uncertain acceptance retain the exact analyst request and do not repeat accepted work', async () => {
  for (const failure of ['interruption', 'lost-acceptance']) {
    const f = fixture();
    await f.run(f.input());
    const bull = f.requests.find(job => job.role === 'bull'), input = { analyst: 'fundamentals', question: 'Which observation distinguishes the two cash-flow explanations?' };
    let checkpoint;
    const ask = () => researchQuestion(f.host, input, new AbortController().signal, {
      run: { id: 'question_original' }, checkpointState: clone(checkpoint),
      provenance: { parentRunId: bull.id, agent: { runId: bull.id, input: bull.request.input } },
      checkpoint: async value => { checkpoint = clone(value); },
      interrupt: ({ reason, state }) => { checkpoint = clone(state); throw Object.assign(new Error(reason), { code: 'RUN_INTERRUPTED' }); },
    });
    f.onInvoke = job => {
      assert.equal(job.request.input.qa.question, input.question);
      assert.equal(job.task.agentId, 'fundamentals');
      assert.equal(job.task.stage, 'qa');
      assert.deepEqual(job.request.allowedCalls, [], 'Answering analysts cannot recursively dispatch questions');
      if (failure === 'lost-acceptance') throw new Error('Acceptance response lost');
      job.status = 'interrupted'; job.interrupts = [{ reason: 'A required data credential is temporarily missing.' }];
    };
    await assert.rejects(ask(), { code: 'RUN_INTERRUPTED' });
    const original = f.requests.at(-1), request = clone(checkpoint.request);
    original.status = 'completed'; f.onInvoke = null;
    const answer = await ask();
    assert.equal(f.requests.length, 9, 'Resume joins the accepted analyst instead of creating a duplicate');
    assert.deepEqual(checkpoint.request, request);
    assert.equal(answer.from, 'bull'); assert.equal(answer.to, 'fundamentals');
    assert.deepEqual(answer.run_ref, original.ref);
    assert.deepEqual(await ask(), answer, 'A completed answer is retained');
    assert.equal(f.requests.length, 9);
  }
});

test('parent waits for accepted unanswered questions and passes full answers and evidence to later roles', async () => {
  const f = fixture(), source = f.artifact('data', [{ fixture: true, corroboratingObservation: 7 }]);
  f.onInvoke = job => {
    if (job.role === 'bull') f.jobs.set('question_pending', {
      id: 'question_pending', parentRunId: job.id, capabilityId: 'sesame/investment-research#investment_research_ask', status: 'running', createdAt: '2026-10-18T00:00:00Z',
      output: { from: 'bull', to: 'fundamentals', question: 'Is the cash-flow effect independent?', markdown: '## Answer\nNew corroboration with a remaining counterexample.', run_ref: { id: 'answer_original' }, source_refs: [source] },
    });
    if (['bear', 'risk', 'manager'].includes(job.role)) {
      assert.equal(job.request.input.research.qa.length, 1);
      assert.match(job.request.input.research.qa[0].markdown, /remaining counterexample/);
      assert.deepEqual(job.request.input.research.source_refs, [source]);
    }
  };
  f.onWait = job => { if (job.id === 'question_pending') job.status = 'completed'; };
  const result = await f.run(f.input()), packet = await readPacket(f.host, result.result_ref);
  assert.equal(packet.members.length, 8); assert.equal(packet.qa.length, 1);
  assert.deepEqual(packet.qa[0].qa_run_ref, { id: 'question_pending' });
  assert.deepEqual(packet.source_refs, [source]);
  assert.equal(f.requests.filter(job => job.role === 'manager').length, 1);
});

test('only manager gets reports and parent output; report artifact is adopted without replacing its bytes', async () => {
  const f = fixture({ reports: true }), result = await f.run(f.input());
  const manager = f.requests.at(-1);
  assert.deepEqual(manager.request.allowedCalls, [...REPORT_CALLS, ASK_CALL]);
  assert.deepEqual(manager.task.output, { type: 'report', target: 'parent' });
  assert.ok(f.requests.slice(0, -1).every(job => !job.request.plugins.includes('sesame/reports')));
  assert.deepEqual(result.report_ref, manager.report.ref);
  assert.equal([...f.artifacts.values()].filter(value => value.ref.kind === 'report').length, 1);
  assert.deepEqual((await readPacket(f.host, result.result_ref)).report_ref, manager.report.ref);
});

test('failed latest render check interrupts but fixing the same receipt does not restart completed manager', async () => {
  const f = fixture({ reports: true }), input = f.input();
  f.onInvoke = job => { if (job.role === 'manager') f.artifacts.get(job.report.ref.id).receipts.push(f.inspection(job.report.ref, 'failed', 2)); };
  await assert.rejects(f.run(input), error => error.code === 'RUN_INTERRUPTED' && /report_check/.test(error.message));
  const manager = f.requests.at(-1); f.artifacts.get(manager.report.ref.id).receipts.push(f.inspection(manager.report.ref, 'rendered', 3));
  const result = await f.run(input);
  assert.equal(f.requests.length, 8); assert.deepEqual(result.report_ref, manager.report.ref);
});

test('browser rendering cannot replace a missing or failed exact-revision report inspection', async () => {
  for (const checked of [false, true]) {
    const f = fixture({ reports: true }), input = f.input();
    f.onInvoke = job => {
      if (job.role !== 'manager') return;
      const artifact = f.artifacts.get(job.report.ref.id);
      artifact.receipts = checked ? [f.inspection(job.report.ref, 'failed', 2)] : [];
      artifact.receipts.push({ artifact: job.report.ref, status: 'rendered', observedAt: 3, renderer: { name: 'sesame-report' } });
      artifact.receipts.push(f.inspection({ ...job.report.ref, revision: 'another_revision' }, 'rendered', 4));
    };
    await assert.rejects(f.run(input), error => error.code === 'RUN_INTERRUPTED' && /report_check/.test(error.message));
    assert.equal(f.state.reportRef, undefined);
  }
});

test('a repaired parent report revision resumes the same workflow without a second manager or report binding', async () => {
  const f = fixture({ reports: true }), input = f.input();
  f.onInvoke = job => { if (job.role === 'manager') f.artifacts.get(job.report.ref.id).receipts.push(f.inspection(job.report.ref, 'failed', 2)); };
  await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' });
  const manager = f.requests.at(-1), original = clone(manager.report.ref), artifact = f.artifacts.get(original.id);
  const repaired = { ...original, revision: 'repaired_revision', digest: digest('corrected report HTML') };
  artifact.ref = repaired; artifact.receipts = [f.inspection(repaired, 'rendered', 3)];
  f.workflow.report = { ...f.workflow.report, revision: 2, ref: repaired };
  const result = await f.run(input);
  assert.equal(f.requests.length, 8); assert.deepEqual(manager.report.ref, original);
  assert.equal(f.workflow.report.id, manager.report.id); assert.deepEqual(result.report_ref, repaired);
  assert.deepEqual((await readPacket(f.host, result.result_ref)).report_ref, repaired);
});

test('report-only consumes a complete original packet without source plugins, account or analyst dispatch', async () => {
  const f = fixture({ reports: true }), source = f.artifact('data', [{ nativeValue: 6.243, fixture: true }]);
  const packet = { schemaVersion: '1.0.0', type: PACKET_TYPE, status: 'complete', title: 'Retained research', question: 'Explain the corrected fixed measure.', subjects: ['FICTIONAL'], as_of: '2026-10-18T00:00:00Z',
    members: ROLES.map(role => ({ role, markdown: role === 'manager' ? 'Original manager judgment.' : 'Full original research with corrected measure.', run_ref: { id: 'original_' + role }, source_refs: [source] })), summary: 'Original manager judgment.', source_refs: [source] };
  const ref = await publishPacket(f.host, packet, 'test-original');
  const result = await f.run({ result_ref: ref, model: { provider: 'fixture', id: 'model' } }, 'report');
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].role, 'manager'); assert.equal(f.requests[0].task.agentId, undefined);
  assert.deepEqual(f.requests[0].request.allowedCalls, REPORT_CALLS); assert.deepEqual(result.result_ref, ref);
  assert.equal(f.requests[0].request.input.qa_context, undefined);
  assert.doesNotMatch(f.requests[0].request.instructions, /investment_research_ask/);
  assert.match(f.requests[0].request.instructions, /仅重写报告/);
  assert.deepEqual(await readPacket(f.host, ref), packet, 'Presentation does not rewrite original research');
});

test('large complete handoffs use a fixed data reference, never a silently truncated summary', async () => {
  const f = fixture({ text: role => `## ${role}\n${'中文完整证据。'.repeat(12000)}` });
  const result = await f.run(f.input()), managerInput = f.requests.at(-1).request.input;
  assert.ok(managerInput.context_ref); assert.equal(managerInput.research, undefined);
  const [handoff] = await readRows(f.host, managerInput.context_ref);
  assert.equal(handoff.members.length, 7); assert.ok(handoff.members.every(member => member.markdown.endsWith('中文完整证据。')));
  const packet = await readPacket(f.host, result.result_ref);
  assert.equal(packet.members.length, 8); assert.equal(packet.members[0].markdown.length, f.requests[0].output.result.text.length);
});

test('workflows, scoped questions and deterministic event outcomes retain separate public contracts', async () => {
  const manifest = readPackageDirectory(new URL('../packages/investment-research/', import.meta.url)).capabilities;
  assert.deepEqual(manifest.capabilities.map(cap => cap.id), ['investment_research_start', 'investment_research_analyze', 'investment_research_report', 'investment_research_ask', 'investment_research_event_outcomes']);
  assert.ok(manifest.capabilities.slice(0, 4).every(cap => cap.resumable && cap.execution === 'run'));
  assert.ok(manifest.capabilities.slice(0, 3).every(cap => cap.kind === 'workflow'));
  assert.equal(manifest.capabilities[3].kind, 'function');
  assert.equal(manifest.capabilities[4].kind, 'function');
  assert.equal(manifest.capabilities[4].execution, 'immediate');
  assert.deepEqual(manifest.capabilities[4].effects, ['resources.read', 'resources.write']);
  assert.deepEqual(manifest.capabilities[1].collaboration, COLLABORATION);
  assert.equal(manifest.capabilities[0].collaboration, undefined);
  for (const cap of manifest.capabilities) for (const field of ['execution', 'backend', 'account', 'interval_minutes', 'report']) assert.equal(cap.inputSchema.properties[field], undefined);
});

test('complete research rejects false protocols, missing members and inconsistent source identity', async () => {
  const f = fixture(), source = f.artifact('data', [{ fixture: true }]);
  const result = await f.run(f.input({ evidence_refs: [source] }));
  const packet = await readPacket(f.host, result.result_ref);
  for (const change of [
    value => { value.type = 'unrelated.result'; },
    value => { value.schemaVersion = '2.0.0'; },
    value => { value.members.pop(); },
    value => { value.members[1] = clone(value.members[0]); },
    value => { value.members[0].run_ref.id = ''; },
    value => { value.summary = 'Not the frozen synthesizer output'; },
    value => { value.source_refs = []; },
    value => { value.workflow = { stages: [[{ id: 'other', role: 'manager' }]], synthesis: 'other' }; },
  ]) {
    const invalid = clone(packet); change(invalid);
    const ref = f.artifact('data', [invalid]);
    await assert.rejects(readPacket(f.host, ref), { code: 'INVALID_RESEARCH_RESULT' });
  }
  const read = f.host.resources.read;
  f.host.resources.read = async (ref, options) => options.part === 'metadata'
    ? { ref: { ...ref, revision: 'another-revision' }, producer: { id: 'sesame/investment-research' } } : read(ref, options);
  await assert.rejects(readPacket(f.host, result.result_ref), { code: 'INVALID_RESEARCH_RESULT' });
});

test('research resume freezes model configuration even if the original caller omitted its digest', async () => {
  const f = fixture(), input = f.input();
  f.onInvoke = job => { if (job.role === 'news') job.status = 'interrupted'; };
  await assert.rejects(f.run(input), { code: 'RUN_INTERRUPTED' });
  const requests = f.requests.length, frozen = clone(f.state.models);
  f.models[0].configurationDigest = 'changed-configuration';
  await assert.rejects(f.run(input), error => error.code === 'RUN_INTERRUPTED' && /configuration has changed/.test(error.message));
  assert.deepEqual(f.state.models, frozen); assert.equal(f.requests.length, requests);
  f.models[0].configurationDigest = frozen.news.configurationDigest;
  f.requests.find(job => job.role === 'news').status = 'completed'; f.onInvoke = null;
  await f.run(input); assert.equal(f.requests.length, 8);
});

test('empty and unknown effects are not silently accepted as research-safe declarations', async () => {
  for (const effects of [[], ['unknown.future.effect'], ['read', 'unknown.future.effect']]) {
    const f = fixture(); f.addPlugin('custom/source', [{ id: 'opaque', effects }]);
    await assert.rejects(f.run(f.input({ research: { plugins: ['custom/source'], tools: ['opaque'] } })), error => error.code === 'RUN_INTERRUPTED' && error.requirements[0].id === 'READ_ONLY_RESEARCH');
    assert.equal(f.requests.length, 0);
  }
});

test('explicit history selection grants only reviewed arithmetic/read capabilities and carries fixed refs through Research stages', async () => {
  const f = fixture({ reports: true }), seed = f.artifact('data', [{ fixture: true, input: 'fixed-history-envelope' }]);
  f.addPlugin('sesame/historical-evidence', [
    { id: 'historical_evidence_match', effects: [] },
    { id: 'historical_evidence_calibrate', effects: [] },
    { id: 'historical_evidence_from_ref', effects: ['resources.read'] },
  ]);
  const result = await f.run(f.input({ evidence_refs: [seed], research: { plugins: ['sesame/historical-evidence'] } }), 'start');
  const selected = role => f.requests.find(job => job.role === role).request.allowedCalls.filter(call => call.pluginId === 'sesame/historical-evidence').map(call => call.capabilityId);
  assert.deepEqual(selected('analysis'), ['historical_evidence_match', 'historical_evidence_calibrate', 'historical_evidence_from_ref']);
  assert.deepEqual(selected('scope'), []); assert.deepEqual(selected('synthesis'), []);
  const analysis = f.requests.find(job => job.role === 'analysis');
  assert.match(analysis.request.instructions, /exploratory/);
  assert.match(analysis.request.instructions, /禁止回填虚构旧日期/);
  assert.match(analysis.request.instructions, /无需所有检验同时通过/);
  assert.ok((await readPacket(f.host, result.result_ref)).source_refs.some(ref => ref.id === seed.id && ref.digest === seed.digest));
  assert.equal(readOnly({ id: 'sesame/historical-evidence#historical_evidence_calibrate', kind: 'function', effects: ['application-configuration'] }), false);
  assert.equal(readOnly({ id: 'custom/method#historical_evidence_calibrate', kind: 'function', effects: [] }), false);
});

test('Research start executes report-driven stages with separate actual permissions and frozen user brief', async () => {
  const f=fixture({reports:true});
  f.workflow.capabilityId='sesame/investment-research#investment_research_start';
  f.addPlugin('custom/source',[{id:'query',effects:['network','resources.publish']}]);
  f.addPlugin('custom/method',[{id:'calculate',effects:['resources.read','resources.publish']}]);
  f.addPlugin('sesame/news-stream',[{id:'news_parse_feed',effects:['resources.read','resources.publish']}]);
  const report_brief={questions:['Which published events are scheduled?'],delivery:'Only factual schedule; no directional prediction.'};
  const input=f.input({report_brief,research:{plugins:['custom/source','custom/method','sesame/news-stream']}});
  const result=await f.run(input,'start');
  assert.deepEqual(f.requests.map(job=>job.role),['scope','evidence','analysis','synthesis']);
  const calls=role=>f.requests.find(job=>job.role===role).request.allowedCalls.map(call=>`${call.pluginId}#${call.capabilityId}`);
  assert.deepEqual(calls('scope'),['sesame/plugin-manager#plugin_read','sesame/research#research_methods','sesame/research#research_read']);
  assert.ok(calls('evidence').includes('custom/source#query'));
  assert.ok(calls('evidence').includes('sesame/news-stream#news_parse_feed'));
  assert.ok(calls('analysis').includes('custom/method#calculate'));
  assert.ok(calls('analysis').includes('custom/source#query'), 'An authorized source can resolve a concrete analytical gap');
  assert.ok(calls('evidence').includes('sesame/research#research_read'));
  assert.ok(calls('synthesis').includes('sesame/reports#components_show'));
  assert.ok(calls('synthesis').includes('sesame/reports#report_prepare'));
  assert.ok(calls('synthesis').includes('sesame/research#research_read'));
  assert.equal(calls('synthesis').includes('custom/source#query'),false);
  assert.equal(f.requests.filter(job=>job.task.output.type==='report').length,1);
  assert.ok(result.report_ref);
  const packet=await readPacket(f.host,result.result_ref);
  assert.deepEqual(packet.report_brief,report_brief);
  assert.deepEqual(packet.members.map(m=>m.role),['scope','evidence','analysis','synthesis']);
  assert.ok(f.requests.every(job=>job.request.input.research.report_brief.delivery===report_brief.delivery));
  await f.run(input,'start');
  assert.equal(f.requests.length,4,'Resume never restarts completed stages');
  await assert.rejects(f.run({...input,report_brief:{objective:'Changed scope'}},'start'),/frozen input/);
});

test('Research start honors custom members and task-specific delivery and requires actual report delivery', async () => {
  const f=fixture({reports:true});
  const report_brief={objective:'Only the requested result',questions:['What is the measured change?'],delivery:'One comparison with a short explanation'};
  const workflow={stages:[[{id:'facts',role:'custom',instructions:'Read supplied evidence only.'}],[{id:'editor',role:'manager'}]],synthesis:'editor'};
  const result=await f.run(f.input({report_brief,workflow}),'start');
  assert.deepEqual(f.requests.map(job=>job.role),['facts','editor']);
  const packet=await readPacket(f.host,result.result_ref);
  assert.deepEqual(packet.report_brief,report_brief);
  const withoutReport=fixture();
  await assert.rejects(withoutReport.run(withoutReport.input(),'start'),{code:'REPORT_OUTPUT_REQUIRED'});
  assert.equal(withoutReport.requests.length,0);
});

test('Research methods remain available with an explicit empty source grant, without granting source or configuration tools', async () => {
  const f=fixture({reports:true});
  f.addPlugin('custom/source',[{id:'query',effects:['network','resources.publish']}]);
  await f.run(f.input({research:{plugins:['custom/source'],tools:[]}}),'start');
  const evidence=f.requests.find(job=>job.role==='evidence').request;
  assert.ok(evidence.plugins.includes('sesame/research'));
  assert.deepEqual(evidence.allowedCalls.filter(call=>call.pluginId==='sesame/research').map(call=>call.capabilityId),['research_methods','research_read']);
  assert.equal(evidence.allowedCalls.some(call=>call.pluginId==='custom/source'),false);
  for (const id of ['research_methods','research_read']) {
    assert.equal(readOnly({id:`sesame/research#${id}`,kind:'function',effects:[]}),true);
    assert.equal(readOnly({id:`sesame/research#${id}`,kind:'function',effects:['application-configuration']}),false);
  }
});


test('explicit public plugin_read has the same permission as automatic knowledge reading, without granting installation or configuration', async () => {
  const f = fixture();
  f.addPlugin('sesame/plugin-manager', ['plugin_read', 'plugin_install', 'plugin_configure'].map(id => ({ id, effects: [] })));
  const selection = await selectResearch(f.host, { plugins: ['sesame/plugin-manager'], tools: ['sesame/plugin-manager#plugin_read'] });
  assert.deepEqual(selection.allowedCalls, [{ pluginId: 'sesame/plugin-manager', capabilityId: 'plugin_read' }]);
  for (const id of ['plugin_install', 'plugin_configure']) await assert.rejects(selectResearch(f.host, { plugins: ['sesame/plugin-manager'], tools: [`sesame/plugin-manager#${id}`] }), { code: 'READ_ONLY_RESEARCH' });
  assert.equal(readOnly({ id: 'sesame/plugin-manager#plugin_read', kind: 'function', effects: ['application-configuration'] }), false);
});

test('host report grants are explicitly validated and are not treated as an installed plugin or revision', async () => {
  const f = fixture({ reports: true });
  const selection = await reportSelection(f.host);
  assert.ok(selection.allowedCalls.some(call => call.pluginId === 'host' && call.capabilityId === 'reports.publish'));
  assert.equal(selection.plugins.includes('host'), false);
  assert.equal(selection.revisions.some(revision => revision.id === 'host'), false);
  const list = f.host.capabilities.list;
  f.host.capabilities.list = input => input.pluginId === 'host' ? { items: [] } : list(input);
  await assert.rejects(reportSelection(f.host), error => error.code === 'DEPENDENCY_UNAVAILABLE' && /Sesame >=0.3.0-dev.2/.test(error.message));
});
