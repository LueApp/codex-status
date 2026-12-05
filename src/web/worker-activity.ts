import type { WorkerActivity } from '../shared/sessions.js';
import { formatRemainingRange, reportDuration } from '../shared/time-remaining.js';

const labels = {
  running: 'In progress',
  waitingForInput: 'Waiting for input',
  waitingForApproval: 'Waiting for approval',
  completed: 'Last turn completed',
  interrupted: 'Last turn interrupted',
  failed: 'Last turn failed',
  open: 'Turn started · end unconfirmed',
  noTurn: 'No recorded turn',
  unknown: 'Status unavailable',
};

export function displayWorkerActivity(activity: WorkerActivity | undefined, now: number) {
  const state = activity?.state ?? 'unknown';
  const open = ['running', 'waitingForApproval', 'waitingForInput', 'open'].includes(state);
  const stale = activity && now - Date.parse(activity.checkedAt) > 180000;
  const status = open && stale ? labels[state] + ' · last observed' : labels[state];
  if (!open) {
    const remaining =
      state === 'noTurn' ? 'No turn started' : state === 'unknown' ? 'Unavailable' : 'Turn ended';
    return { status, remaining };
  }
  if (stale) return { status, remaining: 'Unavailable · status refresh overdue' };
  const estimate = activity?.estimate;
  if (!estimate) return { status, remaining: 'No recent worker estimate' };
  const duration = reportDuration(estimate.text);
  if (!duration || !estimate.reportedAt)
    return { status, remaining: 'Worker reported “' + estimate.text + '”' };
  const reported = Date.parse(estimate.reportedAt);
  const remaining =
    now > reported + duration.high
      ? 'Worker estimate overdue'
      : formatRemainingRange(reported + duration.low, reported + duration.high, now);
  return { status, remaining };
}
