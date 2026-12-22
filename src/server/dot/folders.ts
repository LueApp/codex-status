import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { listDirectories } from '../../collector/working-directory.js';
import { containsDirectory, physicalDirectory } from '../coordination-workspace.js';
import { policyScope } from './assignments.js';
import { DotError, privatePath, type Grant } from './binding.js';

export const folderFile = (spool: string) => join(spool + '.dot', 'folders.json');
const policy = z.strictObject({
  scope: z.string(),
  generation: z.uuid(),
  cwd: z.string().min(1).max(4000),
  identity: z.string(),
  maximum: z.enum(['read-only', 'workspace-write']),
  excluded: z.array(z.string()),
});
type Policy = z.infer<typeof policy>;

export function identity(cwd: string) {
  const { dev, ino } = statSync(cwd, { bigint: true });
  return dev + ':' + ino;
}

export function prepareFolders(b: Grant, cwd: string, maximum: string) {
  if (
    b.mode !== 'review' ||
    physicalDirectory(cwd) !== cwd ||
    cwd === '/' ||
    containsDirectory(b.cwd, cwd)
  )
    throw new DotError(
      'Select a physical browsing root outside the coordinator checkout on a reviewed connection.',
    );
  if (maximum === 'full-access') throw new DotError('Full access requires a named checkout.');
  return policy.parse({
    scope: policyScope(b),
    generation: randomUUID(),
    cwd,
    maximum,
    identity: identity(cwd),
    excluded: [],
  });
}

export function storedFolders(spool: string) {
  const path = folderFile(spool);
  privatePath(spool + '.dot', true);
  privatePath(path);
  return policy.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function folderPolicy(spool: string, b: Grant) {
  if (b.mode !== 'review') return;
  try {
    const p = storedFolders(spool);
    if (
      p.scope === policyScope(b) &&
      p.cwd !== '/' &&
      physicalDirectory(p.cwd) === p.cwd &&
      identity(p.cwd) === p.identity
    )
      return p;
  } catch {
    // No usable local policy. Explicitly registered targets remain independent.
  }
}

const visible = (s: string) =>
  !!s && !s.startsWith('.') && !/[\\\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/u.test(s);
const unavailable = () =>
  new DotError('Folder unavailable. Browse from the root with list_session_folders.', 403);

// Resolve only visible physical descendants. Do not follow an alias even if
// it currently happens to point back inside the browsing root.
export function selectFolder(p: Policy, b: Grant, path: string) {
  if (path === '~' || path.startsWith('~/')) path = homedir() + path.slice(1);
  if (path.split('/').includes('..')) throw unavailable();
  if (isAbsolute(path)) {
    if (!containsDirectory(p.cwd, path)) throw unavailable();
    path = relative(p.cwd, path) || '.';
  }
  if (path !== '.' && !path.split('/').every(visible)) throw unavailable();
  const cwd = join(p.cwd, path);
  if (
    cwd.length > 4000 ||
    containsDirectory(b.cwd, cwd) ||
    p.excluded.some((x) => containsDirectory(x, cwd))
  )
    throw unavailable();
  try {
    if (physicalDirectory(cwd) !== cwd) throw unavailable();
    const id = identity(cwd);
    // No server-side reservation on read. Bind the selection to this grant,
    // policy generation, relative path and physical directory across restarts.
    const tag = createHmac('sha256', b.tokenHash)
      .update(JSON.stringify([p.generation, path, id]))
      .digest('hex')
      .slice(0, 32);
    return { name: '@' + tag + '/' + path, cwd, identity: id, scope: p.scope, maximum: p.maximum };
  } catch {
    throw unavailable();
  }
}

export async function browseFolders(spool: string, authorize: () => Grant, path = '.', offset = 0) {
  const grant = authorize();
  const p = folderPolicy(spool, grant);
  if (!p) throw new DotError('Folder browsing is disabled or the local root is unavailable.', 403);
  const selected = selectFolder(p, grant, path);
  let listing;
  try {
    listing = await listDirectories(selected.cwd, {
      include: visible,
      physicalOnly: true,
      limit: 1000,
    });
  } catch {
    throw unavailable();
  }
  const current = authorize(),
    latest = folderPolicy(spool, current);
  if (
    !latest ||
    listing.path !== selected.cwd ||
    selectFolder(latest, current, path).name !== selected.name
  )
    throw unavailable();
  const here = relative(p.cwd, selected.cwd) || '.';
  const names = listing.folders
    .filter((f) => f.path !== current.cwd && !latest.excluded.includes(f.path))
    .map((f) => f.name);
  return {
    path: here,
    parent: here === '.' ? null : dirname(here),
    folders: names.slice(offset, offset + 50),
    nextOffset: names.length > offset + 50 ? offset + 50 : undefined,
    truncated: listing.truncated,
    selected,
    current,
  };
}
