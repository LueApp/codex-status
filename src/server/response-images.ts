import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { Store } from './store.js';
import type { TaskEvent } from '../shared/events.js';
import type { HistoryPage, SavedSession } from '../shared/sessions.js';
import { sessionIdSchema } from '../shared/sessions.js';

export const responseImageRequest = z.object({
  source: z.string().min(1).max(4000),
  scope: z.union([
    z.object({ taskId: z.string().uuid() }),
    z.object({ collectorId: z.string().min(1).max(200), sessionId: sessionIdSchema }),
  ]),
});
type ImageRequest = z.infer<typeof responseImageRequest>;
const maxImageBytes = 4 * 1024 * 1024;

function decoded(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

// Only load sources actually present in a collected response, not arbitrary paths.
function references(text: string, source: string) {
  const matches = text.matchAll(/!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g);
  return Array.from(matches).some((match) => decoded(match[1] ?? match[2]) === decoded(source));
}

function mediaType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export async function readResponseImage(store: Store, collector: string, input: ImageRequest) {
  const source = decoded(input.source);
  if (
    !source ||
    /[\0\r\n\\]/.test(source) ||
    /^[a-z][a-z0-9+.-]*:/i.test(source) ||
    source.startsWith('//')
  )
    return null;
  let cwd: string | null | undefined;
  let found = false;
  if ('taskId' in input.scope) {
    const task = store.task(input.scope.taskId);
    if (!task || task.collectorId !== collector || task.demo) return null;
    cwd = task.workingDirectory;
    const rows = store.db
      .prepare('SELECT json FROM visible_events WHERE task=? AND json IS NOT NULL')
      .all(task.id) as { json: string }[];
    found = rows.some(({ json }) => {
      const event = JSON.parse(json) as TaskEvent;
      return (
        ['progress', 'input', 'report'].includes(event.data.kind) &&
        'text' in event.data &&
        references(event.data.text, input.source)
      );
    });
  } else {
    if (input.scope.collectorId !== collector) return null;
    const row = store.db
      .prepare('SELECT json FROM sessions WHERE collector=? AND id=?')
      .get(collector, input.scope.sessionId);
    if (!row) return null;
    cwd = (JSON.parse(row.json as string) as SavedSession).cwd;
    const pages = store.db
      .prepare(
        'SELECT result FROM history_jobs WHERE collector=? AND session=? AND result IS NOT NULL AND created>?',
      )
      .all(collector, input.scope.sessionId, Date.now() - 10 * 60000) as { result: string }[];
    found = pages.some(({ result }) =>
      (JSON.parse(result) as HistoryPage).entries.some(
        (entry) => entry.kind === 'assistant' && references(entry.text, input.source),
      ),
    );
  }
  if (!found || !cwd || !isAbsolute(cwd)) return null;
  let file;
  try {
    const root = await realpath(cwd);
    const path = resolve(root, source);
    const within = (candidate: string) => {
      const rel = relative(root, candidate);
      return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    if (!within(path)) return null;
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    // Check the opened descriptor, not just the path, to reject symlink escapes.
    if (!within(await realpath(`/proc/self/fd/${file.fd}`))) return null;
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxImageBytes) return null;
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return null;
    const type = mediaType(bytes);
    return type ? { type, data: bytes.toString('base64') } : null;
  } catch {
    return null;
  } finally {
    await file?.close();
  }
}
