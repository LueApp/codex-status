import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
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

// Called only for an explicit @new request with an operator-pinned commit.
// Never trust a model-supplied source repo, relative destination or Git ref.
export function isolatedCheckout(
  repo: string,
  root: string,
  base: string,
  name: string,
  prepare: boolean,
) {
  if (
    physicalDirectory(root) !== root ||
    physicalDirectory(repo) !== repo ||
    !/^[a-f0-9]{32}$/.test(name) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
  )
    throw new DirectoryError('The approved worktree settings changed.');
  const cwd = join(root, 'codex-' + name);
  const branch = 'codex-status/' + name;
  const git = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'submodule.recurse=false',
        ...args,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 15000,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
        },
      },
    ).trimEnd();
  try {
    if (
      git(repo, 'rev-parse', '--show-toplevel') !== repo ||
      git(repo, 'cat-file', '-t', base) !== 'commit'
    )
      throw Error();
    if (prepare) {
      // Atomic reservation. Never reuse a previous directory, even if it looks empty.
      mkdirSync(cwd, { mode: 0o700 });
      git(repo, 'worktree', 'add', '--no-track', '-b', branch, cwd, base);
    }
    if (
      physicalDirectory(cwd) !== cwd ||
      git(cwd, 'rev-parse', '--show-toplevel') !== cwd ||
      git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
        git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir') ||
      git(cwd, 'rev-parse', 'HEAD') !== base ||
      git(cwd, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + branch ||
      git(cwd, 'status', '--porcelain', '--untracked-files=all') !== ''
    )
      throw Error();
    return cwd;
  } catch {
    throw new DirectoryError(
      'Isolated worktree unavailable or changed. Check the approved base and destination. Existing files were preserved.',
    );
  }
}
