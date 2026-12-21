import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { digest, privatePath, type Grant } from './binding.js';
import { sessionList } from './permissions.js';

// A local opt-in follows one connection, never a project name across re-enrollment.
export const policyFile = (spool: string) => join(spool + '.dot', 'assignments');
export const policyScope = (b: Grant) =>
  digest(JSON.stringify([b.id, b.group, b.project, b.coordinator, b.profileHash, b.cwd]));

export function eligibleForAutomatic(db: DatabaseSync, b: Grant) {
  if (b.mode !== 'review' || !b.stdio) return false;
  const sessions = sessionList(db, b);
  return (
    sessions.some((s) => s.role === 'coordinator' && s.permission === 'workspace-write') &&
    sessions.every((s) => !s.pending && ['read-only', 'workspace-write'].includes(s.permission))
  );
}

export function assignmentPolicy(db: DatabaseSync, spool: string, b: Grant) {
  if (b.mode === 'direct') return 'direct';
  try {
    privatePath(spool + '.dot', true);
    const path = policyFile(spool);
    privatePath(path);
    if (readFileSync(path, 'utf8') !== policyScope(b)) return 'review';
  } catch {
    return 'review';
  }
  return eligibleForAutomatic(db, b) ? 'automatic' : 'review';
}
