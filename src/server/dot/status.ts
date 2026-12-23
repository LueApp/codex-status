import { messageField } from '../coordination-payload.js';
import { waitingRoles } from '../native-writer.js';
import { commitments } from './ledger.js';
import { requestUsage, usageNote } from './usage.js';
import { sessionList } from './permissions.js';
import { sessionTargets } from './sessions.js';
import { turnRef } from './session-turns.js';
import { assignmentPolicy, policyScope } from './assignments.js';
import { matchesTarget, type Grant } from './binding.js';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const referencePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
export const reference = z.string().regex(referencePattern);
const current = `
  FROM coord_groups g JOIN coord_messages a ON a.gid=g.id AND a.kind='assignment'
  LEFT JOIN coord_messages r ON r.seq=(
    SELECT max(m.seq) FROM coord_messages m
    WHERE m.gid=a.gid AND m.task=a.task AND m.revision=a.revision AND m.kind='report'
      AND m.sender=a.recipient AND m.recipient=g.coordinator)
  WHERE g.id=? AND g.active=1 AND a.sender=g.coordinator
    AND NOT EXISTS (SELECT 1 FROM coord_messages n WHERE n.gid=a.gid AND n.task=a.task
      AND n.kind='assignment' AND n.revision>a.revision)`;
const fields = `a.task,a.revision,a.state,a.accepted,
  ${messageField('r', 'status')} AS report`;
const rowSchema = z.object({
  task: reference,
  revision: z.int().positive(),
  state: z.string().regex(/^[a-z-]{1,32}$/),
  accepted: z.union([z.literal(0), z.literal(1)]).transform(Boolean),
  report: z.enum(['blocked', 'question', 'ready', 'result']).nullable(),
});
const pageSize = 10;

// Never construct Store or Coordination on the dashboard file. Both have startup writes.
export class StatusSource {
  private readonly db: DatabaseSync;
  constructor(
    path: string,
    private readonly group: string,
    readonly project: string,
    private readonly binding?: Grant,
    private readonly spool?: string,
  ) {
    reference.parse(project);
    this.db = new DatabaseSync(path, { readOnly: true, timeout: 1500 });
    this.db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  }
  close() {
    this.db.close();
  }

  position() {
    if (
      this.binding &&
      (this.binding.group !== this.group ||
        this.binding.project !== this.project ||
        !matchesTarget(this.db, this.binding))
    )
      return;
    const group = this.db
      .prepare(
        `SELECT paused,
      coalesce((SELECT max(seq) FROM coord_messages WHERE gid=g.id),0) AS last
      FROM coord_groups g WHERE id=? AND active=1`,
      )
      .get(this.group);
    return group && { paused: !!group.paused, last: Number(group.last) };
  }

  // Standalone notices have a separate cursor and do not depend on the
  // assignment queue. No path, task key or response text enters a webhook.
  sessionPosition() {
    if (!this.canRequestPermissions || !this.position()) return;
    const row = this.db.prepare('SELECT max(seq) AS last FROM dot_session_events').get();
    return { paused: false, last: Number(row?.last ?? 0) };
  }

  nextSession(after: number, last: number) {
    if (!this.binding || !this.spool || !this.canRequestPermissions) return;
    const rows = this.db
      .prepare(
        `SELECT e.seq,e.at,e.kind,e.execution,t.target,t.identity
      FROM dot_session_events e JOIN dot_session_turns t ON t.execution=e.execution
      JOIN executions x ON x.id=e.execution
      WHERE e.seq>? AND e.seq<=? AND t.scope=?
        AND (e.kind='finished' OR (
          json_extract(x.json,'$.status')='running'
          AND NOT coalesce(json_extract(x.json,'$.completionObserved'),0)
          AND NOT coalesce(json_extract(x.json,'$.stopRequested'),0)
          AND json_extract(x.json,'$.unconfirmedQuestions')>0
        )) ORDER BY e.seq`,
      )
      .iterate(after, last, policyScope(this.binding));
    for (const row of rows) {
      const target = sessionTargets(this.spool, this.binding, String(row.target))[0];
      if (!target || target.identity !== row.identity) continue;
      return {
        seq: Number(row.seq),
        timestamp: String(row.at),
        data: {
          project: this.project,
          turn: turnRef(String(row.execution)),
          status: String(row.kind),
        },
      };
    }
  }

  get canRequestPermissions() {
    return this.binding?.mode === 'review';
  }

