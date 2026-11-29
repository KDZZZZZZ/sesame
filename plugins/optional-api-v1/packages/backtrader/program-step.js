import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '@sesame/plugin-sdk/protocol';
import { readSelection, VERSION } from './environment.js';
import { runProcess } from './execution.js';
import { fixedRows } from './fixed-input.js';
import { residentStep } from './resident-step.js';
import { loadProgram } from './program-inputs.js';

function completed(result, receipt) {
  const message = result.error?.message ?? 'Online program step failed';
  check(result.status === 'completed', message,
    message.startsWith('MARKET_ORDER_FORBIDDEN:') ? 'MARKET_ORDER_FORBIDDEN' : 'STRATEGY_STEP_FAILED');
  return { ...result, programDigest: receipt.programDigest, adapterDigest: receipt.adapterDigest };
}

export async function programStep(host, args, signal) {
  signal?.throwIfAborted();
  check(typeof args.instance_id === 'string' && args.instance_id.length > 0 && args.adapter_digest,
    'An online step requires an instance and its pinned adapter', 'INVALID_ARGUMENT');
  const checkpoint = args.checkpoint ?? null;
  if (checkpoint) check(Buffer.byteLength(JSON.stringify(checkpoint)) <= 2 * 1024 * 1024,
    'Online checkpoint exceeds 2MiB', 'INVALID_ARGUMENT');
  const inputs = { ...checkpoint?.programInputs, ...args.program_inputs };
  const data = args.data ?? checkpoint?.data ?? null;
  const [program, fixed, env] = await Promise.all([
    loadProgram(host, { program_ref: args.program_ref, adapter_digest: args.adapter_digest, program_inputs: inputs }, signal, { online: true }),
    data ? fixedRows(host, data, {}, true, 0) : { rows: [], coverage: null },
    readSelection(host),
  ]);
  const resident=args.worker_mode==='resident';
  const directory = resident ? null : await mkdtemp(join(host.context.workspaceRoot, '.backtrader-step-'));

  let preserve = false;
  try {
    const request={ operation: 'step', instance: args.instance_id, event: args.event,
      requiredRuntime: { platform: process.platform, library: VERSION },
      parameters: args.parameters ?? checkpoint?.parameters ?? {}, checkpoint, account: args.account ?? null, rows: fixed.rows,
      program: { ...program.record, ...program.receipt, primary: program.primary, primaryRef: data, primaryCoverage: fixed.coverage, primaryTimeframe: fixed.timeframe,
        side: program.side, workdir: directory } };
    if (resident) {
      const result=await residentStep(host,env.python,request,signal,args.timeout ?? 30);
      return completed(result, program.receipt);
    }
    const inputFile=join(directory,'request.json'),resultFile=join(directory,'result.json');
    await writeFile(inputFile,JSON.stringify(request),{mode:0o600});
    const run = await runProcess(host, [env.python, '-I', '-B', fileURLToPath(new URL('./runner.py', import.meta.url)), inputFile, resultFile],
      { cwd: directory, timeout: args.timeout ?? 30, signal });
    signal?.throwIfAborted();
    check(run.exitCode === 0 && (await stat(resultFile)).size <= 16 * 1024 * 1024,
      'Strategy process did not return a bounded step receipt', 'PROCESS_EXIT');
    const result = JSON.parse(await readFile(resultFile, 'utf8'));
    return completed(result, program.receipt);
  } catch (error) {
    preserve = error.code === 'runtime_cleanup_failed';
    throw error;
  } finally {
    if (directory && !preserve) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

