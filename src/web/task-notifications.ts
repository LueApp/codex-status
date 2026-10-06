import { hasActiveExecution, type Snapshot, type Status, type Task } from '../shared/events.js';

const endings: Partial<Record<Status, string>> = {
  review: 'Turn ended · review outcome',
  completed: 'Completion reported',
  stopped: 'Task stopped',
  failed: 'Task failed',
  interrupted: 'Monitoring interrupted',
};

// The first snapshot is a baseline, including when connecting to another machine.
export class TaskNotificationTracker {
  private previous = new Map<string, Task>();
  private baseline: string | null = null;
  private revision = -1;

  update(snapshot: Snapshot): Task[] {
    if (snapshot.revision < this.revision) return [];
    const alerts = snapshot.tasks.filter((task) => {
      if (!this.baseline || task.demo || !endings[task.status]) return false;
      const previous = this.previous.get(task.id);
      if (!previous)
        return !!task.endedAt && (task.runStartedAt ?? task.startedAt) >= this.baseline;
      // Review actions and process cleanup after turn-ended must not alert again.
      return (
        (hasActiveExecution(previous) && !hasActiveExecution(task)) ||
        (!!task.endedAt &&
          !!task.runStartedAt &&
          task.runStartedAt !== (previous.runStartedAt ?? previous.startedAt))
      );
    });
    this.baseline ??= snapshot.now;
    this.revision = snapshot.revision;
    for (const task of snapshot.tasks) this.previous.set(task.id, task);
    return alerts;
  }
}

export function notificationText(task: Task) {
  return `${endings[task.status]}: ${task.title}\n${task.machine}`;
}

export const notificationPreferenceKey = 'codex-status-desktop-notifications';
export function notificationsEnabled() {
  try {
    return (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      localStorage.getItem(notificationPreferenceKey) === '1'
    );
  } catch {
    return false;
  }
}
