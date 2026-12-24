import type { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  artifactArgs,
  attachmentReceipt,
  type ArtifactInput,
  type ArtifactRequest,
  type AttachmentDecision,
  type ArtifactReview,
} from '../../shared/artifact-handoff.js';
import { eventSchema } from '../../shared/events.js';
import type { Store } from '../store.js';
import { digest, DotError, type Grant } from './binding.js';
import { directoryId, transfer, cleanStage } from './artifact-files.js';

type LedgerReference = Extract<ArtifactRequest['source'], { kind: 'reviewed-report' }>;
const pin = attachmentReceipt.extend({ transferId: z.uuid(), sourceRevision: z.string() });
const stage = 'Artifact handoff v1';

// Reports written after the run can be adjacent to Done. During a run the
// collector can still emit a successful turn end and process exit, in order.
function reviewedPin(db: DatabaseSync, ref: LedgerReference) {
  const distance = ref.reviewSeq - ref.reportSeq;
  if (distance < 1 || distance > 3) throw new Error('Conflicting review history');
  const rows = db
    .prepare(
      `
      SELECT e.id,e.seq,e.digest,e.json FROM visible_events e JOIN tasks t ON t.id=e.task
      WHERE t.id=? AND e.seq BETWEEN ? AND ? AND e.json IS NOT NULL
        AND json_extract(t.json,'$.id')=t.id AND json_extract(t.json,'$.collectorId')=t.collector
        AND json_extract(t.json,'$.demo')=0 AND json_extract(t.json,'$.status')='completed'
        AND json_extract(t.json,'$.lastSeq')=?
        AND (SELECT MAX(seq) FROM events WHERE task=t.id)=?
      ORDER BY e.seq`,
    )
    .all(ref.taskId, ref.reportSeq, ref.reviewSeq, ref.reviewSeq, ref.reviewSeq);
  if (rows.length !== distance + 1) throw new Error('Missing or superseded review evidence');
  const events = rows.map((row, index) => {
    const json = String(row.json);
    if (digest(json) !== row.digest) throw new Error('Corrupt ledger event');
    const parsed = JSON.parse(json);
    const event = eventSchema.parse(parsed);
    if (
      !isDeepStrictEqual(parsed, event) ||
      event.taskId !== ref.taskId ||
      event.id !== row.id ||
      event.seq !== row.seq ||
      event.seq !== ref.reportSeq + index ||
      (index === 0 && event.id !== ref.reportId) ||
      (index === distance && event.id !== ref.reviewId)
    )
      throw new Error('Ledger identity mismatch');
    return event.data;
  });
  const report = events[0],
    review = events[distance];
  if (distance === 3) {
    const turn = events[1];
    if (turn.kind !== 'turn-ended' || turn.failed || turn.message !== undefined)
      throw Error('Conflicting turn outcome');
  }
  if (distance > 1) {
    const run = events[distance - 1];
    if (run.kind !== 'run-ended' || run.interrupted || run.stopped || run.exitCode !== 0)
      throw Error('Successful run end required');
  }
  if (review.kind !== 'review' || review.action !== 'done')
    throw new Error('Explicit Done review required');
  if (report.kind !== 'report' || report.stage !== stage || report.status !== undefined)
    throw new Error('Artifact report required');
  const result = pin.parse(JSON.parse(report.text));
  if (result.sourceRevision !== ref.sourceRevision) throw new Error('Source revision mismatch');
  return { result, digests: rows.map((row) => row.digest) };
}

