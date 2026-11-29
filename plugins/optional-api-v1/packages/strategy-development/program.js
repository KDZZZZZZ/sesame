import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '@sesame/plugin-sdk/protocol';
import { isRef, publishRecord, readRecord, requireThat } from './records.js';

export const PROGRAM = 'strategy-development.program';
const runtimeVersion = 'strategy-ctx-v1';
const triggers = new Set(['bar_closed', 'semantic_event', 'data_update', 'model_result', 'order_update', 'fill', 'position_update', 'timer', 'quote']);
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function bundlePath(path) {
  requireThat(nonempty(path) && path.length <= 240 && /^[A-Za-z0-9._/-]+$/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.endsWith('.')
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),
  'Program files need portable relative names inside the bundle: ' + path);
  return path;
}

function callback(value) {
  const parts = typeof value === 'string' ? value.split(':') : [];
  requireThat(parts.length === 2 && identifier(parts[1]) && parts[0].endsWith('.py'), 'Expected a Python file:function entry: ' + value);
  return { path: bundlePath(parts[0]), name: parts[1] };
}

function validTriggers(values) {
  return Array.isArray(values) && values.length > 0 && new Set(values).size === values.length && values.every(kind => triggers.has(kind));
}

export function describeProgram(manifest) {
  requireThat(object(manifest) && nonempty(manifest.strategyId), 'The program manifest needs a strategyId.');
  const entry = manifest.implementation?.program?.entry ?? manifest.entry;
  requireThat(!manifest.entry || !manifest.implementation?.program?.entry || manifest.entry === manifest.implementation.program.entry,
    'The program manifest declares two different entries.');
  const main = callback(entry), callbacks = [main], paths = new Set([main.path]);
  requireThat(manifest.triggers === undefined || validTriggers(manifest.triggers), 'Declare distinct supported strategy event triggers.');
  requireThat(manifest.files === undefined || Array.isArray(manifest.files), 'manifest.files lists the additional program files.');
  for (const file of manifest.files ?? []) paths.add(bundlePath(file));
  requireThat(manifest.modules === undefined || object(manifest.modules) || Array.isArray(manifest.modules), 'Declare ordered strategy modules.');
  const modules = Array.isArray(manifest.modules) ? manifest.modules : Object.entries(manifest.modules ?? {}).map(([id, def]) =>
    ({ ...(typeof def === 'string' ? { entry: def } : def), id }));
  const ids = new Set();
  for (const module of modules) {
    requireThat(object(module) && nonempty(module.id) && module.id !== 'strategy' && !ids.has(module.id) && module.entry !== entry,
      'Each additional strategy module requires a distinct id and an entry separate from the main callback.');
    requireThat(module.triggers === undefined || validTriggers(module.triggers), 'Unsupported event trigger in module ' + module.id);
    ids.add(module.id);
    const target = callback(module.entry);
    paths.add(target.path); callbacks.push(target);
  }
  requireThat(manifest.inputs === undefined || object(manifest.inputs), 'Declare strategy inputs as a map of source aliases.');
  let bars = 0, primary = 0;
  for (const [name, item] of Object.entries(manifest.inputs ?? {})) {
    requireThat(nonempty(name) && object(item) && ['bars', 'quotes', 'numeric', 'semantic_events'].includes(item.kind), 'Unsupported input kind for ' + name);
    if (item.kind === 'bars') {
      bars++;
      requireThat(item.closedOnly !== false, 'The native program adapter consumes closed bars.');
    }
    if (item.primary === true || item.binding === 'primary') {
      requireThat(item.kind === 'bars', 'The primary input must be closed bars.'); primary++;
    }
  }
  requireThat(primary <= 1 && (bars <= 1 || primary === 1), 'Mark one primary bars input when there are multiple bar series.');
  requireThat(manifest.modelNodes === undefined || object(manifest.modelNodes), 'modelNodes must map names to closed decision declarations.');
  requireThat(manifest.modelBindings === undefined || object(manifest.modelBindings), 'modelBindings must map names to pinned model identities.');
  for (const [name, node] of Object.entries(manifest.modelNodes ?? {})) {
    requireThat(object(node) && Array.isArray(node.choices) && node.choices.length >= 2 && node.choices.length <= 32
      && node.choices.every(nonempty) && new Set(node.choices).size === node.choices.length && node.choices.includes(node.fallbackChoice),
    'Model node ' + name + ' needs distinct closed choices and a declared fallback.');
    requireThat(['account', 'market'].includes(node.feedback) && Number.isSafeInteger(node.timeoutMs) && node.timeoutMs > 0
      && Number.isSafeInteger(node.ttlMs) && node.ttlMs > 0, 'Declare feedback, timeoutMs and ttlMs for model node ' + name);
    requireThat(nonempty(node.modelBinding) || object(node.model), 'Declare a model binding for ' + name);
    const model = node.model ?? manifest.modelBindings?.[node.modelBinding];
    if (model !== undefined) requireThat(object(model) && nonempty(model.provider) && nonempty(model.id)
      && /^sha256:[0-9a-f]{64}$/.test(model.configurationDigest), 'Invalid pinned model identity for ' + name);
    paths.add(bundlePath(node.promptFile));
  }
  requireThat(manifest.distributions === undefined || object(manifest.distributions) && Object.entries(manifest.distributions)
    .every(([name, version]) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && nonempty(version) && /^[A-Za-z0-9.+!_-]+$/.test(version)),
  'Declare external Python distributions using exact versions.');
  requireThat(paths.size <= 64 && new Set([...paths].map(path => path.toLowerCase())).size === paths.size, 'Use up to 64 distinct program file names across supported platforms.');
  const names = new Set([...paths].map(path => path.toLowerCase()));
  for (const name of names) {
    const parts = name.split('/');
    requireThat(parts.slice(0, -1).every((_, i) => !names.has(parts.slice(0, i + 1).join('/'))), 'A program file also names a directory: ' + name);
  }
  return { entry, main, callbacks, paths: [...paths].sort(), modules: modules.map(({ id, entry, triggers, inputs, outputs }) =>
    ({ id, entry, ...(triggers ? { triggers } : {}), ...(inputs ? { inputs } : {}), ...(outputs ? { outputs } : {}) })) };
}

