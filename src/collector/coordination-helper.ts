import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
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
