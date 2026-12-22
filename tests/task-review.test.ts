import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { reviewAction, isOpenTask } from '../src/web/task-actions.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-review-')),
    token = randomUUID();
  const config: AppConfig = {
    mode: 'local',
    dbPath: join(dir, 'backend.sqlite'),
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: token, other: randomUUID() },
    execution: {
      enabled: false,
      collectorId: 'local',
      collectorToken: token,
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
    },
  };
  let pc = await buildApp(config);
  const spool = new Spool(config.execution!.spoolPath);
  const taskId = spool.start({
    kind: 'created',
    title: 'Review this task',
    objective: 'Keep evidence intact',
    project: 'fixture',
    machine: 'fixture',
    demo: false,
  });
  spool.enqueue(taskId, { kind: 'thread', threadId: randomUUID() });
  spool.enqueue(taskId, { kind: 'started' });
  spool.enqueue(taskId, {
    kind: 'plan',
    milestones: [
      { text: 'Verified first part', completed: true },
      { text: 'Optional next part', completed: false },
    ],
  });
  spool.enqueue(taskId, { kind: 'progress', text: 'The implementation and checks are ready.' });
  spool.enqueue(taskId, {
    kind: 'report',
    text: 'Observed result',
    validation: 'Three checks passed.',
  });
  spool.enqueue(taskId, { kind: 'turn-ended', failed: false });
  spool.enqueue(taskId, { kind: 'run-ended', exitCode: 0, interrupted: false });
  const flush = () => {
    const events = spool.batch();
    if (events.length) {
      pc.store.ingest('local', events);
      spool.ack(events.map((e) => e.id));
    }
  };
  flush();
  const login = await pc.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    }),
    headers = { authorization: `Bearer ${login.json().session}` };
  const request = (body: Record<string, unknown>, h = headers) =>
    pc.app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/review`,
      headers: h,
      payload: body,
    });
  return {
    dir,
    config,
    spool,
    taskId,
    headers,
    request,
    flush,
    get pc() {
      return pc;
    },
    restart: async () => {
      await pc.app.close();
      pc = await buildApp(config);
    },
    close: async () => {
      await pc.app.close();
      spool.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Done and Reopen preserve evidence, timestamps and history; retries and restarts do not replay decisions', async () => {
  const f = await fixture();
  try {
    const before = f.pc.store.task(f.taskId)!;
    assert.equal(
      (await f.pc.app.inject({ url: '/api/auth', headers: f.headers })).json().canReviewTasks,
      true,
    );
    const done = { id: randomUUID(), action: 'done', expectedSeq: before.lastSeq };
    const response = await f.request(done);
    assert.equal(response.statusCode, 200);
    const task = response.json().task;
    assert.equal(task.status, 'completed');
    assert.equal(isOpenTask(task), false);
    for (const key of [
      'latestProgress',
      'outcome',
      'validation',
      'milestones',
      'endedAt',
      'activityAt',
      'threadId',
    ] as const)
      assert.deepEqual(task[key], before[key], key);
    assert.equal(f.spool.stats().queued, 1, 'acknowledgment loss leaves the review deliverable');
    assert.equal((await f.request(done)).json().task.lastSeq, task.lastSeq);
    f.flush();
    assert.equal(f.spool.stats().queued, 0);
    assert.equal(f.pc.store.task(f.taskId)!.lastSeq, task.lastSeq);
    await f.restart();
    assert.equal(f.pc.store.task(f.taskId)!.status, 'completed');
    assert.equal((await f.request(done)).json().task.lastSeq, task.lastSeq);
    const reopened = await f.request({
      id: randomUUID(),
      action: 'reopen',
      expectedSeq: task.lastSeq,
    });
    assert.equal(reopened.statusCode, 200);
    assert.equal(reopened.json().task.status, 'review');
    assert.equal(isOpenTask(reopened.json().task), true);
    assert.equal(
      (await f.pc.app.inject({ url: '/api/executions', headers: f.headers })).json().executions
        .length,
      0,
      'review never launches Codex',
    );
    const repeat = await f.request(done);
    assert.equal(
      repeat.json().task.status,
      'review',
      'a delayed Done retry must not undo a newer Reopen',
    );
    assert.equal(
      f.pc.store.timeline(f.taskId).events.filter((e) => e.data.kind === 'review').length,
      2,
    );
  } finally {
    await f.close();
  }
});

test('stopped jobs stay open until Done and can be reopened without losing their history', async () => {
  const f = await fixture();
  try {
    f.spool.enqueue(f.taskId, {
      kind: 'run-ended',
      exitCode: 0,
      interrupted: false,
      stopped: true,
    });
    f.flush();
    const stopped = f.pc.store.task(f.taskId)!;
    assert.equal(stopped.status, 'stopped');
    assert.equal(isOpenTask(stopped), true);
    assert.deepEqual(reviewAction(stopped, { canReviewTasks: true, collectorId: 'local' }), {
      action: 'done',
      label: 'Done',
      reason: undefined,
    });
    const done = { id: randomUUID(), action: 'done', expectedSeq: stopped.lastSeq };
    const response = await f.request(done);
    assert.equal(response.statusCode, 200, response.body);
    const completed = response.json().task;
    assert.equal(completed.status, 'completed');
    assert.equal(isOpenTask(completed), false);
    assert.equal(completed.endedAt, stopped.endedAt);
    assert.deepEqual(completed.milestones, stopped.milestones);
    assert.equal(completed.outcome, stopped.outcome);
    assert.equal(completed.validation, stopped.validation);
    assert.equal((await f.request(done)).json().task.lastSeq, completed.lastSeq);
    f.flush();
    await f.restart();
    assert.equal(f.pc.store.task(f.taskId)!.status, 'completed');
    const reopened = await f.request({
      id: randomUUID(),
      action: 'reopen',
      expectedSeq: completed.lastSeq,
    });
    assert.equal(reopened.statusCode, 200, reopened.body);
    assert.equal(isOpenTask(reopened.json().task), true);
    assert.ok(
      f.pc.store
        .timeline(f.taskId)
        .events.some((event) => event.data.kind === 'run-ended' && event.data.stopped),
      'the stopped run remains in task history',
    );
  } finally {
    await f.close();
  }
});

test('review rejects running launches, waiting updates, stale tabs, wrong collectors and viewers', async () => {
  const f = await fixture();
  try {
    const task = f.pc.store.task(f.taskId)!,
      action = { id: randomUUID(), action: 'done', expectedSeq: task.lastSeq };
    assert.equal((await f.request(action, {} as typeof f.headers)).statusCode, 401);
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(f.config.sessionSecret));
    assert.equal((await f.request(action, { authorization: `Bearer ${viewer}` })).statusCode, 403);
    assert.equal(
      (
        await f.pc.app.inject({
          method: 'POST',
          url: `/api/tasks/${f.taskId}/review`,
          headers: { ...f.headers, origin: 'https://evil.invalid' },
          payload: action,
        })
      ).statusCode,
      403,
    );
    f.spool.db.prepare('UPDATE runs SET active=1 WHERE id=?').run(f.taskId);
    assert.equal((await f.request(action)).statusCode, 409);
    f.spool.finish(f.taskId);
    f.pc.store.db.prepare('INSERT INTO executions VALUES (?,?,?)').run(
      'pending',
      'test',
      JSON.stringify({
        id: 'pending',
        mode: 'resume',
        sessionId: task.threadId,
        status: 'starting',
        taskId: null,
        createdAt: new Date().toISOString(),
        exitCode: null,
      }),
    );
    assert.equal(
      (await f.request(action)).statusCode,
      409,
      'a reserved resume blocks Done before its task IPC arrives',
    );
    f.pc.store.db.prepare('DELETE FROM executions').run();
    f.spool.enqueue(f.taskId, { kind: 'notice', text: 'A queued update' });
    assert.equal((await f.request(action)).statusCode, 409);
    f.flush();
    assert.equal(
      (await f.request(action)).statusCode,
      409,
      'old tabs must not complete changed work',
    );
    const fresh = { ...action, id: randomUUID(), expectedSeq: f.pc.store.task(f.taskId)!.lastSeq };
    assert.equal((await f.request(fresh)).statusCode, 200);
    assert.equal(
      (await f.request({ ...fresh, action: 'reopen' })).statusCode,
      409,
      'action IDs cannot be reused for another decision',
    );
    const otherId = randomUUID();
    f.pc.store.ingest('other', [
      {
        version: 1,
        id: randomUUID(),
        taskId: otherId,
        seq: 1,
        at: new Date().toISOString(),
        data: {
          kind: 'created',
          title: 'Other collector',
          objective: 'Other',
          project: 'other',
          machine: 'other',
          demo: false,
        },
      },
    ]);
    assert.equal(
      (
        await f.pc.app.inject({
          method: 'POST',
          url: `/api/tasks/${otherId}/review`,
          headers: f.headers,
          payload: { id: randomUUID(), action: 'done', expectedSeq: 1 },
        })
      ).statusCode,
      403,
    );
  } finally {
    await f.close();
  }
});

test('a later Codex turn reopens a done task, and review buttons respect capability and activity', async () => {
  const f = await fixture();
  try {
    const task = f.pc.store.task(f.taskId)!,
      auth = { canReviewTasks: true, collectorId: 'local' };
    assert.equal(reviewAction(task, auth)?.label, 'Done');
    assert.equal(
      reviewAction({ ...task, status: 'running', endedAt: null }, auth)?.reason,
      'Wait for the current Codex run to finish.',
    );
    assert.equal(reviewAction(task, { ...auth, canReviewTasks: false }), null);
    assert.ok(reviewAction(task, { ...auth, collectorId: 'other' })?.reason);
    await f.request({ id: randomUUID(), action: 'done', expectedSeq: task.lastSeq });
    f.flush();
    assert.equal(reviewAction(f.pc.store.task(f.taskId)!, auth)?.label, 'Reopen');
    f.spool.attach(task.threadId!, {
      kind: 'created',
      title: task.title,
      objective: task.objective,
      project: task.project,
      machine: task.machine,
      demo: false,
    });
    f.spool.enqueue(f.taskId, { kind: 'started' });
    f.flush();
    assert.equal(f.pc.store.task(f.taskId)!.status, 'running');
    assert.equal(f.pc.store.task(f.taskId)!.endedAt, null);
    assert.ok(allowedRemoteRequest('POST', `/api/tasks/${f.taskId}/review`));
    assert.equal(allowedRemoteRequest('POST', '/api/tasks/not-an-id/review'), false);
  } finally {
    await f.close();
  }
});

test('a held or misbound review cannot append a decision or replay a different event', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const expectedSeq = f.pc.store.task(f.taskId)!.lastSeq;
  const done = { id: randomUUID(), action: 'done', expectedSeq };
  const event = f.spool.enqueue(f.taskId, { kind: 'review', action: 'done' });
  f.pc.store.ingest('local', [event]);
  await f.spool.deliver('local', async ([e], batchId) => ({
    version: 1,
    code: 'event-identity',
    eventId: e.id,
    taskId: e.taskId,
    seq: e.seq,
    batchId,
  }));
  const request = { ...done, action: 'reopen', expectedSeq: expectedSeq + 1 };
  assert.equal((await f.request(request)).statusCode, 409);
  assert.equal(f.spool.db.prepare('SELECT count(*) n FROM task_reviews').get()?.n, 0);
  assert.equal(f.spool.stats().queued, 1);
  assert.equal(f.pc.store.task(f.taskId)?.status, 'completed');
  assert.ok(f.spool.retry('local', f.taskId, f.spool.holds('local')[0].batchId));
  f.flush();
  assert.equal((await f.request(request)).statusCode, 200);
  f.spool.db
    .prepare("UPDATE task_reviews SET event=json_set(event,'$.taskId',?)")
    .run(randomUUID());
  assert.equal((await f.request(request)).statusCode, 409);
  assert.equal(f.pc.store.task(f.taskId)?.lastSeq, expectedSeq + 2);
});