  status(
    task?: string,
    offset = 0,
    includeSessions = false,
    afterResult?: number,
    beforeRequest?: number,
  ) {
    this.db.exec('BEGIN');
    try {
      const group = this.position();
      if (!group) return;
      const rows = this.db
        .prepare(
          `SELECT ${fields} ${current}
        AND (? IS NULL OR a.task=?) ORDER BY a.seq DESC LIMIT ? OFFSET ?`,
        )
        .all(this.group, task ?? null, task ?? null, pageSize + 1, offset);
      const pending =
        this.binding && !task && !offset
          ? commitments(this.db, this.binding, beforeRequest)
          : undefined;
      const results = [];
      // A checkpoint beyond the restored log would hide every new result
      // until the old sequence was reached. Require explicit scoped replay.
      const cursorReset = afterResult !== undefined && afterResult > group.last;
      let resultCursor = cursorReset ? 0 : (afterResult ?? group.last);
      if (this.binding && afterResult !== undefined && !cursorReset) {
        while (results.length < 10) {
          const r = this.nextResult(resultCursor, group.last);
          if (!r) break;
          results.push({ seq: r.seq, ...r.data });
          resultCursor = r.seq;
        }
      }
      return {
        project: this.project,
        ...(this.binding
          ? {
              resultCursor,
              ...(cursorReset ? { cursorReset: true } : {}),
              liveQuestionKeys:
                !group.paused && !task && !offset && this.canRequestPermissions
                  ? this.liveRequests(this.binding)
                  : undefined,
              waitingForWriter: waitingRoles(this.db, this.group),
              assignmentPolicy: this.spool
                ? assignmentPolicy(this.db, this.spool, this.binding)
                : this.binding.mode,
              ...(afterResult !== undefined
                ? { results, moreResults: !!this.nextResult(resultCursor, group.last) }
                : {}),
            }
          : {}),
        ...(pending
          ? {
              open: pending.items.map(({ seq, key, status, parent }) => ({
                seq,
                key,
                status,
                parent,
              })),
              nextBefore: pending.nextBefore,
            }
          : {}),
        ...(this.binding && !task && !offset
          ? {
              requests: this.db
                .prepare(
                  `SELECT task AS key,state FROM coord_messages WHERE gid=? AND kind='dot' AND ${messageField('', 'grant')}=? ORDER BY seq DESC LIMIT 5`,
                )
                .all(this.group, this.binding.id),
            }
          : {}),
        ...(includeSessions && this.binding?.mode === 'review'
          ? { sessions: sessionList(this.db, this.binding) }
          : {}),
        paused: group.paused,
        tasks: rows.slice(0, pageSize).map((row) => rowSchema.parse(row)),
        nextOffset: rows.length > pageSize ? offset + pageSize : null,
      };
    } finally {
      this.db.exec('ROLLBACK');
    }
  }

  private liveRequests(b: Grant) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT q.task FROM coord_messages q
      JOIN coord_messages d ON d.gid=q.gid AND d.kind='dot' AND d.key='dot:'||q.task
      WHERE q.gid=? AND q.kind='dot-live' AND q.state='recorded' AND q.key GLOB 'ask:*'
      AND ${messageField('d', 'grant')}=? LIMIT 32`,
      )
      .all(b.group, b.id);
    return rows.length ? rows.map((row) => String(row.task)) : undefined;
  }

  nextResult(after: number, through: number) {
    const row = this.db
      .prepare(
        `SELECT r.seq,r.task,r.enqueued,r.payload FROM coord_messages r
      JOIN coord_messages d ON d.gid=r.gid AND d.kind='dot' AND d.task=r.task
      WHERE r.gid=? AND (r.kind='dot-result' OR (r.kind='dot-live' AND r.state='recorded')) AND ${messageField('d', 'grant')}=? AND r.seq>? AND r.seq<=?
      ORDER BY r.seq LIMIT 1`,
      )
      .get(this.group, this.binding?.id ?? null, after, through);
    if (!row) return;
    const note = z
      .object({ status: z.string().regex(/^[a-z-]{1,32}$/), text: z.string().max(1000) })
      .parse(JSON.parse(String(row.payload)));
    const key = reference.parse(row.task);
    const usage =
      this.binding &&
      ['completed', 'failed', 'stopped', 'needs-setup', 'unknown'].includes(note.status)
        ? requestUsage(this.db, this.binding, key)
        : undefined;
    return {
      seq: Number(row.seq),
      timestamp: new Date(Number(row.enqueued)).toISOString(),
      pendingUsage: usage?.status === 'pending',
      data: {
        project: this.project,
        key,
        status: note.status,
        text: usage ? note.text + '\n' + usageNote(usage) : note.text,
      },
    };
  }
  // Seek by report sequence. A more recent report on the same revision replaces the old status.
  next(after: number, through: number) {
    const row = this.db
      .prepare(
        `SELECT ${fields}, r.seq,r.enqueued ${current}
      AND g.paused=0 AND a.accepted=0 AND a.state!='cancelled' AND r.seq>? AND r.seq<=?
      AND ${messageField('r', 'status')} IN ('blocked','question')
      ORDER BY r.seq LIMIT 1`,
      )
      .get(this.group, after, through);
    if (!row) return;
    const { task, revision, report } = rowSchema.parse(row);
    return {
      seq: Number(row.seq),
      timestamp: new Date(Number(row.enqueued)).toISOString(),
      data: { project: this.project, task, revision, status: report },
    };
  }
}
