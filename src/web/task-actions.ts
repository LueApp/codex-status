import { isCoordinationWait, type Task } from '../shared/events.js';

export function isOpenTask(task: Task) {
  return (
    isCoordinationWait(task.status) ||
    ['running', 'needs_input', 'review', 'stopped'].includes(task.status)
  );
}
export function reviewAction(task: Task, auth: { canReviewTasks?: boolean; collectorId?: string }) {
  if (
    !auth.canReviewTasks ||
    task.demo ||
    isCoordinationWait(task.status) ||
    ['failed', 'interrupted'].includes(task.status)
  )
    return null;
  const action = task.status === 'completed' ? ('reopen' as const) : ('done' as const);
  const label = action === 'done' ? 'Done' : 'Reopen';
  if (task.collectorId !== auth.collectorId)
    return { action, label, reason: `Connect to ${task.machine} to review this task.` };
  if (!task.endedAt || task.status === 'running')
    return { action, label, reason: 'Wait for the current Codex run to finish.' };
  return { action, label, reason: undefined };
}

export function followUpAction(task: Task, auth: { canExecute?: boolean; collectorId?: string }) {
  if (!auth.canExecute || task.demo) return null;
  if (task.collectorId !== auth.collectorId)
    return { reason: `Connect to ${task.machine} to continue this task.` };
  if (!task.threadId) return { reason: 'Waiting for Codex to provide a session ID.' };
  if (task.status === 'running' || (task.status === 'needs_input' && !task.endedAt))
    return { reason: 'Wait for the current run to finish before sending a follow-up.' };
  return { reason: undefined };
}

export function canRetryTask(task: Task, auth: { canExecute?: boolean; collectorId?: string }) {
  return (
    !!auth.canExecute &&
    !task.demo &&
    !!task.endedAt &&
    !task.stopControl &&
    task.collectorId === auth.collectorId &&
    ['failed', 'interrupted'].includes(task.status)
  );
}
