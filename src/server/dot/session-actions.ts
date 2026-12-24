import { ReviewConflict, type Spool } from '../../collector/spool.js';
import { hasActiveExecution } from '../../shared/events.js';
import type { Executions } from '../execution.js';
import { nativeWriterBusy } from '../native-writer.js';
import type { Store } from '../store.js';
import { reviewTask } from '../task-review.js';
import { digest, DotError, type Grant, type SessionAction } from './binding.js';
import { resolveSessionTask } from './sessions.js';

export async function sessionAction(
  store: Store,
  runs: Executions,
  grant: Grant,
  input: SessionAction,
  localRun: (thread: string) => ReturnType<Spool['threadClaim']> | undefined,
) {
  const { record, taskId, thread, ref } = resolveSessionTask(store.db, runs.config, grant, input);
  const task = store.task(taskId);
  const claim = localRun(thread);
  if (
    !task ||
    task.collectorId !== runs.config.collectorId ||
    task.machine !== runs.config.machine ||
    task.threadId !== thread ||
    task.demo ||
    task.coordination ||
    claim?.task !== taskId
  )
    throw new DotError('Task unavailable on the original machine.', 403);

  // Recheck ownership even on replay. A saved receipt describes the original
  // request, never the current state of a card that may have changed since.
  const { op, requestId, expectedSeq } = input;
  const fingerprint = digest(JSON.stringify([op, input.target, input.task, expectedSeq]));
  const db = store.db;
  const previous = db
    .prepare('SELECT fingerprint,receipt FROM dot_session_actions WHERE request=?')
    .get(requestId);
  if (previous) {
    if (previous.fingerprint !== fingerprint)
      throw new DotError('This request ID already has different input.');
    if (!previous.receipt)
      throw new DotError('Stop delivery unconfirmed. Check list_sessions before acting.');
    return JSON.parse(String(previous.receipt));
  }
  if (task.lastSeq !== expectedSeq || claim.seq !== expectedSeq || claim.uncertain)
    throw new DotError('Task changed or unconfirmed. Refresh list_sessions.');
  const control = runs.taskControls(taskId)?.stopControl;
  // A local launcher can reuse the card without creating a service execution.
  // Its later end must never be attributed to an earlier Dot completion.
  const terminal =
    ['ended', 'failed', 'stopped'].includes(record.status) &&
    !control &&
    !claim.busy &&
    task.endedAt &&
    task.runStartedAt &&
    Date.parse(task.endedAt) >= Date.parse(task.runStartedAt) &&
    db
      .prepare("SELECT 1 FROM dot_session_events WHERE execution=? AND kind='finished' AND at>=?")
      .get(record.id, task.endedAt);
  const receipt = {
    requestId,
    task: input.task,
    turn: ref.turn,
    expectedSeq,
    state: record.status,
  };
  const save = (result: object) => {
    db.prepare('INSERT INTO dot_session_actions(request,fingerprint,receipt) VALUES(?,?,?)').run(
      requestId,
      fingerprint,
      JSON.stringify(result),
    );
    return result;
  };

  if (op === 'mark_session_done') {
    if (
      !terminal ||
      record.status !== 'ended' ||
      record.exitCode !== 0 ||
      record.completionObserved !== true ||
      record.stopRequested ||
      record.unconfirmedQuestions ||
      task.status !== 'review' ||
      task.replyQuestion ||
      task.input ||
      task.missingEvents !== 0 ||
      runs.editing.has(thread) ||
      nativeWriterBusy(thread) ||
      db
        .prepare(
          `SELECT 1 FROM executions WHERE json_extract(json,'$.status')='unknown'
          AND (json_extract(json,'$.taskId')=? OR json_extract(json,'$.sessionId')=?) LIMIT 1`,
        )
        .get(taskId, thread)
    )
      throw new DotError('Done requires a verified ended review with no pending input or work.');
    try {
      return store.transaction(() => {
        const reviewed = reviewTask(store, runs.config, taskId, {
          id: requestId,
          action: 'done',
          expectedSeq,
        });
        return save({
          ...receipt,
          outcome: 'done',
          status: reviewed.status,
          seq: reviewed.lastSeq,
        });
      });
    } catch (error) {
      if (error instanceof ReviewConflict) throw new DotError(error.message);
      throw error;
    }
  }

  if (terminal) return save({ ...receipt, outcome: 'already-terminal' });
  if (
    record.status !== 'running' ||
    record.completionObserved ||
    !hasActiveExecution(task) ||
    !claim.busy ||
    control?.id !== record.id ||
    control.stopping ||
    record.stopRequested
  )
    throw new DotError('No matching live Stop control. Refresh list_sessions.');

  // Reserve before the asynchronous IPC send. Even another request ID cannot
  // dispatch a second Stop while confirmation is pending or lost.
  const reserved = db
    .prepare(
      'INSERT OR IGNORE INTO dot_session_actions(request,fingerprint,stopping) VALUES(?,?,?)',
    )
    .run(requestId, fingerprint, record.id);
  if (!reserved.changes) throw new DotError('Stop already requested. Refresh list_sessions.');
  try {
    await runs.stop(record.id);
  } catch {
    throw new DotError('Stop delivery unconfirmed. Check list_sessions before acting.');
  }
  const accepted = { ...receipt, outcome: 'accepted' };
  db.prepare('UPDATE dot_session_actions SET receipt=? WHERE request=?').run(
    JSON.stringify(accepted),
    requestId,
  );
  return accepted;
}
