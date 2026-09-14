import { execFileSync } from 'node:child_process';
import { readFileSync, accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

// The shell and installed service can resolve entirely different Codex builds.
// Opt in to the running service environment without printing its credentials.
export function smokeEnvironment() {
  if (!process.argv.includes('--service-env')) return { env: { ...process.env }, source: 'shell' };
  const pid = execFileSync(
    'systemctl',
    ['--user', 'show', 'codex-status.service', '--property=MainPID', '--value'],
    { encoding: 'utf8' },
  ).trim();
  if (!/^\d+$/.test(pid) || pid === '0')
    throw new Error('Start the local codex-status service before using --service-env');
  const env: NodeJS.ProcessEnv = {};
  for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
    const separator = entry.indexOf('=');
    if (separator > 0) env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  // Application credentials are replaced by the isolated smoke backend's keys.
  for (const key of Object.keys(env))
    if (/^(COLLECTOR_|CF_|DASHBOARD_|VIEWER_|SESSION_SECRET|SPOOL_PATH|DB_PATH|PAIRING_)/.test(key))
      delete env[key];
  return { env, source: 'running-service' };
}
export function smokeRuntime(env: NodeJS.ProcessEnv, source: string) {
  const binary = (env.PATH ?? '')
    .split(delimiter)
    .map((path) => join(path, 'codex'))
    .find((path) => {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (!binary) throw new Error('Codex is missing from the selected smoke environment');
  return {
    binary,
    source,
    version: execFileSync(binary, ['--version'], { env, encoding: 'utf8', timeout: 5000 }).trim(),
  };
}