function report(store: Store, source: LedgerReference, { group, machine, collectorId }: Authority) {
  const { db } = store;
  const task = store.task(source.taskId);
  if (!task?.threadId || task.machine !== machine || task.collectorId !== collectorId)
    throw Error('Invalid source');
  // Dashboard task IDs and coordination assignment names are distinct.
  // Require one exact local execution owned by this project's enrolled producer.
  const rows = db
    .prepare(
      `
      SELECT x.id, json_extract(x.json,'$.id') AS recorded, json_extract(x.json,'$.sessionId') AS producer,
        json_extract(x.json,'$.coordination.group') AS gid,
        json_extract(x.json,'$.coordination.role') AS role,
        json_extract(x.json,'$.status') AS state, json_extract(x.json,'$.exitCode') AS exitCode,
        json_extract(x.json,'$.stopRequested') AS stopping
      FROM executions x WHERE json_extract(x.json,'$.taskId')=?`,
    )
    .all(task.id);
  const [run] = rows;
  const producer =
    run &&
    db
      .prepare(
        'SELECT hash,profile FROM coord_members WHERE gid=? AND thread=? AND role=? AND hash IS NOT NULL',
      )
      .get(group, task.threadId, run.role);
  if (
    !producer ||
    rows.length !== 1 ||
    run.id !== run.recorded ||
    run.gid !== group ||
    run.producer !== task.threadId ||
    run.exitCode !== 0 ||
    run.stopping ||
    run.state !== 'ended'
  )
    throw Error('Missing or conflicting source execution');
  const { result, digests } = reviewedPin(db, source);
  const { transferId, ...receipt } = result;
  return { receipt, evidence: [run, producer, transferId, digests] };
}

type Authority = {
  group: string;
  workspace: string;
  machine: string;
  collectorId: string;
  service: string;
  scope: string;
};
type Command = ArtifactInput | (AttachmentDecision & { op: 'review-attachment' });
const lifetime = 10 * 60 * 1000;
const stored = z.object({
  request: z.string(),
  fingerprint: z.string(),
  expires: z.int(),
  state: z.enum(['pending', 'approved', 'rejected', 'revoked']),
  decided: z.int().nullable(),
  done: z.int(),
});

// One retry ID across both kinds. A task review establishes provenance only.
// Both kinds also need a fresh, independent local operator decision.
export class ArtifactHandoffs {
  private runtime: string;
  constructor(
    private store: Store,
    private authorize: (b: Grant, request: ArtifactRequest) => Authority,
  ) {
    this.runtime = dirname(store.db.location()!);
    store.db.exec(`CREATE TABLE IF NOT EXISTS coord_dot_artifacts(
      retry TEXT PRIMARY KEY, gid TEXT NOT NULL, session TEXT NOT NULL,
      request TEXT NOT NULL, fingerprint TEXT NOT NULL, expires INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', decided INTEGER,
      stage TEXT UNIQUE, directory TEXT, destination TEXT UNIQUE, inode TEXT, prepared INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0, cleaned INTEGER NOT NULL DEFAULT 0)`);
    this.prune();
  }

  prune() {
    const { db } = this.store;
    const jobs = db
      .prepare(
        `SELECT retry FROM coord_dot_artifacts WHERE stage IS NOT NULL AND cleaned=0
      AND (expires<=? OR state='revoked' OR done=1) ORDER BY expires LIMIT 16`,
      )
      .all(Date.now());
    for (const row of jobs) cleanStage(db, this.runtime, String(row.retry));
  }

  // Only expose opaque references to the direct local operator. Inspect loads
  // and revalidates the complete snapshot before displaying an approval button.
  pending(group: string) {
    return this.store.db
      .prepare(
        `SELECT retry AS retryId, session FROM coord_dot_artifacts
      WHERE gid=? AND expires>? AND state IN ('pending','approved') AND done=0 ORDER BY expires LIMIT 32`,
      )
      .all(group, Date.now()) as { retryId: string; session: string }[];
  }

