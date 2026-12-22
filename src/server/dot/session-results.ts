import type { DatabaseSync } from 'node:sqlite';
import { CatalogRpc } from '../../collector/app-server.js';
import { cleanReply, isFinalReply } from '../../collector/dot-reply.js';
import { configuredRedactor } from '../../collector/redact.js';
import type { ExecutionRecord } from '../../shared/execution.js';
import { DotError } from './binding.js';

const pageSize = 8000;
export function replyPage(
  reply: { text: string; truncated: boolean },
  cwd: string,
  offset: number,
) {
  const text = configuredRedactor()(reply.text).replaceAll(cwd, '[workspace]');
  // Offsets refer to the redacted string. Leave both halves of a character
  // together so pages are independently valid JSON and safe to concatenate.
  const splitsPair = (i: number) =>
    i > 0 &&
    i < text.length &&
    text.charCodeAt(i - 1) >= 0xd800 &&
    text.charCodeAt(i - 1) <= 0xdbff &&
    text.charCodeAt(i) >= 0xdc00 &&
    text.charCodeAt(i) <= 0xdfff;
  if (offset && (offset >= text.length || splitsPair(offset)))
    throw new DotError('Invalid result offset. Use result.nextOffset from the previous page.', 400);
  let end = Math.min(text.length, offset + pageSize);
  if (splitsPair(end)) end--;
  return {
    text: text.slice(offset, end),
    offset,
    truncated: end < text.length || reply.truncated,
    nextOffset: end < text.length ? end : undefined,
    incomplete: reply.truncated || undefined,
  };
}

// 0.44.0 saved only the prefix. A dashboard task may contain many resumes.
// Identify the native turn within this execution's window and require its
// redacted final answer to match the entire stored prefix. Never fall back
// to the latest message, a different turn, or a new inference.
export async function recoverLegacyReply(
  db: DatabaseSync,
  record: ExecutionRecord,
  prefix: string,
) {
  if (!record.taskId || !record.sessionId || prefix.length !== pageSize) return;
  const rows = db
    .prepare(
      `
    SELECT json_extract(json,'$.data.turnId') AS turnId FROM events
    WHERE task=? AND json_extract(json,'$.data.kind')='started'
      AND json_extract(json,'$.at')>=?
      AND json_extract(json,'$.at')<coalesce((
        SELECT min(json_extract(json,'$.createdAt')) FROM executions
        WHERE json_extract(json,'$.taskId')=? AND json_extract(json,'$.createdAt')>?
      ),'9999')
    LIMIT 2`,
    )
    .all(record.taskId, record.createdAt, record.taskId, record.createdAt);
  if (rows.length !== 1 || typeof rows[0].turnId !== 'string') return;
  const rpc = new CatalogRpc();
  try {
    await rpc.connect();
    const { thread } = await rpc.request('thread/read', {
      threadId: record.sessionId,
      includeTurns: true,
    });
    if (thread?.id !== record.sessionId || thread.cwd !== record.cwd) return;
    const turns = thread.turns.filter((t: any) => t.id === rows[0].turnId);
    if (turns.length !== 1 || turns[0].status !== 'completed') return;
    const item = turns[0].items.findLast(isFinalReply);
    if (!item) return;
    const text = cleanReply(item.text, configuredRedactor());
    if (text.length > prefix.length && text.startsWith(prefix)) return text;
  } catch {
    // Missing, pruned or unavailable native history leaves a labelled prefix.
  } finally {
    rpc.close();
  }
}
