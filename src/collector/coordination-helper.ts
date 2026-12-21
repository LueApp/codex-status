import { fileURLToPath } from 'node:url';

import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, basename, dirname } from 'node:path';
import { z } from 'zod';
import { shellWord } from '../shared/coordination.js';
import type { ActiveSessionRpc } from './app-server.js';

export function memberDirectory(spoolPath: string, thread: string) {
  return resolve(spoolPath + '.coordination', z.uuid().parse(thread));
}
export function enrolledHelper(spoolPath: string, thread: string) {
  const dir = memberDirectory(spoolPath, thread),
    current = join(dir, 'current');
  if (!existsSync(current)) return null;
  return join(dir, z.uuid().parse(readFileSync(current, 'utf8').trim()), 'coordinate');
}
export async function checkHelper(
  rpc: ActiveSessionRpc,
  helper: string,
  cwd: string,
  thread: { activePermissionProfile?: { id?: string } | null; sandbox?: object | null },
) {
  // Use the effective policy returned by this exact resume. shellCommand runs unsandboxed.
  const policy = thread.activePermissionProfile?.id
    ? { permissionProfile: thread.activePermissionProfile.id }
    : thread.sandbox && typeof thread.sandbox === 'object'
      ? { sandboxPolicy: thread.sandbox }
      : null;
  if (!policy)
    return 'Coordination needs setup. This Codex App Server must expose the resumed thread’s effective permissions for the helper check.';
  try {
    const result = await rpc.request('command/exec', {
      command: [helper, 'probe'],
      cwd,
      ...policy,
      timeoutMs: 6000,
      outputBytesCap: 512,
    });
    if (result.exitCode === 0 && result.stdout.trim() === 'Coordination access verified.')
      return null;
  } catch {
    return (
      'Coordination needs setup. Codex App Server must support command/exec with the selected permissions. Run the read-only diagnostic ' +
      shellWord(helper) +
      ' inspect inside an ordinary resume.'
    );
  }
  return (
    'Coordination needs setup. The selected Codex permissions must allow executing ' +
    shellWord(helper) +
    ', reading its private configuration and reaching the service on loopback. Check ' +
    shellWord(helper) +
    ' inspect under these permissions.'
  );
}

// For operator-selected network-isolated participants only. Do not fall back to
// another transport or change sandbox policy when the selected one fails.
export function reportTool(spool: string, target: string) {
  const details = z
    .union([
      z.strictObject({ role: z.literal('coordinator') }),
      z.strictObject({
        task: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/),
        revision: z.int().positive(),
      }),
    ])
    .parse(JSON.parse(target));
  const lead = 'role' in details;
  const server = lead ? 'codex_status_lead' : 'codex_status_worker';
  const script = fileURLToPath(new URL('../../scripts/codex-status-report.mjs', import.meta.url));
  const dir = mkdtempSync(join(dirname(spool), 'coord-report-')),
    binding = join(dir, 'target.json');
  return {
    lead,
    config:
      'mcp_servers.' +
      server +
      '={command=' +
      JSON.stringify(process.execPath) +
      ',args=' +
      JSON.stringify([script, binding, lead ? 'coordinator' : 'worker']) +
      ',required=true}',
    async bind(rpc: ActiveSessionRpc, helper: string) {
      writeFileSync(
        binding,
        JSON.stringify({ config: join(dirname(helper), 'access.json'), ...details }),
        { mode: 0o600, flag: 'wx' },
      );
      const result = await rpc
        .request('mcpServer/tool/call', {
          threadId: z.uuid().parse(basename(dirname(dirname(helper)))),
          server,
          tool: 'probe',
          arguments: {},
        })
        .catch(() => null);
      if (
        !result ||
        result.isError ||
        result.content?.[0]?.text !== 'Coordination access verified.'
      )
        throw Error(
          'Coordination needs setup. Codex could not verify the scoped reporting tool. Check the App Server and enrollment before repair.',
        );
    },
    close() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
