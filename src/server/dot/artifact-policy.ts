import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { digest, matchesTarget, privatePath, type Grant } from './binding.js';

export const artifactFile = (spool: string) => join(spool + '.dot', 'artifacts');
const policy = z.strictObject({ scope: z.string().regex(/^[a-f0-9]{64}$/), activation: z.uuid() });

// Only the local CLI writes this setting. The grant ID alone does not bind the
// original service or the credential rotation. Never store those fields here.
function artifactScope(db: DatabaseSync, b: Grant) {
  const group = db
    .prepare(
      `SELECT machine,collector,service FROM coord_groups
    WHERE id=? AND coordinator=? AND active=1`,
    )
    .get(b.group, b.coordinator);
  if (!group || b.mode !== 'review' || !matchesTarget(db, b))
    throw Error('Check the active reviewed project.');
  return digest(JSON.stringify([b, group]));
}

export function artifactActivation(db: DatabaseSync, spool: string, b: Grant) {
  try {
    const file = artifactFile(spool);
    privatePath(spool + '.dot', true);
    privatePath(file);
    const saved = policy.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (saved.scope === artifactScope(db, b)) return saved.activation;
  } catch {
    // Missing, unreadable, malformed and stale settings all mean disabled.
  }
}

export function enableArtifacts(db: DatabaseSync, spool: string, b: Grant) {
  return JSON.stringify({
    scope: artifactScope(db, b),
    activation: artifactActivation(db, spool, b) ?? randomUUID(),
  });
}