async function checkPython(host, files, callbacks, distributions, python, signal) {
  const stdin = JSON.stringify({ files: Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith('.py'))), callbacks, distributions });
  requireThat(stdin.length <= 1024 * 1024, 'The Python syntax-check input exceeds 1 MiB.');
  const run = await host.capabilities.invoke('host.process.exec', { argv: [python ?? 'python', '-I', '-B',
    fileURLToPath(new URL('./validate-program.py', import.meta.url))], cwd: host.context.workspaceRoot, stdin, timeoutMs: 30000 }, { signal });
  requireThat(run.type === 'run' && run.run?.id, 'Program compilation requires a tracked Python process.');
  for (;;) {
    signal?.throwIfAborted();
    const observed = await host.runs.wait(run.run, { until: 'settled', timeoutMs: 30000, signal });
    if (observed.reason === 'timeout' && ['queued', 'running', 'cancelling'].includes(observed.run.status)) continue;
    requireThat(observed.run.status === 'completed' && observed.run.output?.exitCode === 0,
      observed.run.error?.details?.output ?? observed.run.error?.message ?? 'Program syntax verification did not complete.');
    const report = JSON.parse(observed.run.output.output.trim());
    requireThat(report.ok === true, 'Strategy program compilation: ' + report.issue);
    return;
  }
}

export async function buildProgram(host, input, readWorkspace, signal) {
  requireThat(input.manifest_path, 'Supply manifest_path to freeze a strategy program.');
  const manifest = JSON.parse(await readWorkspace(host, input.manifest_path, 128 * 1024));
  const description = describeProgram(manifest), files = Object.create(null);
  if (object(manifest.modules)) {
    // Artifact canonicalization sorts object keys. Preserve the author's declared callback order.
    manifest.modules = Object.entries(manifest.modules).map(([id, spec]) => ({ ...(typeof spec === 'string' ? { entry: spec } : spec), id }));
  }
  let total = 0;
  for (const path of description.paths) {
    signal?.throwIfAborted();
    const from = path === description.main.path && input.program_path ? input.program_path : join(dirname(input.manifest_path), path);
    files[path] = await readWorkspace(host, from, 512 * 1024);
    total += Buffer.byteLength(files[path]);
    requireThat(total <= 768 * 1024, 'The frozen program bundle exceeds 768 KiB.');
  }
  for (const [node, model] of Object.entries(manifest.modelNodes ?? {})) {
    requireThat(files[model.promptFile].trim(), 'The frozen model prompt is empty for node ' + node);
  }
  await checkPython(host, files, description.callbacks, manifest.distributions ?? {}, input.python_path, signal);
  const runtime = await host.capabilities.invoke('sesame/backtrader#backtrader_program_runtime', {}, { signal });
  requireThat(runtime.type === 'result' && runtime.value.runtimeVersion === runtimeVersion && /^sha256:[a-f0-9]{64}$/.test(runtime.value.adapterDigest),
    'Activate the Backtrader adapter for ' + runtimeVersion + ' before building this program.');
  const record = { version: 1, runtimeVersion, adapterDigest: runtime.value.adapterDigest, manifest, files };
  const programDigest = digest(record);
  const ref = await publishRecord(host, PROGRAM, record, 'program-' + programDigest.slice(7));
  return { strategyId: manifest.strategyId, entry: description.entry, modules: description.modules,
    inputs: Object.keys(manifest.inputs ?? {}), modelNodes: Object.keys(manifest.modelNodes ?? {}),
    ref, digest: programDigest, adapterDigest: runtime.value.adapterDigest, runtimeVersion };
}

export const behaviorDigest = implementation => implementation?.program
  ? digest([implementation.program.digest, implementation.program.adapterDigest]) : implementation?.nativeHash;

export async function checkedProgram(host, program) {
  requireThat(isRef(program?.ref, 'resource') && program.runtimeVersion === runtimeVersion && /^sha256:[a-f0-9]{64}$/.test(program.adapterDigest),
    'Build a fixed strategy program and adapter before execution.');
  const record = await readRecord(host, program.ref, PROGRAM);
  requireThat(record.runtimeVersion === runtimeVersion && digest(record) === program.digest &&
    (!record.adapterDigest || record.adapterDigest === program.adapterDigest), 'The program artifact differs from the fixed build.');
  return record;
}
