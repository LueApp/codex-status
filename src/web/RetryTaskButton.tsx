import { useEffect, useRef, useState } from 'react';
import type { Task, TaskEvent } from '../shared/events.js';
import { retryContext, type ExecutionRecord, type RetryDraft } from '../shared/execution.js';
import { useApiClient } from './ApiContext.js';
import type { ApiClient } from './api-client.js';
import { taskResumeTarget, type ResumeTarget } from './RunForm.js';

// Older services return their recent execution list and may have only a bounded
// request in the timeline. A task ID can span several launches of one session.
async function loadRetryTarget(task: Task, api: ApiClient['api'], signal: AbortSignal) {
  const result = await api<{
    executions: ExecutionRecord[];
    retryDraft?: RetryDraft;
    context?: ReturnType<typeof retryContext>;
  }>(`/api/executions?retryTaskId=${task.id}`, { signal });
  let context = result.context;
  if (!context) {
    const events: TaskEvent[] = [];
    let before = task.lastSeq + 1;
    do {
      const page = await api<{ events: TaskEvent[]; nextCursor: number | null }>(
        `/api/tasks/${task.id}/events?before=${before}&limit=100`,
        { signal },
      );
      events.push(...page.events);
      context = retryContext(events, task.endedAt!);
      before = page.nextCursor ?? 0;
    } while (before && !context.previousEnd);
  }
  const { error, previousEnd } = context;
  let record = result.executions.find((run) => run.taskId === task.id);
  if (record?.status !== 'failed' || record.coordination || record.createdAt < previousEnd)
    record = undefined;
  const request = record?.turnStarted === false ? '' : context.request;
  const saved = record && result.retryDraft;
  const fallback = task.threadId
    ? ''
    : task.objective && task.objective !== 'Objective not provided'
      ? task.objective
      : task.title;
  const target = taskResumeTarget(task);
  return {
    ...target,
    sessionId: task.threadId ?? record?.sessionId,
    replyDraft: saved?.prompt ?? (request || fallback),
    cwd: record?.cwd ?? target.cwd,
    model: record ? record.model : target.model,
    reasoningEffort: record ? record.reasoningEffort : target.reasoningEffort,
    retry: {
      settings: record?.runSettings,
      uploads: saved?.uploads ?? [],
      error: error || record?.error || '',
      note: [
        !saved &&
          (request
            ? 'Review the recorded request and reattach any files.'
            : fallback
              ? 'The original prompt was not saved. Review the draft from the task description and reattach any files.'
              : 'Enter the request again and reattach any files. The original prompt was not saved.'),
        saved?.promptChanged && 'Review the redacted prompt before sending.',
        saved?.reattachFiles && 'Reselect attachments that are missing below.',
      ]
        .filter(Boolean)
        .join(' '),
    },
  } satisfies ResumeTarget;
}

export function RetryTaskButton({
  task,
  onOpen,
}: {
  task: Task;
  onOpen: (target: ResumeTarget) => void;
}) {
  const { api, isAvailable } = useApiClient();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setBusy(false);
    setError('');
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [api, task.id, task.lastSeq]);
  const open = async () => {
    if (pending.current || !isAvailable()) return;
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setBusy(true);
    try {
      const target = await loadRetryTarget(
        task,
        api,
        AbortSignal.any([controller.signal, AbortSignal.timeout(40000)]),
      );
      if (!controller.signal.aborted && isAvailable()) onOpen(target);
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <>
      <button className="follow-up-button" disabled={!isAvailable() || busy} onClick={open}>
        {busy ? 'Loading retry…' : 'Retry'}
      </button>
      {error && (
        <small className="warning" role="alert">
          {error}
        </small>
      )}
    </>
  );
}
