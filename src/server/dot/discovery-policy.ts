import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, privatePath } from './binding.js';
import type { SessionBinding } from './session-turns.js';

// Separate from execution permissions. The folder handle includes the browsing
// generation. A different grant, named target or replacement directory must opt in again.
export const descriptionFile = (spool: string, cwd: string) =>
  join(spool + '.dot', 'descriptions-' + digest(cwd));
export const descriptionScope = (target: SessionBinding & { cwd: string }) =>
  digest(JSON.stringify([target.scope, target.name, target.identity, target.cwd]));

export function sharesDescriptions(spool: string, target: SessionBinding & { cwd: string }) {
  try {
    const file = descriptionFile(spool, target.cwd);
    privatePath(spool + '.dot', true);
    privatePath(file);
    return readFileSync(file, 'utf8') === descriptionScope(target);
  } catch {
    return false;
  }
}
