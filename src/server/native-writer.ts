import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const writerWait =
  'Waiting for the other Codex writer to release this session. Close the session in Desktop or the CLI. Queued work will resume automatically.';

// Linux Codex holds a flock on a per-thread file. An empty file left on disk
// is not evidence of a live owner. Never acquire, remove or break its lock.
export function nativeWriterBusy(thread: string) {
  if (process.platform !== 'linux' || !z.uuid().safeParse(thread).success) return false;
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  try {
    const file = statSync(join(home, 'thread-writer-locks', thread + '.lock'), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!file?.isFile()) return false;
    // Linux dev_t stores the low 8 bits of minor and low 12 bits of major together.
    const major = ((file.dev >> 8n) & 0xfffn) | ((file.dev >> 32n) & 0xfffff000n);
    const minor = (file.dev & 0xffn) | ((file.dev >> 12n) & 0xffffff00n);
    for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
      const m = /^\d+:\s+FLOCK\s+\S+\s+WRITE\s+-?\d+\s+([a-f\d]+):([a-f\d]+):(\d+)\s/i.exec(line);
      if (
        m &&
        m[3] === String(file.ino) &&
        BigInt('0x' + m[1]) === major &&
        BigInt('0x' + m[2]) === minor
      )
        return true;
    }
  } catch {
    // The native writer check during resume remains authoritative.
  }
  return false;
}

export function waitingRoles(db: DatabaseSync, group: string) {
  const rows = db
    .prepare(
      `SELECT DISTINCT p.role FROM coord_messages m JOIN coord_members p
    ON p.gid=m.gid AND p.thread=m.recipient WHERE m.gid=? AND m.state='queued' AND m.detail=? AND p.hash IS NOT NULL ORDER BY p.role`,
    )
    .all(group, writerWait);
  return rows.length ? rows.map((r) => String(r.role)) : undefined;
}
