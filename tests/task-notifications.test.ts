import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { reduceTask, type Snapshot, type Status, type Task } from '../src/shared/events.js';
import { TaskNotificationTracker, notificationText } from '../src/web/task-notifications.js';

const now = '2026-10-05T08:00:00.000Z';
function task(overrides: Partial<Task> = {}): Task {
  return {
    ...reduceTask(
      null,
      {
        version: 1,
        id: randomUUID(),
        taskId: randomUUID(),
        seq: 1,
        at: now,
        data: {
          kind: 'created',
          title: 'Fix build',
          objective: '',
          project: 'project',
          machine: 'PC',
          demo: false,
        },
      },
      'local',
    ),
    ...overrides,
  };
}
function snapshot(tasks: Task[], revision = 1): Snapshot {
  return { tasks, revision, now, collectors: [], heartbeatTimeoutMs: 35000, tasksTruncated: false };
}
test('historical and demo endings are silent; each observed run ending alerts once', () => {
  for (const status of ['review', 'completed', 'stopped', 'failed', 'interrupted'] as Status[]) {
    const tracker = new TaskNotificationTracker();
    const active = task();
    const demo = task({ demo: true });
    assert.deepEqual(tracker.update(snapshot([active, demo, task({ status, endedAt: now })])), []);
    const ended = { ...active, status, endedAt: now };
    assert.deepEqual(tracker.update(snapshot([ended, { ...demo, status, endedAt: now }], 2)), [
      ended,
    ]);
    assert.deepEqual(tracker.update(snapshot([ended], 2)), []);
    assert.deepEqual(tracker.update(snapshot([{ ...ended, status: 'completed' }], 3)), []);
    assert.deepEqual(tracker.update(snapshot([active], 4)), []);
    assert.deepEqual(
      tracker
        .update(snapshot([{ ...ended, endedAt: '2026-10-05T08:05:00.000Z' }], 5))
        .map((t) => t.id),
      [active.id],
    );
  }
});
test('input waiting is active; cleanup, stale snapshots and manual reviews stay silent', () => {
  const tracker = new TaskNotificationTracker();
  const active = task({ status: 'needs_input' });
  tracker.update(snapshot([active]));
  const ended = { ...active, status: 'review' as const, endedAt: now };
  assert.deepEqual(tracker.update(snapshot([ended], 3)), [ended]);
  assert.deepEqual(tracker.update(snapshot([active], 2)), []);
  assert.deepEqual(
    tracker.update(snapshot([{ ...ended, endedAt: '2026-10-05T08:00:01.000Z' }], 4)),
    [],
  );
  assert.deepEqual(tracker.update(snapshot([{ ...ended, status: 'completed' }], 5)), []);
});
test('new short tasks alert after baseline; older tasks newly appearing do not', () => {
  const tracker = new TaskNotificationTracker();
  tracker.update(snapshot([]));
  const fresh = task({ status: 'stopped', endedAt: now });
  const historical = task({
    status: 'review',
    startedAt: '2026-10-04T08:00:00.000Z',
    runStartedAt: undefined,
    endedAt: now,
  });
  assert.deepEqual(tracker.update(snapshot([fresh, historical], 2)), [fresh]);
  assert.match(notificationText(fresh), /Task stopped: Fix build\nPC/);
  assert.match(notificationText(historical), /Turn ended · review outcome/);
});

test('a resumed run ending between snapshots alerts even when both snapshots show review', () => {
  const tracker = new TaskNotificationTracker();
  const ended = task({ status: 'review', endedAt: now });
  tracker.update(snapshot([ended]));
  const resumed = reduceTask(
    ended,
    {
      version: 1,
      id: randomUUID(),
      taskId: ended.id,
      seq: 2,
      at: '2026-10-05T08:00:01.000Z',
      data: { kind: 'started' },
    },
    'local',
  );
  const finished = reduceTask(
    resumed,
    {
      version: 1,
      id: randomUUID(),
      taskId: ended.id,
      seq: 3,
      at: '2026-10-05T08:00:02.000Z',
      data: { kind: 'turn-ended', failed: false },
    },
    'local',
  );
  assert.deepEqual(tracker.update(snapshot([finished], 2)), [finished]);
  const cleanup = reduceTask(
    finished,
    {
      version: 1,
      id: randomUUID(),
      taskId: ended.id,
      seq: 4,
      at: '2026-10-05T08:00:03.000Z',
      data: { kind: 'run-ended', exitCode: 0, interrupted: false },
    },
    'local',
  );
  assert.deepEqual(tracker.update(snapshot([cleanup], 3)), []);
});

test('coordinator waits stay quiet until a subsequent coordinator turn ends', () => {
  const tracker = new TaskNotificationTracker();
  const active = task();
  tracker.update(snapshot([active]));
  for (const [index, status] of (
    ['waiting_for_workers', 'worker_update_queued'] as const
  ).entries()) {
    assert.deepEqual(
      tracker.update(snapshot([{ ...active, status, endedAt: now }], index + 2)),
      [],
    );
  }
  const resumed = { ...active, runStartedAt: '2026-10-05T08:05:00.000Z' };
  tracker.update(snapshot([resumed], 4));
  const ended = { ...resumed, status: 'review' as const, endedAt: '2026-10-05T08:06:00.000Z' };
  assert.deepEqual(tracker.update(snapshot([ended], 5)), [ended]);
});
