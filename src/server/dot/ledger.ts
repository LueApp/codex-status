import { messageField } from '../coordination-payload.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Grant } from './binding.js';

export type Commitment = {
  seq: number;
  key: string;
  status: string;
  parent?: string;
  brief: string;
  decision?: string;
  checkpoint?: string;
};
// The durable inbox is the source of truth. A turn ending, or an answer asking for
// information, does not settle the user's request. Never export private briefs to MCP.
export function commitments(
  db: DatabaseSync,
  b: Grant,
  before = Number.MAX_SAFE_INTEGER,
  key?: string,
) {
  const rows = db
    .prepare(
      `
    SELECT d.seq,d.task AS key, ${messageField('d', 'brief')} brief,
      ${messageField('d', 'followUpTo')} parent,
      coalesce(${messageField('r', 'status')},d.state) status,
      ${messageField('r', 'text')} decision, n.note checkpoint
    FROM coord_messages d
    LEFT JOIN coord_messages r ON r.seq=(SELECT max(rr.seq) FROM coord_messages rr
      WHERE rr.gid=d.gid AND rr.kind='dot-result' AND rr.task=d.task)
    LEFT JOIN coord_dot_notes n ON n.request=d.seq
    WHERE d.gid=? AND d.kind='dot' AND ${messageField('d', 'grant')}=? AND d.seq<?
    AND ((? IS NULL AND coalesce(${messageField('r', 'status')},d.state) NOT IN ('completed','rejected','cancelled'))
      OR d.task=?)
    ORDER BY d.seq DESC LIMIT 11`,
    )
    .all(b.group, b.id, before, key ?? null, key ?? null) as Commitment[];
  return { items: rows.slice(0, 10), nextBefore: rows.length > 10 ? rows[9].seq : null };
}

export function linkedTasks(db: DatabaseSync, b: Grant, key: string) {
  return db
    .prepare(
      `SELECT DISTINCT a.task,a.revision,a.state,a.accepted FROM coord_messages a
    JOIN coord_messages r ON r.gid=a.gid AND r.kind='dot-result' AND r.task=?
    AND a.task=${messageField('r', 'task')} AND a.revision=${messageField('r', 'revision')}
    JOIN coord_messages d ON d.gid=r.gid AND d.kind='dot' AND d.key='dot:'||r.task AND ${messageField('d', 'grant')}=?
    WHERE a.gid=? AND a.kind='assignment' ORDER BY a.seq DESC LIMIT 32`,
    )
    .all(key, b.id, b.group);
}
