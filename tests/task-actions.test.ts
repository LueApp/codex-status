import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { hasActiveExecution, reduceTask, type Task } from '../src/shared/events.js';
import { followUpAction, isOpenTask } from '../src/web/task-actions.js';

function task(): Task {
  const created = reduceTask(
    null,
    {
      version: 1,
      id: randomUUID(),
      taskId: randomUUID(),
      seq: 1,
      at: new Date().toISOString(),
      data: {
        kind: 'created',
        title: 'Continue work',
        objective: 'Finish the task',
        project: 'project',
        machine: 'machine',
        demo: false,
      },
    },
    'local',
  );
  return {
    ...created,
    status: 'review',
    endedAt: new Date().toISOString(),
    threadId: randomUUID(),
  };
}
test('turn-ended work stays open for follow-up until completion is reported', () => {
  const t = task();
  assert.equal(isOpenTask(t), true);
  assert.equal(isOpenTask({ ...t, status: 'running' }), true);
  assert.equal(isOpenTask({ ...t, status: 'needs_input' }), true);
  assert.equal(isOpenTask({ ...t, status: 'stopped' }), true);
  assert.equal(isOpenTask({ ...t, status: 'failed' }), false);
  assert.equal(isOpenTask({ ...t, status: 'interrupted' }), false);
  assert.equal(isOpenTask({ ...t, status: 'completed' }), false);
});
test('run controls are hidden after a task ends even if a stale control remains', () => {
  const t = task();
  assert.equal(hasActiveExecution(t), false);
  assert.equal(hasActiveExecution({ ...t, status: 'stopped' }), false);
  assert.equal(hasActiveExecution({ ...t, status: 'running', endedAt: null }), true);
  assert.equal(hasActiveExecution({ ...t, status: 'needs_input', endedAt: null }), true);
  assert.equal(hasActiveExecution({ ...t, status: 'review', endedAt: null }), false);
  assert.equal(hasActiveExecution({ ...t, status: 'running' }), false);
});
test('follow-up actions respect access, machine ownership, session identity and running work', () => {
  const t = task(),
    auth = { canExecute: true, collectorId: 'local' };
  assert.equal(followUpAction(t, auth)?.reason, undefined);
  assert.equal(followUpAction(t, { canExecute: false }), null);
  assert.equal(followUpAction({ ...t, demo: true }, auth), null);
  assert.match(followUpAction({ ...t, collectorId: 'other' }, auth)!.reason!, /Connect to machine/);
  assert.match(followUpAction({ ...t, threadId: null }, auth)!.reason!, /session ID/);
  assert.match(
    followUpAction({ ...t, status: 'running', endedAt: null }, auth)!.reason!,
    /current run/,
  );
  assert.match(
    followUpAction({ ...t, status: 'needs_input', endedAt: null }, auth)!.reason!,
    /current run/,
  );
  assert.equal(followUpAction({ ...t, status: 'needs_input' }, auth)?.reason, undefined);
});
