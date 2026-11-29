import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { perform } from '@sesame/plugin-sdk/evaluation';
import { readPackageDirectory } from '@sesame/plugin-sdk/surface';
import {
  auditCalls,
  auditEvalReport,
  auditPiJsonl,
  findSessionJsonlInDir,
  formatComplianceMarkdown,
  listRoutingMatrix,
} from './lib/routing-audit.js';

const commands = readPackageDirectory(new URL('.', import.meta.url)).tools.map(tool => tool.name);

function withinRoot(targetPath, rootDir) {
  if (!rootDir) return false;
  const rel = relative(resolve(rootDir), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertReadablePath(targetPath, context) {
  const resolved = resolve(context.workspaceRoot || '.', targetPath);
  const roots = context.filePolicy?.readRoots?.length
    ? context.filePolicy.readRoots
    : [context.workspaceRoot, context.storageRoot].filter(Boolean);
  if (!roots.some(root => withinRoot(resolved, root))) {
    throw new Error(`Path is outside authorized read roots: ${targetPath}`);
  }
  return resolved;
}

export function createCapabilities(host) {
  const buildEnv = () => {
    const context = host.context;
    if (!context.workspaceRoot) throw Error('A conversation workspace is required');
    return {
      draftRoot: join(context.workspaceRoot, 'plugin-drafts'),
      recordRoot: join(context.storageRoot, 'sessions', context.sessionId),
      async query(command, filter) {
        const providerId = command === 'findings.inbox' ? 'host#findings' : 'host#traces';
        const sources = await host.data.sources({ providerId });
        if (!sources.items[0]) throw Error('The host data source is unavailable');
        const { limit = 50, cursor, ...query } = filter;
        return host.data.query({ source: sources.items[0].ref, input: query, limit, ...(cursor ? { cursor } : {}) });
      },
    };
  };

  async function loadDraftWorkflows(env, draft, workflowFilter = null) {
    if (!draft) return [];
    const graph = await perform('workflow.graph', { draft }, env);
    const defs = (graph.workflows ?? []).map(item => item.definition ?? item);
    if (!workflowFilter) return defs;
    return defs.filter(d => d.id === workflowFilter || d.qualifiedId === workflowFilter);
  }

  async function safeTraceDigestCount(env) {
    try {
      const page = await env.query('trace.ls', { limit: 200 });
      return new Set((page?.items ?? []).map(item => item.context_digest).filter(Boolean)).size;
    } catch {
      return null;
    }
  }

  async function recordAuditFindings(env, audits, includeWarnings) {
    const recorded = [];
    for (const a of audits) {
      const items = [
        ...a.failures.map(f => ({ severity: 'FAIL', ...f })),
        ...(includeWarnings ? a.warnings.map(w => ({ severity: 'WARN', ...w })) : []),
      ];
      for (const item of items) {
        const evidence = `routing-audit://${a.scenarioType}/${item.code}/${a.label}`;
        const note = `[${item.severity}] ${a.label} (${a.scenarioTitle}): ${item.detail}`;
        const row = await perform('findings.add', { source: 'program', evidence, note }, env);
        recorded.push({ id: row.id, severity: item.severity, code: item.code, evidence });
      }
    }
    return recorded;
  }

  return commands.map(name => ({
    name,
    async execute(args = {}) {
      const env = buildEnv();

      if (name === 'optimizer_routing_rules') {
        const workflows = await loadDraftWorkflows(env, args.draft);
        const matrix = listRoutingMatrix({ scenario: args.scenario ?? null, workflows });
        let installedPlugins = null;
        try {
          if (typeof host.plugins?.search === 'function') {
            const found = await host.plugins.search({ limit: 100 });
            installedPlugins = (found?.items ?? []).map(p => ({
              id: p.id,
              state: p.state ?? null,
              loaded: Boolean(p.loaded),
            }));
          }
        } catch {}
        return { ...matrix, ...(installedPlugins ? { installedPlugins } : {}) };
      }

      if (name === 'optimizer_routing_audit') {
        const source = args.source ?? 'session';
        const scenario = args.scenario ?? (source === 'session' ? 'live_autonomous' : 'auto');
        const workflowDefinitions = await loadDraftWorkflows(env, args.draft, args.workflow ?? null);
        const activeConditions = args.active_conditions ?? {};

        let audits = [];
        let summary = null;
        if (source === 'calls') {
          if (!Array.isArray(args.calls)) throw new Error('calls array is required when source="calls"');
          const audit = auditCalls(scenario, args.calls, {
            turnToolGroups: args.turn_tool_groups ?? null,
            label: args.label ?? scenario,
            source: 'calls',
            workflowDefinitions,
            activeConditions,
          });
          audits = [audit];
        } else if (source === 'session') {
          const jsonlPath = findSessionJsonlInDir(join(host.context.workspaceRoot, 'sessions'));
          if (!jsonlPath) throw new Error('No Pi session .jsonl found in current conversation workspace');
          const traceDigestCount = await safeTraceDigestCount(env);
          const audit = await auditPiJsonl(jsonlPath, scenario, {
            label: args.label ?? host.context.sessionId ?? 'session',
            workflowDefinitions,
            activeConditions,
            traceDigestCount,
          });
          audits = [audit];
        } else if (source === 'jsonl') {
          if (!args.path) throw new Error('path is required when source="jsonl"');
          const resolved = assertReadablePath(args.path, host.context);
          const audit = await auditPiJsonl(resolved, scenario, {
            label: args.label,
            workflowDefinitions,
            activeConditions,
          });
          audits = [audit];
        } else if (source === 'eval_report') {
          if (!args.path) throw new Error('path is required when source="eval_report"');
          const resolved = assertReadablePath(args.path, host.context);
          const report = JSON.parse(await readFile(resolved, 'utf8'));
          summary = await auditEvalReport(report, { workflowDefinitions });
          audits = summary.results;
        } else {
          throw new Error(`Unsupported audit source: ${source}`);
        }

        const recordedFindings = args.record_findings
          ? await recordAuditFindings(env, audits, Boolean(args.record_warnings))
          : [];

        return {
          source,
          summary: summary ?? {
            totalChecked: audits.length,
            pass: audits.filter(a => a.status === 'PASS').length,
            warn: audits.filter(a => a.status === 'WARN').length,
            fail: audits.filter(a => a.status === 'FAIL').length,
          },
          audits,
          recordedFindings,
          markdown: formatComplianceMarkdown(`Plugin Routing Compliance (${source})`, audits),
        };
      }

      return perform(name.slice('optimizer_'.length).replace('_', '.'), args, env);
    },
  }));
}
