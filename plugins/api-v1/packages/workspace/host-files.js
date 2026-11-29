import { basename } from 'node:path';
import { FileAccess, digest, requireValue } from './file-access.js';
import { executeProcess, readLocation } from './tools.js';

export function createCapabilities(host) {
  const files = new FileAccess(host.context);
  return [
    { name: 'host_files_browse', execute: async (input, signal) => {
      const { files: source, path } = readLocation(host, input.path);
      if (input.action === 'list' || input.action === 'search') return source[input.action]({ ...input, path }, signal);
      requireValue(input.action === 'import', 'Unknown host_files_browse action');
      const original = await source.bytes(path, { whole: true, signal });
      const ref = await host.resources.create({
        kind: 'file', name: basename(original.path), lifetime: 'durable',
        source: { content: original.bytes.toString('base64'), encoding: 'base64' },
      }, { signal });
      signal?.throwIfAborted();
      const metadata = await host.resources.read(ref, { part: 'metadata' });
      return { ref, path: metadata.path, provenance: { sourcePath: original.path, modifiedAt: original.modified_at, sha256: digest(original.bytes), bytes: original.size } };
    } },
    { name: 'host_files_manage', execute: async ({ action, ...input }, signal) => {
      requireValue(host.context.kind !== 'subagent', 'Host file management is reserved for the main Agent', 403, 'CAPABILITY_FORBIDDEN');
      if (action === 'run') {
        const { argv, cwd, env, timeout = 60 } = input;
        return executeProcess(host, files, { argv, cwd, timeoutMs: timeout * 1000, ...(env === undefined ? {} : { env }) }, signal);
      }
      requireValue(['write', 'mkdir', 'move', 'remove'].includes(action), 'Unknown host_files_manage action');
      return files[action](input, signal);
    } },
  ];
}