  async handle(input: Command, grant: () => Grant) {
    const { op, retryId, project } = input;
    const { db } = this.store;
    const resolve = (): ArtifactReview => {
      const b = grant();
      if (
        b.mode !== 'review' ||
        b.project !== project ||
        (op === 'review-attachment' && b.group !== input.group)
      )
        throw new DotError('Reviewed project required.', 403);
      const row = db.prepare('SELECT * FROM coord_dot_artifacts WHERE retry=?').get(retryId);
      const prior = row && stored.parse(row);
      if (!prior && op !== 'propose_attachment_handoff') throw Error('Missing proposal');
      const { op: _, ...args } = input;
      const request = artifactArgs.propose_attachment_handoff.parse(
        prior ? JSON.parse(prior.request) : args,
      );
      const encoded = JSON.stringify(request);
      if (
        request.retryId !== retryId ||
        request.project !== project ||
        ((op === 'propose_attachment_handoff' || op === 'begin_artifact_handoff') &&
          JSON.stringify(artifactArgs.begin_artifact_handoff.parse(args)) !== encoded)
      )
        throw Error('Proposal changed');

      const authority = this.authorize(b, request);
      const { group, workspace, machine, collectorId } = authority;
      const { receipt, evidence } =
        request.source.kind === 'selected-attachment'
          ? { receipt: request.source.receipt, evidence: null }
          : report(this.store, request.source, authority);
      const workspaceId = directoryId(workspace);
      const now = Date.now();
      const expires = prior?.expires ?? now + lifetime;
      const expiresAt = new Date(expires).toISOString();
      const summary = {
        ...request,
        group,
        grantId: b.id,
        machine,
        collectorId,
        workspace,
        workspaceId,
        receipt,
        expiresAt,
      };
      const fingerprint = digest(
        JSON.stringify([summary, authority.scope, authority.service, directoryId(b.cwd), evidence]),
      );
      if (
        expires <= now ||
        expires > now + lifetime ||
        (prior &&
          (prior.fingerprint !== fingerprint ||
            prior.request !== encoded ||
            (prior.state === 'pending') !== (prior.decided === null)))
      )
        throw Error('Expired or changed proposal');

      let state = prior?.state ?? 'pending';
      if (!prior) {
        db.prepare(
          'INSERT INTO coord_dot_artifacts(retry,gid,session,request,fingerprint,expires) VALUES(?,?,?,?,?,?)',
        ).run(retryId, group, request.session, encoded, fingerprint, expires);
      }
      if (op === 'review-attachment' && input.action !== 'inspect') {
        if (input.fingerprint !== fingerprint || prior?.done) throw Error('Stale decision');
        const next = { approve: 'approved', reject: 'rejected', revoke: 'revoked' } as const;
        const expected = input.action === 'revoke' ? 'approved' : 'pending';
        if (state !== next[input.action]) {
          if (state !== expected) throw Error('Decision already made');
          state = next[input.action];
          const result = db
            .prepare(
              `UPDATE coord_dot_artifacts SET state=?,decided=?
            WHERE retry=? AND fingerprint=? AND state=? AND done=0 AND expires>?`,
            )
            .run(state, now, retryId, fingerprint, expected, now);
          if (!result.changes) throw Error('Proposal changed');
        }
      }
      return { ...summary, fingerprint, state };
    };
    try {
      const review = resolve();
      if (op === 'review-attachment') {
        if (review.state === 'revoked') cleanStage(db, this.runtime, retryId);
        return review;
      }
      if (op === 'propose_attachment_handoff')
        return { retryId, state: review.state, expiresAt: review.expiresAt };
      if (review.state !== 'approved') throw Error('Explicit owner approval required');
      return await transfer(db, this.runtime, review, op, () => {
        const live = resolve();
        if (
          live.state !== 'approved' ||
          live.fingerprint !== review.fingerprint ||
          Date.now() >= Date.parse(live.expiresAt)
        )
          throw Error('Approval changed');
      });
    } catch (error) {
      // Do not disclose private paths, request contents or SQLite errors through MCP.
      throw new DotError(
        'Artifact handoff unavailable or changed.',
        error instanceof DotError && error.status === 403 ? 403 : 409,
      );
    }
  }
}
