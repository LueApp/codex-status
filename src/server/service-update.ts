import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { AccountMachineIdentity } from '../shared/remote.js';
import { newerVersion, type ServiceUpdateReceipt } from '../shared/service-version.js';
import { RemoteError } from './remote.js';

const run = promisify(execFile);
const job = fileURLToPath(new URL('service-update-job.js', import.meta.url));

export interface ServiceUpdater {
  status(identity: AccountMachineIdentity): ServiceUpdateReceipt | null;
  start(identity: AccountMachineIdentity, version: string): Promise<ServiceUpdateReceipt>;
}

export function writeReceipt(path: string, update: ServiceUpdateReceipt) {
  const temp = path + '.' + process.pid;
  writeFileSync(temp, JSON.stringify({ ...update, at: Date.now() }), { mode: 0o600 });
  renameSync(temp, path);
}

export function installedServiceUpdater(): ServiceUpdater | undefined {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (
    process.platform !== 'linux' ||
    !runtime ||
    !process.env.INVOCATION_ID ||
    job !== join(homedir(), '.local/lib/codex-status/dist/server/service-update-job.js') ||
    !existsSync(job) ||
    !existsSync('/usr/bin/systemd-run')
  )
    return;
  const installed = (createRequire(import.meta.url)('../../package.json') as { version: string })
    .version;
  const receiptPath = (id: string) => join(runtime, 'codex-status-updates', id + '.json');
  const status = ({ id }: AccountMachineIdentity): ServiceUpdateReceipt | null => {
    const path = receiptPath(id);
    if (!existsSync(path)) return null;
    const { state, version, at, message } = JSON.parse(readFileSync(path, 'utf8'));
    if (state === 'installing' && Date.now() - at > 15 * 60_000)
      return {
        version,
        state: 'failed',
        message: 'The installer stopped reporting progress. Check the installed version and retry.',
      };
    return { version, state, message };
  };
  return {
    status,
    async start(identity, version) {
      const existing = status(identity);
      if (existing?.state === 'installing') {
        if (existing.version === version) return existing;
        throw new RemoteError('An update is already running on this PC.');
      }
      if (!newerVersion(version, installed))
        throw new RemoteError('Select a newer published service version.');
      const path = receiptPath(identity.id);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const update = { version, state: 'installing' } as const;
      writeReceipt(path, update);
      try {
        // A separate user unit survives the restart of both machine services.
        await run(
          '/usr/bin/systemd-run',
          [
            '--user',
            '--collect',
            '--unit=codex-status-remote-update',
            '--property=Type=exec',
            '--setenv=PATH',
            '--property=EnvironmentFile=-' + join(homedir(), '.config/codex-status/network.env'),
            '--',
            process.execPath,
            job,
            version,
            identity.id,
            identity.relayUrl,
            path,
          ],
          { timeout: 8000 },
        );
      } catch {
        const failed = {
          version,
          state: 'failed',
          message: 'Could not start the update. Check the systemd user session on this PC.',
        } as const;
        writeReceipt(path, failed);
        return failed;
      }
      return update;
    },
  };
}
