import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';
import type { UsedSettings } from '../shared/models.js';

export function directoryChoice(
  path: string | undefined,
  threadId: string,
): { cwd: string; at: number } | null {
  if (!path) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    const row = db.prepare('SELECT cwd,at FROM thread_directories WHERE thread=?').get(threadId);
    return row && typeof row.cwd === 'string' ? { cwd: row.cwd, at: Number(row.at) } : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function resumeDirectory(
  initial: string,
  observed: UsedSettings | null,
  choice: { cwd: string; at: number } | null,
) {
  const recorded = observed?.workingDirectory;
  if (
    recorded &&
    isAbsolute(recorded) &&
    (!choice || (observed?.at && Date.parse(observed.at) >= choice.at))
  )
    return recorded;
  return choice?.cwd ?? (recorded && isAbsolute(recorded) ? recorded : initial);
}
