import { reduceTask, type Task, type TaskEvent } from '../shared/events.js';
import type { Store } from './store.js';

export interface TurnBoundary {
  id: string;
  startedAt?: number | null;
  completedAt?: number | null;
  status: string;
}

// Only the dashboard projection changes. Keep the original sequence numbers,
// digests and bounded event log for delivery deduplication and future resumes.
export function restoreTask(
  store: Store,
  task: Task,
  turns: TurnBoundary[],
  index: number,
  revision: string,
) {
  const events = store.timeline(task.id, Number.MAX_SAFE_INTEGER, 1000).events.reverse();
  const removed = new Set(turns.slice(index).map((turn) => turn.id));
  const boundary = turns[index].startedAt;
  let through = 0;
  let cut = 0;
  for (const event of events) {
    const data = event.data;
    if (data.kind === 'notice' && data.retryTurnId && removed.has(data.retryTurnId)) {
      cut = event.seq;
      break;
    }
    if (data.kind === 'started') {
      // Pre-upgrade runs lack native IDs. Use time only for the local display,
      // never to select a turn for a native operation.
      if (
        data.turnId
          ? removed.has(data.turnId)
          : !boundary || Date.parse(event.at) >= boundary * 1000
      ) {
        cut = through + 1;
        break;
      }
    }
    if (data.kind === 'run-ended' || data.kind === 'review') through = event.seq;
  }
  // A pruned timeline may start in the middle of a removed run.
  if (
    !cut &&
    (!index ||
      (!events.some((e) => e.data.kind === 'started') &&
        (!boundary || Date.parse(task.activityAt) >= boundary * 1000)))
  )
    cut = 1;
  if (!cut) return;
  store.db
    .prepare('INSERT OR REPLACE INTO reverted_ranges VALUES (?,?,?)')
    .run(task.id, cut, task.lastSeq);
  const retained = events.filter((event) => event.seq < cut);
  const title = index ? task.title : 'Codex task';
  const initial: TaskEvent = {
    version: 1,
    id: revision,
    taskId: task.id,
    seq: 0,
    at: task.startedAt,
    data: {
      kind: 'created',
      title,
      objective: 'Objective not provided',
      machine: task.machine,
      project: task.project,
      demo: false,
    },
  };
  let restored: Task | null =
    retained[0]?.data.kind === 'created' ? null : reduceTask(null, initial, task.collectorId);
  for (const event of retained) restored = reduceTask(restored, event, task.collectorId);
  const current = restored!;
  if (!current.endedAt) {
    current.status = 'review';
    current.stage = 'Conversation reverted';
    current.endedAt = current.activityAt;
  }
  current.threadId = task.threadId;
  current.historyRevision = revision;
  current.lastSeq = task.lastSeq;
  current.missingEvents = task.missingEvents;
  store.db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(current), task.id);
  if (
    store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_summaries'")
      .get()
  )
    store.db.prepare('DELETE FROM run_summaries WHERE task=?').run(task.id);
}
