import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { creationProfile, profileRef, type Profile } from '../shared/coordination.js';
import { DirectoryError } from '../collector/working-directory.js';

const grants = z.record(z.uuid(), z.record(profileRef, creationProfile));
export function approvedProfiles(spool: string, group: string) {
  const path = spool + '.creation-profiles.json';
  if (!existsSync(path)) return {};
  try {
    return grants.parse(JSON.parse(readFileSync(path, 'utf8')))[group] ?? {};
  } catch {
    throw new DirectoryError('Check the operator creation profiles file and its schema.');
  }
}

export function containsDirectory(root: string, child: string) {
  const path = relative(root, child);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

export function physicalDirectory(path: string) {
  if (!isAbsolute(path)) throw new DirectoryError('A prepared absolute directory is required.');
  try {
    const physical = realpathSync(path);
    if (statSync(physical).isDirectory()) return physical;
  } catch {
    /* Use the same actionable diagnostic for inaccessible paths. */
  }
  throw new DirectoryError('The prepared directory is unavailable.');
}

export function writerRoot(
  profile: Pick<Profile, 'cwd' | 'bypass' | 'sandbox'>,
  requireGit = false,
) {
  if (profile.sandbox === 'read-only' && !profile.bypass) return null;
  const cwd = physicalDirectory(profile.cwd);
  try {
    const root = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
    }).replace(/\n$/, '');
    return physicalDirectory(root);
  } catch {
    if (requireGit)
      throw new DirectoryError('A writable creation requires a prepared Git worktree.');
    return cwd;
  }
}
