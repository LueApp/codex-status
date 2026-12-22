import { isCoordinationWait, type Task } from '../shared/events.js';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { Spool, ReviewConflict } from '../collector/spool.js';
import { IngestConflict, MissingCreation, type Store } from './store.js';
import type { ExecutionConfig } from './execution.js';
import type { ExecutionRecord } from '../shared/execution.js';

export const reviewRequest = z.object({
  id: z.string().uuid(),
  action: z.enum(['done', 'reopen']),
  expectedSeq: z.number().int().positive(),
});
export function reviewTask(
  store: Store,
  config: ExecutionConfig,
  taskId: string,
  input: z.infer<typeof reviewRequest>,
  displayTask: (task: Task) => Task = (task) => task,
) {
  const task = store.task(taskId);
  if (!task || task.collectorId !== config.collectorId || task.demo)
    throw new ReviewConflict('Connect to the original machine to review this task.');
  if (!existsSync(config.spoolPath))
    throw new ReviewConflict('The local collector is unavailable. Start it and try again.');
  const waiting = isCoordinationWait(displayTask(task).status);
  const spool = new Spool(config.spoolPath);
  try {
    const event = spool.reviewTask(
      { ...input, taskId },
      () => {
        const latest = store.task(taskId)!;
        if (waiting)
          throw new ReviewConflict(
            'The coordinator still has pending worker assignments or returns.',
          );
        if (latest.lastSeq !== input.expectedSeq)
          throw new ReviewConflict('This task changed. Refresh and try again.');
        if (
          !latest.endedAt ||
          !['review', 'needs_input', 'stopped', 'completed'].includes(latest.status)
        )
          throw new ReviewConflict('Wait for the monitored run to finish before marking it done.');
        if ((input.action === 'reopen') !== (latest.status === 'completed'))
          throw new ReviewConflict('The review status changed. Refresh and try again.');
        const pending = store.db
          .prepare(
            "SELECT json FROM executions WHERE json_extract(json,'$.status') IN ('starting','running','unknown') AND (json_extract(json,'$.taskId')=? OR (? IS NOT NULL AND json_extract(json,'$.sessionId')=?))",
          )
          .all(taskId, latest.threadId, latest.threadId)
          .map((r) => JSON.parse(r.json as string) as ExecutionRecord);
        if (
          pending.some(
            (run) =>
              run.status !== 'unknown' || Date.parse(run.createdAt) > Date.parse(latest.endedAt!),
          )
        )
          throw new ReviewConflict('A new run is starting or still active. Wait for it to finish.');
      },
      (events) => store.checkEvents(config.collectorId, events),
    );
    // Apply promptly; keep the durable event queued until the ordinary collector
    // acknowledgment. Duplicate delivery follows the existing identity checks.
    store.ingest(config.collectorId, [event]);
    return store.task(taskId)!;
  } catch (error) {
    if (error instanceof IngestConflict || error instanceof MissingCreation)
      throw new ReviewConflict('Task events conflict. Check delivery on the original machine.');
    throw error;
  } finally {
    spool.close();
  }
}
