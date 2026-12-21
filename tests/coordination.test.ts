import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/server/app.js';
import type { GroupView, MemberInfo, Participant } from '../src/shared/coordination.js';
import type { ExecutionRecord } from '../src/shared/execution.js';
import type { Snapshot, Task } from '../src/shared/events.js';
import { Spool } from '../src/collector/spool.js';

async function until<T>(check: () => T | undefined | null | false, label: string) {
  for (let n = 0; n < 250; n++) {
    const result = check();
    if (result) return result;
    await delay(65);
  }
  assert.fail('Timed out: ' + label);
}
function invoke(helper: string, args: string[], stdin = '', cwd = tmpdir()) {
  return new Promise<any>((res, rej) => {
    const child = spawn(helper, args, { cwd, stdio: 'pipe' });
    let output = '',
      err = '';
    child.stdout.on('data', (b) => (output += b));
    child.stderr.on('data', (b) => (err += b));
    child.on('error', rej);
    child.on('close', (code) => {
      if (code !== 0) rej(Error(err.trim()));
      else {
        try {
          res(JSON.parse(output));
        } catch (e) {
          rej(e);
        }
      }
    });
    child.stdin.end(stdin);
  });
}
async function fixture(capacity: number, count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'coordination-')),
    bin = join(dir, 'bin');
  mkdirSync(bin);
  copyFileSync('tests/fixtures/fake-codex.cjs', join(bin, 'codex'));
  chmodSync(join(bin, 'codex'), 0o700);
  const overrides = {
    PATH: bin + ':' + process.env.PATH,
    CODEX_STATUS_FIXTURE_CWD: dir,
    CODEX_STATUS_FIXTURE_COORD_ROOT: dir,
    CODEX_STATUS_FIXTURE_RPC_LOG: join(dir, 'calls'),
  };
  const prior = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  const token = randomUUID(),
    password = randomUUID();
  const config = {
    mode: 'local' as const,
    dbPath: join(dir, 'service.sqlite'),
    ...(process.env.CODEX_STATUS_HANDOFF_BROWSER === '1'
      ? { webRoot: join(process.cwd(), 'web-dist') }
      : {}),
    viewerPassword: password,
    sessionSecret: randomUUID(),
    collectors: { local: token },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: token,
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
      maxConcurrentRuns: capacity,
    },
  };
  let server = await buildApp(config);
  const port = await server.app.listen({ host: '127.0.0.1', port: 0 });
  config.execution.backendUrl = port;
  const login = await server.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password },
  });
  const headers = { authorization: 'Bearer ' + login.json().session };
  const post = (url: string, payload: object, auth = headers) =>
    server.app.inject({ method: 'POST', url, headers: auth, payload });
  const ids = Array.from({ length: count }, () => randomUUID());
  const cwd = (id: string) => join(dir, id);
  const rec = (id: string) => {
    const row = server.store.db.prepare('SELECT json FROM executions WHERE id=?').get(id);
    return row && (JSON.parse(String(row.json)) as ExecutionRecord);
  };
  const launch = async (thread: string, prompt: string) => {
    const id = randomUUID();
    const res = await post('/api/executions', {
      id,
      mode: 'resume',
      sessionId: thread,
      cwd: cwd(thread),
      prompt,
      model: 'fixture-model',
      reasoningEffort: 'high',
      serviceTier: 'fast',
      bypass: false,
      sandbox: 'read-only',
      skipGitRepoCheck: true,
    });
    assert.equal(res.statusCode, 200, res.body);
    return id;
  };
  const ended = (id: string) =>
    until(() => {
      const r = rec(id);
      return r && !['starting', 'running'].includes(r.status) && r;
    }, 'exit ' + id);
  for (const id of ids) {
    mkdirSync(cwd(id));
    assert.equal((await ended(await launch(id, 'Initial ordinary turn'))).status, 'ended');
  }
  const participants = ids.map((thread, i) => ({
    thread,
    role: i === 0 ? 'coordinator' : i === 1 ? 'worker' : 'integration',
  }));
  const catalog = await server.app.inject({ url: '/api/coordination/candidates', headers });
  assert.equal(catalog.statusCode, 200, catalog.body);
  assert.deepEqual(
    catalog
      .json()
      .candidates.map((c: Participant) => c.thread)
      .sort(),
    [...ids].sort(),
  );
  const beforeEnrollment = server.store.db.prepare('SELECT count(*) n FROM executions').get()!.n;
  const enrollment = await post('/api/coordination/enroll', { participants, exclusive: true });
  assert.equal(enrollment.statusCode, 200, enrollment.body);
  assert.equal(
    server.store.db.prepare('SELECT count(*) n FROM executions').get()!.n,
    beforeEnrollment,
    'enrollment did not launch work',
  );
  const view = enrollment.json<GroupView>();
  assert.ok(view.group);
  const member = (id: string) => view.participants.find((p) => p.thread === id)!;
  const call = (m: MemberInfo, args: string[], stdin = '') => invoke(m.helper, args, stdin);
  const A = member(ids[0]),
    W = member(ids[1]);
  const events = () => server.store.db.prepare('SELECT * FROM coord_messages ORDER BY seq').all();
  const event = (task: string, rev = 1, kind = 'assignment') =>
    events().find((m) => m.task === task && m.revision === rev && m.kind === kind);
  const manage = async (op: string, execution?: string) => {
    const res = await post('/api/coordination/manage', { group: view.group, op, execution });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<GroupView>();
  };
  const control = async (id: string) =>
    until(() => {
      const row = rec(id);
      return row?.status === 'running' && row;
    }, 'active turn ' + id);
  const stop = async (id: string) => {
    assert.equal((await post('/api/executions/' + id + '/stop', {})).statusCode, 200);
    await ended(id);
  };
  return {
    dir,
    port,
    config,
    ids,
    launch,
    rec,
    ended,
    A,
    W,
    member,
    call,
    events,
    event,
    manage,
    post,
    control,
    stop,
    headers,
    view,
    get server() {
      return server;
    },
    restart: async () => {
      await server.app.close();
      server = await buildApp(config);
      await server.app.listen({ host: '127.0.0.1', port: Number(new URL(port).port) });
    },
    close: async () => {
      await manage('pause').catch(() => {});
      const rows = server.store.db
        .prepare(
          "SELECT id FROM executions WHERE json_extract(json,'$.status') IN ('starting','running')",
        )
        .all();
      for (const row of rows) {
        const id = String(row.id);
        await control(id).catch(() => {});
        if (rec(id)?.status === 'running') await stop(id);
      }
      await server.app.close();
      for (const [k, v] of Object.entries(prior)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test(
  'coordinator ETA follows the assigned worker and integration turns, including queued revisions',
  { timeout: 90000 },
  async () => {
    const f = await fixture(2, 3);
    const spool = new Spool(f.config.execution.spoolPath);
    const taskId = (thread: string) => spool.threadClaim(thread)!.task;
    const snapshot = async () => {
      for (let batch = spool.batch(); batch.length; batch = spool.batch()) {
        f.server.store.ingest('local', batch);
        spool.ack(batch.map((e) => e.id));
      }
      const res = await f.server.app.inject({ url: '/api/snapshot', headers: f.headers });
      return res.json<Snapshot>().tasks;
    };
    const coordinator = async () => (await snapshot()).find((t) => t.threadId === f.A.thread)!;
    try {
      const [a, w, i] = f.ids;
      await f.manage('pause');
      spool.enqueue(taskId(w), { kind: 'progress', text: 'Time remaining: 9 hours' });
      await f.call(f.A, ['submit', w, 'FEATURE', '1'], 'WAIT_FOR_STOP feature');
      await f.call(f.A, ['submit', i, 'INTEGRATE', '1'], 'WAIT_FOR_STOP integration');
      const queued = await coordinator();
      assert.equal(queued.reportTiming?.queued, 2);
      assert.equal(queued.reportTiming.earliest, 0);
      const roster = await snapshot();
      assert.deepEqual(
        [a, w, i].map((thread) => roster.find((t) => t.threadId === thread)?.coordination),
        ['coordinator', 'worker', 'integration'].map((role) => ({
          group: f.view.group,
          coordinator: a,
          role,
        })),
      );
      // Fill the dashboard between the coordinator and its older peers. The
      // first group must still fit within the normal 500-task response.
      const filler = {
        ...queued,
        threadId: null,
        coordination: undefined,
        reportTiming: undefined,
      };
      const save = f.server.store.db.prepare(
        'INSERT INTO tasks(id,collector,created,json) VALUES(?,?,?,?)',
      );
      for (let n = 0; n < 500; n++) {
        const id = randomUUID();
        save.run(
          id,
          'history',
          filler.startedAt,
          JSON.stringify({
            ...filler,
            id,
            collectorId: 'history',
            attentionAt: '2090-01-01T00:00:00.000Z',
          }),
        );
      }
      const leadId = taskId(a);
      const original = f.server.store.task(leadId)!;
      const update = f.server.store.db.prepare('UPDATE tasks SET json=? WHERE id=?');
      update.run(JSON.stringify({ ...original, attentionAt: '2091-01-01T00:00:00.000Z' }), leadId);
      f.server.store.changed();
      const truncated = await snapshot();
      assert.equal(truncated.length, 500);
      assert.equal(truncated.filter((t) => t.coordination?.group === f.view.group).length, 3);
      f.server.store.db.prepare("DELETE FROM tasks WHERE collector='history'").run();
      update.run(JSON.stringify(original), leadId);
      f.server.store.changed();
      await f.manage('resume');
      for (const name of ['FEATURE', 'INTEGRATE']) {
        await until(() => {
          const execution = f.event(name)?.execution;
          return execution && f.rec(String(execution))?.turnStarted;
        }, name + ' active');
      }
      assert.equal(
        (await coordinator()).reportTiming?.missing,
        2,
        'previous turn estimate is cleared',
      );
      const stamp = Date.now();
      const progress = (thread: string, value: string) =>
        spool.enqueue(
          taskId(thread),
          { kind: 'progress', text: 'Time remaining: ' + value },
          new Date(stamp).toISOString(),
        );
      progress(w, 'about 5–10 minutes');
      progress(i, 'roughly 8–15 minutes, depending on checks');
      const live = (await coordinator()).reportTiming!;
      assert.deepEqual(live, {
        pending: 2,
        queued: 0,
        missing: 0,
        blocked: 0,
        earliest: stamp + 8 * 60000,
        latest: stamp + 15 * 60000,
        firstExpiry: stamp + 10 * 60000,
      });
      // Cache invalidation also works on a single task read, outside a snapshot.
      const detail = await f.server.app.inject({
        url: '/api/tasks/' + taskId(a),
        headers: f.headers,
      });
      assert.deepEqual(detail.json<Task>().reportTiming, live);
      await f.manage('pause');
      assert.deepEqual(
        (await coordinator()).reportTiming,
        live,
        'pause leaves active estimates intact',
      );
      await f.call(f.A, ['submit', w, 'FEATURE', '2'], 'queued follow-up');
      assert.equal((await coordinator()).reportTiming?.queued, 1);
      await f.call(f.A, ['cancel', 'FEATURE', '2']);
      progress(w, 'unknown — next checkpoint in 1 min');
      assert.equal((await coordinator()).reportTiming?.missing, 1);
      spool.enqueue(taskId(i), { kind: 'input', text: 'Choose a configuration' });
      const incomplete = (await coordinator()).reportTiming!;
      assert.equal(incomplete.blocked, 1);
      assert.equal(incomplete.missing, 1);
      await f.call(
        f.W,
        ['report', 'FEATURE', '1'],
        JSON.stringify({
          status: 'result',
          behavior: 'fixture report',
          branch: 'none',
          worktree: 'none',
          commit: null,
          tests: 'fixture',
          evidence: 'fixture',
          dependencies: 'none',
          blockers: 'none',
        }),
      );
      const returned = await coordinator();
      assert.equal(
        returned.status,
        'waiting_for_workers',
        'superseded routine report stays in history',
      );
      assert.equal(returned.reportTiming?.pending, 1);
      assert.equal(returned.reportTiming?.missing, 0);
      await f.manage('revoke');
      assert.ok((await snapshot()).every((t) => !t.coordination && !t.reportTiming));
    } finally {
      await f.close();
      spool.close();
    }
  },
);

test(
  'upgrade an enrolled service, isolate two groups and publish coordinator waits through the task API',
  { timeout: 90000 },
  async () => {
    const f = await fixture(1, 2);
    const spool = new Spool(f.config.execution.spoolPath);
    const sync = () => {
      for (let batch = spool.batch(); batch.length; batch = spool.batch()) {
        f.server.store.ingest('local', batch);
        spool.ack(batch.map((e) => e.id));
      }
    };
    const get = async <T>(url: string) => {
      const res = await f.server.app.inject({ url, headers: f.headers });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<T>();
    };
    const task = (thread: string) => get<Task>('/api/tasks/' + spool.threadClaim(thread)!.task);
    const snapshot = (token = '') =>
      get<Snapshot>('/api/snapshot' + (token ? '?tasksSince=' + token : ''));
    const enroll = (participants: Participant[], group?: string) =>
      f.post('/api/coordination/enroll', { group, participants, exclusive: true });
    try {
      sync();
      await f.manage('pause');
      assert.equal((await task(f.A.thread)).status, 'review');
      const baseline = await snapshot();
      assert.equal((await snapshot(baseline.taskToken)).tasks, undefined);
      await f.call(f.A, ['submit', f.W.thread, 'SHARED', '1'], 'FIXTURE_REPORT');
      assert.equal((await task(f.A.thread)).status, 'waiting_for_workers');
      assert.equal((await task(f.W.thread)).status, 'review');
      let delta = await snapshot(baseline.taskToken);
      const aTask = delta.tasks.find((t) => t.threadId === f.A.thread)!;
      assert.equal(aTask.status, 'waiting_for_workers');
      assert.match(aTask.stage, /paused/);
      assert.equal(
        (
          await f.post('/api/tasks/' + aTask.id + '/review', {
            id: randomUUID(),
            expectedSeq: aTask.lastSeq,
            action: 'done',
          })
        ).statusCode,
        409,
      );
      f.server.store.db.exec(
        'ALTER TABLE coord_messages DROP COLUMN enqueued; ALTER TABLE coord_messages DROP COLUMN reporting; DROP TABLE coord_creations; DROP TABLE coord_setup_attempts; DROP INDEX coord_active_member; CREATE UNIQUE INDEX coord_active ON coord_groups(active) WHERE active=1;',
      );
      await f.restart();
      assert.equal((await f.call(f.A, ['inspect'])).paused, true);
      assert.equal((await task(f.A.thread)).status, 'waiting_for_workers');
      const names = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of names) {
        mkdirSync(join(f.dir, id));
        await f.ended(await f.launch(id, 'Prepare second group'));
      }
      sync();
      const people: Participant[] = names.slice(0, 2).map((thread, i) => ({
        thread,
        role: i ? 'worker' : 'coordinator',
      }));
      const res = await enroll(people);
      assert.equal(res.statusCode, 200, res.body);
      const second = res.json<GroupView>(),
        [a, w] = second.participants;
      assert.notEqual(second.group, f.view.group);
      const choices = await get<{ candidates: { thread: string }[] }>(
        '/api/coordination/candidates?available=1',
      );
      assert.deepEqual(
        choices.candidates.map((c) => c.thread),
        [names[2]],
      );
      const attempts = await Promise.all(
        [f.view.group!, second.group!].map((group) =>
          enroll([{ thread: names[2], role: 'integration' }], group),
        ),
      );
      assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [200, 409]);
      const winner = attempts.find((r) => r.statusCode === 200)!.json<GroupView>();
      const integration = winner.participants.find((p) => p.thread === names[2])!;
      assert.equal((await f.call(integration, ['inspect'])).group, winner.group);
      assert.equal((await get<GroupView>('/api/coordination')).group, null);
      assert.equal(
        (await get<GroupView>('/api/coordination?thread=' + w.thread)).group,
        second.group,
      );
      assert.equal(
        (await get<GroupView>('/api/coordination?group=' + f.view.group)).group,
        f.view.group,
      );
      assert.equal((await get<GroupView>('/api/coordination?group=new')).groups?.length, 2);
      assert.equal(
        (await enroll([{ thread: f.W.thread, role: 'worker' }], second.group!)).statusCode,
        409,
      );
      assert.equal((await enroll([{ thread: f.A.thread, role: 'coordinator' }])).statusCode, 409);
      assert.equal((await f.call(a, ['inspect'])).groups, undefined);
      await assert.rejects(
        f.call(a, ['submit', f.W.thread, 'FOREIGN', '1'], 'test'),
        /not enrolled/,
      );
      await f.call(a, ['submit', w.thread, 'SHARED', '1'], 'WAIT_FOR_STOP');
      const worker = await until(
        () =>
          f
            .events()
            .find(
              (m) =>
                m.gid === second.group &&
                m.kind === 'assignment' &&
                m.execution &&
                f.rec(String(m.execution))?.turnStarted,
            ),
        'second worker running',
      );
      assert.equal((await task(a.thread)).status, 'waiting_for_workers');
      assert.equal((await f.call(f.A, ['history'])).messages[0].state, 'queued');
      await f.post('/api/coordination/manage', { group: second.group, op: 'pause' });
      await f.call(
        w,
        ['report', 'SHARED', '1'],
        JSON.stringify({
          status: 'result',
          behavior: 'Checked',
          branch: 'none',
          worktree: 'none',
          commit: null,
          tests: 'fixture',
          evidence: 'fixture',
          dependencies: 'none',
          blockers: 'none',
        }),
      );
      assert.equal((await task(a.thread)).status, 'worker_update_queued');
      assert.equal((await task(f.A.thread)).status, 'waiting_for_workers');
      assert.equal((await f.call(f.A, ['reports'])).messages.length, 0);
      await f.manage('resume');
      assert.equal(
        f.events().find((m) => m.gid === f.view.group && m.kind === 'assignment')?.state,
        'queued',
      );
      await f.stop(String(worker.execution));
      await until(
        () =>
          f
            .events()
            .some((m) => m.gid === f.view.group && m.kind === 'report' && m.state === 'ended'),
        'first coordinator receives its own report',
      );
      sync();
      assert.equal((await task(f.A.thread)).status, 'review');
      assert.equal((await task(a.thread)).status, 'worker_update_queued');
      await f.restart();
      assert.equal((await f.call(w, ['inspect'])).group, second.group);
      await f.post('/api/coordination/manage', { group: second.group, op: 'resume' });
      await until(
        () =>
          f
            .events()
            .some((m) => m.gid === second.group && m.kind === 'outcome' && m.state === 'ended'),
        'second coordinator receives failure and report',
      );
      sync();
      assert.equal((await task(a.thread)).status, 'review');
      assert.ok(
        (await f.call(f.A, ['reports'])).messages.every(
          (m: { recipient: string }) => m.recipient === f.A.thread,
        ),
      );
      await f.post('/api/coordination/manage', { group: second.group, op: 'revoke' });
      assert.equal((await f.call(f.A, ['inspect'])).group, f.view.group);
      assert.equal((await get<GroupView>('/api/coordination')).groups?.length, 1);
      await f.manage('pause');
      await f.call(f.A, ['submit', f.W.thread, 'CANCEL', '1'], 'wait');
      delta = await snapshot();
      await f.call(f.A, ['cancel', 'CANCEL', '1']);
      assert.equal(
        (await snapshot(delta.taskToken)).tasks.find((t) => t.id === aTask.id)?.status,
        'review',
      );
    } finally {
      spool.close();
      await f.close();
    }
  },
);

test('start with a coordinator and extend that same group across retries and restarts', async () => {
  const f = await fixture(1, 3);
  try {
    await f.manage('revoke');
    const participants: Participant[] = f.ids.map((thread, i) => ({
      thread,
      role: (['coordinator', 'worker', 'integration'] as const)[i],
    }));
    const enroll = (members: typeof participants, group?: string) =>
      f.post('/api/coordination/enroll', { group, participants: members, exclusive: true });
    const count = () => f.server.store.db.prepare('SELECT COUNT(*) AS n FROM executions').get()!.n;
    const before = count();
    const first = await enroll([participants[0]]);
    assert.equal(first.statusCode, 200, first.body);
    const solo = first.json<GroupView>(),
      group = solo.group!;
    assert.ok(group);
    assert.equal(solo.participants.length, 1);
    const a = solo.participants[0],
      accessFile = join(a.helper, '../access.json');
    const capability = readFileSync(accessFile, 'utf8');
    await assert.rejects(f.call(a, ['submit', f.ids[1], 'LATER', '1'], 'wait'), /not enrolled/);
    await f.restart();
    assert.equal((await f.call(a, ['inspect'])).group, group);
    const limited = await f.post(
      '/api/coordination/enroll',
      { group, participants: [participants[1]], exclusive: true },
      { authorization: 'Bearer ' + JSON.parse(capability).token },
    );
    assert.ok([401, 403].includes(limited.statusCode));
    assert.equal((await enroll([participants[1]], f.view.group!)).statusCode, 409);
    assert.equal((await enroll([participants[0]], group)).statusCode, 400);
    assert.equal((await enroll([{ thread: a.thread, role: 'worker' }], group)).statusCode, 409);
    const tooMany = Array.from({ length: 32 }, (): Participant => ({
      thread: randomUUID(),
      role: 'worker',
    }));
    assert.match((await enroll(tooMany, group)).body, /32 participants/);
    assert.equal(
      (await enroll([participants[1], { thread: randomUUID(), role: 'worker' }], group)).statusCode,
      409,
    );
    assert.equal((await f.call(a, ['inspect'])).participants.length, 1);
    assert.equal(
      (await f.post('/api/coordination/manage', { group, op: 'pause' })).statusCode,
      200,
    );
    const retries = await Promise.all([
      enroll([participants[1]], group),
      enroll([participants[1]], group),
    ]);
    for (const r of retries) {
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json<GroupView>().participants.length, 2);
    }
    const worker = retries[0].json<GroupView>().participants[1];
    const workerAccess = readFileSync(join(worker.helper, '../access.json'), 'utf8');
    const queued = await f.call(a, ['submit', worker.thread, 'LATER', '1'], 'wait');
    const extended = await enroll(participants.slice(1), group);
    assert.equal(extended.statusCode, 200, extended.body);
    const final = extended.json<GroupView>();
    assert.equal(final.group, group);
    assert.equal(final.coordinator, a.thread);
    assert.equal(final.paused, true);
    assert.equal(final.messages[0].seq, queued.seq);
    assert.equal(final.messages[0].state, 'queued');
    assert.deepEqual(
      final.participants.map(({ thread, role }) => ({ thread, role })),
      participants,
    );
    assert.equal(readFileSync(accessFile, 'utf8'), capability);
    assert.equal(readFileSync(join(worker.helper, '../access.json'), 'utf8'), workerAccess);
    assert.equal((await f.call(worker, ['inspect'])).participants.length, 1);
    assert.equal(count(), before);
    await f.restart();
    assert.equal((await f.call(a, ['inspect'])).participants.length, 3);
  } finally {
    await f.close();
  }
});

test(
  'one slot: real helper receipts and worker claims wake the same A without a browser',
  { timeout: 60000 },
  async () => {
    const f = await fixture(1, 2);
    try {
      const cap = JSON.parse(readFileSync(join(f.A.helper, '../access.json'), 'utf8'));
      assert.equal(statSync(join(f.A.helper, '../access.json')).mode & 0o777, 0o600);
      assert.ok(!JSON.stringify(f.view).includes(cap.token));
      const limited = { authorization: 'Bearer ' + cap.token };
      assert.equal((await f.post('/api/executions', {}, limited)).statusCode, 401);
      for (const auth of [
        { authorization: '' },
        f.headers,
        { authorization: 'Bearer ' + f.config.execution.collectorToken },
      ])
        assert.equal(
          (await f.post('/api/coordination/agent', { op: 'inspect' }, auth)).statusCode,
          401,
        );
      await assert.rejects(
        f.call(f.W, ['submit', f.A.thread, 'BAD', '1'], 'test'),
        /Coordinator access/,
      );
      await assert.rejects(
        f.call(f.A, ['submit', randomUUID(), 'BAD', '1'], 'test'),
        /not enrolled/,
      );
      assert.equal(
        (await f.post('/api/coordination/agent', { op: 'inspect', sender: f.W.thread }, limited))
          .statusCode,
        400,
      );
      await f.ended(await f.launch(f.A.thread, 'FIXTURE_DISPATCH ' + f.W.thread));
      const complete = await until(
        () => f.event('ONE', 1, 'report')?.state === 'ended' && f.event('ONE'),
        'worker and coordinator finish',
      );
      assert.equal(complete.state, 'ended');
      assert.equal(complete.accepted, 0);
      const report = f.event('ONE', 1, 'report')!;
      assert.equal(report.sender, f.W.thread);
      assert.equal(report.recipient, f.A.thread);
      assert.equal(JSON.parse(String(report.payload)).status, 'ready');
      const input = JSON.parse(String(complete.launch));
      assert.deepEqual(
        [
          input.sessionId,
          input.mode,
          input.cwd,
          input.bypass,
          input.sandbox,
          input.reasoningEffort,
          input.serviceTier,
          input.model,
        ],
        [
          f.W.thread,
          'resume',
          f.W.profile.cwd,
          false,
          'read-only',
          'high',
          'fast',
          'fixture-model',
        ],
      );
      assert.equal((await f.call(f.A, ['accept', 'ONE', '1'])).accepted, 1);
      const retry = await f.call(f.A, ['submit', f.W.thread, 'ONE', '1'], 'FIXTURE_REPORT');
      assert.equal(retry.seq, complete.seq);
      const retryReport = await f.call(f.W, ['report', 'ONE', '1'], String(report.payload));
      assert.equal(retryReport.seq, report.seq);
      assert.equal((await f.call(f.A, ['reports'])).messages.length, 1);
      assert.equal((await f.call(f.A, ['reports', String(report.seq)])).messages.length, 0);
      const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.ok(!calls.some((c) => c.method === 'thread/start'));
      assert.ok(
        calls
          .filter((c) => c.method === 'thread/resume')
          .every((c) => f.ids.includes(c.params.threadId)),
      );
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'turn/start' &&
            c.params.threadId === f.A.thread &&
            c.params.input[0].text.includes('Fixture work'),
        ),
      );
      assert.ok(!JSON.stringify(calls).includes(cap.token));
      await delay(1600);
      assert.equal(f.events().length, 2, 'coordinator completion did not route a reply');
      await f.manage('revoke');
      assert.equal(
        (await f.post('/api/coordination/agent', { op: 'inspect' }, limited)).statusCode,
        401,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'busy recipients, independent capacity, FIFO, explicit steering, pause, stale revisions and missing reports',
  { timeout: 65000 },
  async () => {
    const f = await fixture(3, 3);
    try {
      const I = f.member(f.ids[2]);
      const aRun = await f.launch(f.A.thread, 'WAIT_FOR_STOP A'),
        wRun = await f.launch(f.W.thread, 'WAIT_FOR_STOP W');
      await f.control(wRun);
      await f.control(aRun);
      await f.manage('pause');
      for (const rev of ['1', '2'])
        await f.call(f.A, ['submit', f.W.thread, 'FIFO', rev], 'WAIT_FOR_STOP ' + rev);
      await f.call(f.A, ['submit', I.thread, 'OTHER', '1'], 'FIXTURE_REPORT_FAIL');
      await f.call(f.A, ['submit', I.thread, 'CANCEL', '1'], 'obsolete');
      assert.equal((await f.call(f.A, ['cancel', 'CANCEL', '1'])).state, 'cancelled');
      await delay(1000);
      assert.equal(f.event('OTHER')?.execution, null);
      await f.manage('resume');
      await until(
        () => f.event('OTHER')?.state === 'failed',
        'other worker failed after its report',
      );
      assert.equal(JSON.parse(String(f.event('OTHER', 1, 'outcome')?.payload)).report, 'received');
      assert.equal(f.event('OTHER', 1, 'report')?.state, 'queued', 'A still busy');
      assert.equal(f.event('FIFO')?.execution, null);
      const turn = (await f.call(f.A, ['inspect'])).participants.find(
        (p: MemberInfo) => p.thread === f.W.thread,
      ).control;
      const steer = ['steer', f.W.thread, wRun, turn.turn, randomUUID()];
      assert.equal((await f.call(f.A, steer, 'intentional correction')).state, 'acknowledged');
      assert.equal((await f.call(f.A, steer, 'intentional correction')).state, 'acknowledged');
      await assert.rejects(
        f.call(f.A, ['steer', f.W.thread, wRun, randomUUID(), randomUUID()], 'stale'),
        /no longer current/,
      );
      await f.stop(wRun);
      const first = await until(
        () => f.event('FIFO')?.state === 'running' && f.event('FIFO'),
        'first queued run',
      );
      assert.equal(f.event('FIFO', 2)?.execution, null);
      await assert.rejects(f.call(f.A, ['cancel', 'FIFO', '1']), /undispatched/);
      const ready = {
        status: 'ready',
        behavior: 'Old revision',
        branch: 'none',
        worktree: 'none',
        commit: null,
        tests: 'none',
        evidence: 'none',
        dependencies: 'none',
        blockers: 'none',
      };
      await assert.rejects(
        f.call(I, ['report', 'FIFO', '1'], JSON.stringify(ready)),
        /another participant/,
      );
      assert.equal(
        (await f.call(f.W, ['report', 'FIFO', '1'], JSON.stringify(ready))).superseded,
        true,
      );
      await assert.rejects(f.call(f.A, ['accept', 'FIFO', '1']), /current revision/);
      await f.stop(String(first.execution));
      const second = await until(
        () => f.event('FIFO', 2)?.state === 'running' && f.event('FIFO', 2),
        'second queued run',
      );
      assert.equal(f.event('FIFO')?.state, 'stopped');
      assert.notEqual(first.execution, second.execution);
      await f.stop(String(second.execution));
      await f.call(f.A, ['submit', I.thread, 'MISSING', '1'], 'A run without a report');
      await until(() => f.event('MISSING', 1, 'outcome'), 'missing report notice');
      assert.deepEqual(
        [
          f.event('MISSING')?.state,
          JSON.parse(String(f.event('MISSING', 1, 'outcome')?.payload)).report,
        ],
        ['ended', 'missing'],
      );
      await f.stop(aRun);
      await until(
        () =>
          f
            .events()
            .filter((m) => m.recipient === f.A.thread)
            .every((m) => ['ended', 'coalesced'].includes(String(m.state))),
        'A drains return events',
      );
      const returns = f.events().filter((m) => m.recipient === f.A.thread);
      assert.ok(new Set(returns.map((m) => m.execution)).size < returns.length, 'batched returns');
      const rpc = readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.deepEqual(
        rpc.filter((c) => c.method === 'turn/steer').map((c) => c.params.expectedTurnId),
        [turn.turn],
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'restart reconciles persisted intents, holds unknown work and deduplicates terminal notices',
  { timeout: 60000 },
  async () => {
    const f = await fixture(2, 2);
    try {
      await f.manage('pause');
      await f.call(f.A, ['submit', f.W.thread, 'CRASH', '1'], 'Interrupted work');
      await f.call(f.A, ['submit', f.W.thread, 'NEXT', '1'], 'Prepared but undispatched work');
      const ids = [randomUUID(), randomUUID()];
      const inputs = ['CRASH', 'NEXT'].map((task, i) =>
        JSON.stringify({
          ...f.W.profile,
          mode: 'resume',
          sessionId: f.W.thread,
          id: ids[i],
          prompt: 'Exact persisted input for ' + task,
        }),
      );
      for (let i = 0; i < 2; i++)
        f.server.store.db
          .prepare('UPDATE coord_messages SET execution=?,launch=? WHERE seq=?')
          .run(ids[i], inputs[i], f.event(i ? 'NEXT' : 'CRASH')!.seq);
      f.server.store.db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
        ids[0],
        createHash('sha256').update(inputs[0]).digest('hex'),
        JSON.stringify({
          id: ids[0],
          mode: 'resume',
          sessionId: f.W.thread,
          status: 'running',
          taskId: null,
          createdAt: new Date().toISOString(),
          exitCode: null,
          turnStarted: true,
        }),
      );
      await f.restart();
      await until(
        () => f.event('CRASH')?.state === 'unknown',
        'uncertain launch held across restart',
      );
      assert.equal((await f.call(f.A, ['inspect'])).paused, true);
      await f.manage('resume');
      await until(
        () => f.event('CRASH', 1, 'outcome')?.state === 'ended',
        'A receives unknown notice',
      );
      assert.equal(f.event('NEXT')?.state, 'queued');
      assert.equal(f.rec(ids[1]), undefined);
      assert.equal(f.event('CRASH')?.execution, ids[0]);
      await f.restart();
      assert.equal(f.events().filter((m) => m.kind === 'outcome' && m.task === 'CRASH').length, 1);
      await f.manage('release', ids[0]);
      await until(() => f.event('NEXT')?.state === 'ended', 'safe persisted reservation retried');
      assert.equal(f.event('NEXT')?.launch, inputs[1]);
      assert.equal(f.event('NEXT')?.execution, ids[1]);
      assert.equal(f.rec(ids[0])?.status, 'unknown');
      const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(
        calls.filter(
          (c) =>
            c.method === 'turn/start' &&
            c.params.input[0].text.includes('Exact persisted input for CRASH'),
        ).length,
        0,
      );
      assert.equal(
        calls.filter(
          (c) =>
            c.method === 'turn/start' &&
            c.params.input[0].text.includes('Exact persisted input for NEXT'),
        ).length,
        1,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'standalone collector ownership and a failing sandbox probe withhold work',
  { timeout: 55000 },
  async () => {
    const f = await fixture(2, 2);
    const spool = new Spool(f.config.execution.spoolPath);
    try {
      const claim = spool.threadClaim(f.W.thread)!;
      // An ordinary independently launched collector has a live spool claim, with no execution control.
      spool.attach(f.W.thread, {
        kind: 'created',
        title: 'standalone',
        machine: 'fixture',
        project: 'fixture',
        objective: 'fixture',
        demo: false,
      });
      await f.call(f.A, ['submit', f.W.thread, 'CHECK', '1'], 'This must never become a turn');
      await delay(1700);
      assert.equal(f.event('CHECK')?.execution, null);
      writeFileSync(join(f.dir, 'deny-probe'), '');
      spool.finish(claim.task);
      await until(
        () => f.event('CHECK')?.state === 'needs-setup',
        'permission check blocked dispatch',
      );
      const result = f.event('CHECK')!;
      assert.match(String(result.detail), /selected Codex permissions/);
      assert.equal(f.rec(String(result.execution))?.turnStarted, false);
      assert.ok(f.event('CHECK', 1, 'outcome'));
      assert.equal(f.event('CHECK', 1, 'report'), undefined);
      await until(
        () => f.event('CHECK', 1, 'outcome')?.state === 'needs-setup',
        'A delivery also held',
      );
      const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.ok(
        calls
          .filter((c) => c.method === 'command/exec')
          .every((c) => c.params.sandboxPolicy.type === 'readOnly'),
      );
      assert.ok(
        !calls.some(
          (c) =>
            c.method === 'turn/start' &&
            c.params.input[0].text.includes('This must never become a turn'),
        ),
      );
      assert.equal(f.events().length, 2, 'failed wake did not create another wake');
    } finally {
      spool.close();
      await f.close();
    }
  },
);

test('economy sample for a six-report burst', async () => {
  const f = await fixture(1, 2);
  try {
    await f.manage('pause');
    const body = 'x'.repeat(10000);
    const receipt = await f.call(f.A, ['submit', f.W.thread, 'LONG', '1'], body);
    await f.call(f.A, ['cancel', 'LONG', '1']);
    const inspect = await f.call(f.A, ['inspect']);
    const insert = f.server.store.db.prepare(
      "INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload) VALUES(?,?,'report',?,1,?,?,?,?)",
    );
    for (let i = 0; i < 6; i++) {
      const task = 'BURST' + i;
      await f.call(f.A, ['submit', f.W.thread, task, '1'], 'Check');
      await f.call(f.A, ['cancel', task, '1']);
      insert.run(
        f.view.group!,
        'sample' + i,
        task,
        f.W.thread,
        f.A.thread,
        f.A.thread,
        JSON.stringify({
          status: 'result',
          behavior: 'Checked fixture',
          branch: 'none',
          worktree: 'fixture',
          commit: null,
          tests: 'pass',
          evidence: 'log',
          dependencies: 'none',
          blockers: 'none',
        }),
      );
    }
    await f.manage('resume');
    await until(
      () =>
        f
          .events()
          .filter((m) => m.kind === 'report')
          .every((m) => m.state === 'ended'),
      'burst delivered',
    );
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter(
        (c) =>
          c.method === 'turn/start' &&
          c.params.threadId === f.A.thread &&
          !c.params.input[0].text.startsWith('Initial ordinary turn'),
      );
    assert.equal(calls.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(inspect)) < 4096);
    assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 512);
    assert.equal((await f.call(f.A, ['detail', String(receipt.seq)])).payload, body);
    assert.ok(!calls[0].params.input[0].text.includes('codex_status_plan'));
    assert.ok(Buffer.byteLength(calls[0].params.input[0].text) < 4096);
    const reports = (await f.call(f.A, ['reports', 'after', String(receipt.seq)])).messages;
    assert.equal(reports.length, 6);
    assert.equal(
      (await f.call(f.A, ['reports', 'after', String(reports[3].seq)])).messages.length,
      2,
    );
    console.log(
      'Economy sample',
      JSON.stringify({
        reviewTurns: calls.length,
        promptBytes: calls.map((c) => Buffer.byteLength(c.params.input[0].text)),
        receiptBytes: Buffer.byteLength(JSON.stringify(receipt)),
        inspectBytes: Buffer.byteLength(JSON.stringify(inspect)),
        assistantResponseBytes: calls.length * Buffer.byteLength('Fixture response'),
      }),
    );
  } finally {
    await f.close();
  }
});

function approve(f: Awaited<ReturnType<typeof fixture>>, sandbox = 'read-only') {
  writeFileSync(
    f.config.execution.spoolPath + '.creation-profiles.json',
    JSON.stringify({
      [f.view.group!]: {
        selected: {
          role: 'worker',
          root: f.dir,
          model: 'fixture-model',
          reasoningEffort: 'high',
          serviceTier: 'fast',
          sandbox,
          bypass: false,
          skipGitRepoCheck: sandbox === 'read-only',
        },
      },
    }),
  );
}
test('create-and-assign retains the real identity and gates first work on enrollment', async () => {
  const f = await fixture(1, 2);
  try {
    approve(f);
    const args = [
      'create',
      'req',
      'worker',
      'New worker',
      f.dir,
      'selected',
      'FIRST',
      '1',
      'routine',
    ];
    const running = await f.launch(f.A.thread, 'WAIT_FOR_STOP');
    await f.control(running);
    const r = await f.call(f.A, args, 'FIXTURE_REPORT');
    assert.equal(r.thread, null);
    assert.equal(r.state, 'queued');
    assert.deepEqual(await f.call(f.A, args, 'FIXTURE_REPORT'), r);
    await assert.rejects(f.call(f.A, args, 'changed'), /different input/);
    await assert.rejects(f.call(f.W, args, 'FIXTURE_REPORT'), /Coordinator access/);
    await assert.rejects(
      f.call(f.A, ['create', 'other', ...args.slice(2)], 'FIXTURE_REPORT'),
      /reserved/,
    );
    await assert.rejects(
      f.call(f.A, ['create', 'bad', 'integration', 'New', f.dir, 'selected', 'X', '1'], 'work'),
      /approved profile/,
    );
    await assert.rejects(
      f.call(f.A, ['create', 'bad', 'worker', 'New', '/tmp', 'selected', 'X', '1'], 'work'),
      /approved physical root/,
    );
    await f.manage('pause');
    await f.stop(running);
    await delay(1100);
    assert.equal((await f.call(f.A, ['creation', 'req'])).thread, null);
    await f.restart();
    await f.manage('resume');
    await until(
      () => f.event('FIRST', 1, 'report')?.state === 'ended',
      'created worker result reviewed',
    );
    const result = await f.call(f.A, ['creation', 'req']);
    assert.equal(result.state, 'ended');
    assert.ok(result.thread);
    assert.equal(result.execution, r.execution);
    assert.equal(f.rec(r.execution)?.sessionId, result.thread);
    assert.equal(f.rec(r.execution)?.usage?.counters.totalTokens, 50);
    assert.equal((await f.call(f.A, args, 'FIXTURE_REPORT')).thread, result.thread);
    assert.equal(
      (await f.call(f.A, ['submit', result.thread, 'FIRST', '1', 'routine'], 'FIXTURE_REPORT')).seq,
      r.seq,
    );
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
    const turns = calls.filter(
      (c) => c.method === 'turn/start' && c.params.threadId === result.thread,
    );
    assert.equal(turns.length, 1);
    assert.match(turns[0].params.input[0].text, /^FIXTURE_REPORT/);
    assert.doesNotMatch(turns[0].params.input[0].text, /codex_status_plan/);
    const dashboard = (
      await f.server.app.inject({ url: '/api/coordination', headers: f.headers })
    ).json<GroupView>();
    assert.equal(
      dashboard.participants.find((p) => p.thread === result.thread)?.profile.model,
      'fixture-model',
    );
    assert.equal(
      dashboard.recentUsage?.reduce((n, r) => n + r.wakeups, 0),
      1,
    );
  } finally {
    await f.close();
  }
});

test('failed probe withholds inference, repair uses the same native allocation and reservation', async () => {
  const f = await fixture(1, 1);
  try {
    approve(f);
    writeFileSync(join(f.dir, 'deny-probe'), '');
    const initial = await f.call(
      f.A,
      ['create', 'fix', 'worker', 'Probe', f.dir, 'selected', 'REPAIR', '1'],
      'FIXTURE_REPORT',
    );
    await until(() => f.event('REPAIR')?.state === 'needs-setup', 'worker probe withheld');
    const held = await f.call(f.A, ['creation', 'fix']);
    assert.ok(held.thread);
    assert.equal(f.rec(initial.execution)?.turnStarted, false);
    writeFileSync(join(f.dir, 'unavailable-' + held.thread), '');
    await f.call(f.A, ['repair', 'fix']);
    await until(() => f.event('REPAIR')?.state === 'unavailable', 'empty thread unavailable');
    rmSync(join(f.dir, 'unavailable-' + held.thread));
    rmSync(join(f.dir, 'deny-probe'));
    await f.call(f.A, ['repair', 'fix']);
    await until(
      () => f.event('REPAIR', 1, 'report')?.state === 'ended',
      'repaired exact native worker',
    );
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.equal(
      calls.filter((c) => c.method === 'turn/start' && c.params.threadId === held.thread).length,
      1,
    );
    assert.equal((await f.call(f.A, ['creation', 'fix'])).execution, initial.execution);
    const archive = await f.call(f.A, ['attempts', 'fix']);
    assert.equal(archive.attempts.length, 2);
    assert.ok(
      archive.attempts.every(
        (a: any) => a.execution.id === initial.execution && !a.execution.turnStarted,
      ),
    );
    assert.equal(
      (await f.call(f.A, ['attempts', 'fix', String(archive.cursor)])).attempts.length,
      0,
    );
  } finally {
    await f.close();
  }
});

test('explicit compaction waits for idle and confirms the matching native completion without a review', async () => {
  const f = await fixture(2, 2);
  try {
    const run = await f.launch(f.W.thread, 'WAIT_FOR_STOP');
    await f.control(run);
    writeFileSync(
      join(f.dir, f.W.thread, 'fixture-session.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              output_tokens: 20,
              cached_input_tokens: 50,
              reasoning_output_tokens: 5,
              total_tokens: 120,
            },
          },
        },
      }) + '\n',
    );
    const args = ['compact', f.W.thread, 'boundary'];
    await assert.rejects(f.call(f.W, args), /Coordinator access/);
    await assert.rejects(f.call(f.A, ['compact', randomUUID(), 'other']), /not enrolled/);
    const r = await f.call(f.A, args);
    assert.equal((await f.call(f.A, args)).seq, r.seq);
    await delay(1000);
    assert.equal(f.event('boundary', 1, 'compaction')?.execution, null);
    await f.stop(run);
    await until(
      () => f.event('boundary', 1, 'compaction')?.state === 'ended',
      'native compact completed',
    );
    const measured = f.rec(String(f.event('boundary', 1, 'compaction')?.execution))?.usage;
    assert.deepEqual(measured?.counters, {
      inputTokens: 8,
      outputTokens: 4,
      cachedInputTokens: 2,
      reasoningOutputTokens: 1,
      totalTokens: 12,
    });
    writeFileSync(join(f.dir, f.A.thread, 'unconfirmed-compaction'), '');
    await f.call(f.A, ['compact', f.A.thread, 'unconfirmed']);
    await until(
      () => f.event('unconfirmed', 1, 'compaction')?.state === 'unknown',
      'nonmatching native evidence',
    );
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.filter((c) => c.method === 'thread/compact/start').length, 2);
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 3);
    assert.equal(f.events().length, 2);
  } finally {
    await f.close();
  }
});

test('physical writable ownership covers aliases and nested folders while linked worktrees stay independent', async () => {
  const f = await fixture(1, 1);
  try {
    const { execFileSync } = await import('node:child_process');
    const { symlinkSync } = await import('node:fs');
    approve(f, 'workspace-write');
    await f.manage('pause');
    const repo = join(f.dir, 'repo'),
      link = join(f.dir, 'alias'),
      sub = join(repo, 'sub'),
      other = join(repo, 'linked');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'initial',
    ]);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', other, 'HEAD'], {
      stdio: 'ignore',
    });
    mkdirSync(sub);
    symlinkSync(sub, link);
    const create = (key: string, cwd: string) =>
      f.call(f.A, ['create', key, 'worker', 'Writer', cwd, 'selected', key, '1'], 'FIXTURE_REPORT');
    const r = await create('original', link);
    assert.equal((await create('original', sub)).seq, r.seq);
    await assert.rejects(create('overlap', repo), /managed writer/);
    const linked = await create('linked', other);
    await assert.rejects(create('outside', f.dir), /Git worktree/);
    assert.equal(
      (
        await f.post('/api/executions', {
          id: randomUUID(),
          mode: 'new',
          cwd: repo,
          prompt: 'refuse conflict',
        })
      ).statusCode,
      409,
    );
    await f.call(f.A, ['cancel', 'linked', '1']);
    assert.equal((await f.call(f.A, ['creation', 'linked'])).state, 'cancelled');
    await f.manage('resume');
    await until(
      () => f.event('original', 1, 'report')?.state === 'ended',
      'managed writer reports',
    );
    const w = (await f.call(f.A, ['creation', 'original'])).thread;
    await f.call(f.A, ['submit', w, 'NEXT', '1'], 'FIXTURE_REPORT');
    await until(
      () => f.event('NEXT', 1, 'report')?.state === 'ended',
      'managed writer can resume its own worktree',
    );
    assert.equal(f.rec(linked.execution), undefined);
  } finally {
    await f.close();
  }
});

test('concurrent pending creations share the enrollment limit and revoke retires the queue', async () => {
  const f = await fixture(1, 2);
  try {
    approve(f);
    await f.manage('pause');
    const auth = {
      authorization:
        'Bearer ' + JSON.parse(readFileSync(join(f.A.helper, '../access.json'), 'utf8')).token,
    };
    const make = (i: number) =>
      f.post(
        '/api/coordination/agent',
        {
          op: 'create',
          key: 'key' + i,
          role: 'worker',
          name: 'Worker',
          cwd: f.dir,
          profile: 'selected',
          task: 'T' + i,
          revision: 1,
          text: 'Assigned work',
        },
        auth,
      );
    const results = await Promise.all(Array.from({ length: 31 }, (_, i) => make(i)));
    assert.equal(results.filter((r) => r.statusCode === 200).length, 30);
    assert.equal(results.filter((r) => r.statusCode === 409).length, 1);
    assert.equal((await f.call(f.A, ['inspect'])).pendingCreations, 30);
    assert.match(
      (
        await f.post('/api/coordination/enroll', {
          group: f.view.group,
          participants: [{ thread: randomUUID(), role: 'worker' }],
          exclusive: true,
        })
      ).body,
      /32 participants/,
    );
    await f.manage('revoke');
    assert.equal((await make(32)).statusCode, 401);
    assert.equal(
      f.server.store.db
        .prepare("SELECT count(*) n FROM coord_creations WHERE state='revoked'")
        .get()?.n,
      30,
    );
    assert.ok(f.events().every((m) => !f.rec(String(m.execution))));
  } finally {
    await f.close();
  }
});

test('restart holds ambiguous allocation and first inference; only a known pre-work thread is resumed', async () => {
  const f = await fixture(1, 1);
  try {
    approve(f);
    await f.manage('pause');
    for (const [key, state] of [
      ['ambiguous', 'allocating'],
      ['recover', 'allocated'],
      ['inference', 'work-authorized'],
    ] as const) {
      const r = await f.call(
        f.A,
        ['create', key, 'worker', 'Crash fixture', f.dir, 'selected', key, '1'],
        'FIXTURE_REPORT',
      );
      const thread = key === 'ambiguous' ? null : randomUUID();
      f.server.store.db
        .prepare('UPDATE coord_creations SET state=?,thread=? WHERE seq=?')
        .run(state, thread, r.seq);
      const launch = String(f.event(key)?.launch);
      f.server.store.db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
        r.execution,
        createHash('sha256').update(launch).digest('hex'),
        JSON.stringify({
          id: r.execution,
          mode: 'new',
          sessionId: thread,
          status: 'starting',
          taskId: null,
          turnStarted: false,
          exitCode: null,
          createdAt: new Date().toISOString(),
        }),
      );
    }
    await f.restart();
    await f.manage('resume');
    await until(() => f.event('recover', 1, 'report')?.state === 'ended', 'known thread recovered');
    assert.equal((await f.call(f.A, ['creation', 'ambiguous'])).state, 'uncertain-allocation');
    assert.equal((await f.call(f.A, ['creation', 'inference'])).state, 'uncertain-work');
    await assert.rejects(f.call(f.A, ['repair', 'inference']), /Repair requires/);
    assert.equal(
      f.events().filter((m) => m.kind === 'outcome' && m.task === 'ambiguous').length,
      1,
    );
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 0);
    assert.equal(
      calls.filter(
        (c) => c.method === 'turn/start' && c.params.input[0].text.startsWith('FIXTURE_REPORT'),
      ).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('ordinary returns remain mutable until capacity, preserve actionable evidence, and skip accepted updates', async () => {
  const f = await fixture(1, 2);
  try {
    await f.call(f.A, ['submit', f.W.thread, 'BURST', '1'], 'WAIT_FOR_STOP');
    await until(() => f.event('BURST')?.state === 'running', 'worker occupies only slot');
    const payload = {
      status: 'ready',
      behavior: 'ready v1',
      branch: 'none',
      worktree: 'fixture',
      commit: null,
      tests: 'pass',
      evidence: 'log',
      dependencies: 'none',
      blockers: 'none',
    };
    const report = (edits: Partial<typeof payload>) =>
      f.call(f.W, ['report', 'BURST', '1'], JSON.stringify({ ...payload, ...edits }));
    const first = await report({});
    await delay(2600);
    assert.equal(f.event('BURST', 1, 'report')?.launch, null);
    const question = await report({ status: 'question', behavior: 'Choose an API' });
    const latest = await report({ behavior: 'ready v2' });
    assert.equal((await f.call(f.A, ['detail', String(first.seq)])).state, 'coalesced');
    await f.call(f.A, ['accept', 'BURST', '1']);
    assert.equal((await f.call(f.A, ['detail', String(latest.seq)])).state, 'coalesced');
    const late = await report({ behavior: 'ready after acceptance' });
    assert.equal(late.accepted, 1);
    assert.equal(late.state, 'coalesced');
    assert.equal((await f.call(f.A, ['detail', String(question.seq)])).state, 'queued');
    await f.stop(String(f.event('BURST')!.execution));
    await until(
      () => f.events().some((m) => m.seq === question.seq && m.state === 'ended'),
      'question delivered',
    );
    const launch = JSON.parse(String(f.events().find((m) => m.seq === question.seq)?.launch));
    assert.match(launch.prompt, /Choose an API/);
    assert.match(launch.prompt, /"accepted":true/);
    assert.match(launch.prompt, /"currentRevision":1/);
    assert.doesNotMatch(launch.prompt, /ready v[12]|ready after acceptance/);
    assert.equal(
      (await f.call(f.A, ['reports', 'after', String(first.seq)])).messages.filter(
        (m: any) => m.kind === 'report',
      ).length,
      3,
    );
  } finally {
    await f.close();
  }
});

test('review byte budget preserves complete oversized bursts; urgent evidence bypasses the collection window', async () => {
  const f = await fixture(1, 1);
  try {
    await f.manage('pause');
    const add = f.server.store.db.prepare(
      "INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,enqueued) VALUES(?,?,'report',?,1,?,?,?,?,?)",
    );
    const long = '\u0001'.repeat(800),
      worker = randomUUID();
    const body = {
      status: 'ready',
      behavior: long,
      branch: long,
      worktree: long,
      commit: null,
      tests: long,
      evidence: long,
      dependencies: long,
      blockers: long,
    };
    // Keep the collection deadline in the future so scheduler jitter cannot
    // turn an accidental expiry into a passing urgency test.
    for (let n = 0; n < 2; n++)
      add.run(
        f.view.group!,
        'budget' + n,
        'T' + n,
        worker,
        f.A.thread,
        f.A.thread,
        JSON.stringify(body),
        Date.now() + 30000,
      );
    await f.manage('resume');
    await delay(1050);
    assert.ok(f.events().every((m) => m.execution === null));
    add.run(
      f.view.group!,
      'ask',
      'Q',
      worker,
      f.A.thread,
      f.A.thread,
      JSON.stringify({ ...body, status: 'question', behavior: 'Need review' }),
      Date.now(),
    );
    await until(
      () => f.events().every((m) => m.state === 'ended'),
      'all return evidence delivered',
    );
    const launches = new Map(f.events().map((m) => [m.execution, JSON.parse(String(m.launch))]));
    assert.equal(launches.size, 3);
    for (const l of launches.values()) {
      assert.ok(Buffer.byteLength(l.prompt) <= 40 * 1024);
      const event = JSON.parse(l.prompt.split('\n')[1]);
      assert.equal(event.body.evidence, long);
    }
  } finally {
    await f.close();
  }
});

test('an operator can hand an idle legacy workspace to A for manual replies and automatic reviews', async () => {
  const f = await fixture(2, 3);
  try {
    const [a, w, integration] = f.ids;
    const cwd = f.A.profile.cwd,
      db = f.server.store.db;
    const profile = { ...f.A.profile, cwd, bypass: true, sandbox: 'workspace-write' };
    // Reproduce a pre-0.21 registry, with the most recent manual turn still read-only.
    db.prepare('UPDATE coord_members SET profile=? WHERE thread IN (?,?)').run(
      JSON.stringify(profile),
      a,
      w,
    );
    const payload = { group: f.view.group, coordinator: a, cwd, action: 'claim' };
    const claim = () => f.post('/api/coordination/workspace', payload);
    const manual = (thread: string) =>
      f.post('/api/executions', {
        ...profile,
        sessionId: thread,
        mode: 'resume',
        id: randomUUID(),
        prompt: 'Manual session reply',
      });
    const settings = async (id: string) =>
      (
        await f.server.app.inject({
          url: '/api/executions?sessionId=' + id,
          headers: f.headers,
        })
      ).json();
    assert.equal((await settings(a)).replySettings.bypass, false);
    assert.equal((await manual(a)).statusCode, 409);
    assert.ok(
      (await f.post('/api/coordination/workspace', payload, { authorization: 'Bearer invalid' }))
        .statusCode >= 400,
    );
    assert.equal(
      (await f.post('/api/coordination/workspace', { ...payload, coordinator: w })).statusCode,
      409,
    );
    assert.equal(
      (await f.post('/api/coordination/workspace', { ...payload, cwd: f.dir })).statusCode,
      409,
    );
    const worker = await f.launch(w, 'WAIT_FOR_STOP');
    await f.control(worker);
    assert.equal((await claim()).statusCode, 409);
    await f.stop(worker);
    const spool = new Spool(f.config.execution.spoolPath);
    try {
      const { task } = spool.threadClaim(w)!;
      spool.db.prepare('INSERT INTO uncertain_runs VALUES(?)').run(task);
      assert.equal((await claim()).statusCode, 409);
      assert.ok(spool.clearUncertain(w));
    } finally {
      spool.close();
    }
    const before = db.prepare('SELECT count(*) n FROM executions').get()!.n;
    const handoff = await claim();
    assert.equal(handoff.statusCode, 200, handoff.body);
    assert.equal(handoff.json().coordinatorWorkspace, cwd);
    assert.equal((await claim()).statusCode, 200);
    assert.equal(db.prepare('SELECT count(*) n FROM executions').get()!.n, before);
    await f.restart();
    assert.equal((await settings(a)).replyWorkspace, cwd);
    assert.equal((await settings(a)).replySettings.bypass, true);
    assert.equal((await settings(w)).replySettings.bypass, false);
    assert.equal((await manual(w)).statusCode, 409);
    const readOnly = await f.launch(w, 'WAIT_FOR_STOP');
    await f.control(readOnly);
    const sent = await manual(a);
    assert.equal(sent.statusCode, 200, sent.body);
    const completed = await f.ended(sent.json().id);
    assert.equal(completed.status, 'ended');
    assert.equal(completed.runSettings?.bypass, true);
    assert.equal(completed.cwd, cwd);
    await f.stop(readOnly);
    await f.call(f.A, ['submit', w, 'HELD', '1'], 'Wait for workspace');
    await f.call(f.A, ['submit', integration, 'CHECK', '1'], 'FIXTURE_REPORT');
    const review = await until(() => {
      const m = f.event('CHECK', 1, 'report');
      return m?.state === 'ended' && f.rec(String(m.execution));
    }, 'coordinator reviewed the delivered result');
    assert.equal(review.runSettings?.bypass, true);
    assert.equal(review.cwd, cwd);
    assert.equal(f.event('HELD')?.state, 'queued');
    assert.equal(f.event('HELD')?.execution, null);
    await f.manage('pause');
    assert.equal(
      (await f.post('/api/coordination/workspace', { ...payload, action: 'release' })).statusCode,
      200,
    );
    assert.equal((await settings(a)).replyWorkspace, undefined);
    assert.equal((await manual(a)).statusCode, 409);
  } finally {
    await f.close();
  }
});

test('an explicit New task handoff binds only one native writer and returns the unchanged legacy roster', async () => {
  const f = await fixture(3, 6);
  try {
    const [a, worker] = f.ids;
    const { cwd } = f.A.profile;
    const group = f.view.group!;
    const profile = { ...f.A.profile, cwd, bypass: true, sandbox: 'workspace-write' };
    f.server.store.db.prepare('UPDATE coord_members SET profile=?').run(JSON.stringify(profile));
    const manage = (action: string, execution?: string) =>
      f.post('/api/coordination/workspace', { action, group, coordinator: a, cwd, execution });
    const view = async () =>
      (
        await f.server.app.inject({ url: '/api/coordination', headers: f.headers })
      ).json<GroupView>();
    const choices = async () =>
      (
        await f.server.app.inject({ url: '/api/coordination?workspaces=1', headers: f.headers })
      ).json().workspaces;
    const manual = (sessionId: string, folder = cwd) =>
      f.post('/api/executions', {
        ...profile,
        cwd: folder,
        id: randomUUID(),
        mode: 'resume',
        sessionId,
        prompt: 'Manual fixture reply',
      });
    const submit = (overrides: object = {}) =>
      f.post('/api/executions', {
        ...profile,
        id: randomUUID(),
        mode: 'new',
        prompt: 'WAIT_FOR_STOP',
        bypass: false,
        workspaceHandoff: group,
        ...overrides,
      });
    assert.equal((await submit()).statusCode, 409);
    assert.equal((await manage('claim')).statusCode, 200);
    assert.deepEqual(await choices(), [{ group, cwd, occupied: 0 }]);
    assert.equal((await submit({ workspaceHandoff: undefined })).statusCode, 409);
    assert.equal((await submit({ workspaceHandoff: randomUUID() })).statusCode, 409);
    assert.equal((await submit({ cwd: f.dir })).statusCode, 409);
    assert.equal((await submit({ sandbox: 'read-only' })).statusCode, 400);
    assert.equal((await submit({ mode: 'resume', sessionId: a })).statusCode, 400);
    const active = await f.launch(a, 'WAIT_FOR_STOP');
    await f.control(active);
    assert.equal((await submit()).statusCode, 409);
    await f.stop(active);
    assert.equal((await view()).workspaceGuest, null);
    const attempts = await Promise.all([submit(), submit()]);
    assert.deepEqual(
      attempts.map((r) => r.statusCode).sort(),
      [200, 409],
      attempts.map((r) => r.body).join(' '),
    );
    const id = attempts.find((r) => r.statusCode === 200)!.json().id;
    const run = await f.control(id);
    assert.equal(run.runSettings?.bypass, false);
    assert.equal(run.cwd, cwd);
    assert.ok(run.sessionId && !f.ids.some((id) => id === run.sessionId));
    const thread = run.sessionId;
    assert.equal((await submit({ id })).json().id, id);
    assert.equal((await submit({ id, prompt: 'Changed input' })).statusCode, 409);
    assert.deepEqual(await choices(), [{ group, cwd, occupied: 1 }]);
    assert.equal((await manage('return', id)).statusCode, 409);
    assert.equal((await manage('release')).statusCode, 409);
    assert.equal((await manage('claim')).statusCode, 409);
    assert.equal((await manual(a)).statusCode, 409);
    assert.equal((await manual(worker)).statusCode, 409);
    assert.equal((await f.ended(await f.launch(worker, 'Read only'))).status, 'ended');
    await f.stop(id);
    await f.restart();
    assert.deepEqual((await view()).workspaceGuest, { execution: id, thread });
    assert.equal((await submit()).statusCode, 409);
    assert.equal((await manual(thread, f.dir)).statusCode, 409);
    const reply = await manual(thread);
    assert.equal(reply.statusCode, 200, reply.body);
    assert.equal((await f.ended(reply.json().id)).sessionId, thread);
    await f.call(f.A, ['submit', worker, 'HELD', '1'], 'Wait for the original workspace');
    await f.call(f.A, ['compact', a, 'after-handoff']);
    await delay(1100);
    assert.equal(f.events().find((m) => m.kind === 'compaction')?.execution, null);
    await f.manage('pause');
    const db = f.server.store.db;
    db.prepare("UPDATE executions SET json=json_set(json,'$.status','unknown') WHERE id=?").run(
      reply.json().id,
    );
    assert.equal((await view()).workspaceGuest?.hold, reply.json().id);
    assert.equal((await manual(thread)).statusCode, 409);
    assert.equal((await manage('return', id)).statusCode, 409);
    await f.manage('release', reply.json().id);
    assert.equal((await manage('return', randomUUID())).statusCode, 409);
    assert.equal((await manage('return', id)).statusCode, 200);
    const restored = await view();
    assert.equal(restored.workspaceGuest, null);
    assert.equal(restored.coordinatorWorkspace, cwd);
    assert.equal(restored.participants.length, 6);
    assert.ok(restored.participants.every((m) => m.profile.bypass));
    assert.equal((await manual(thread)).statusCode, 409);
    assert.equal((await manual(worker)).statusCode, 409);
    assert.equal((await f.ended((await manual(a)).json().id)).status, 'ended');
    assert.equal(f.event('HELD')?.state, 'queued');
    assert.equal(f.event('HELD')?.execution, null);
    // Simulate a service crash after reserving the workspace but before native identity.
    const interrupted = randomUUID(),
      taskId = randomUUID();
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
      interrupted,
      'fixture',
      JSON.stringify({
        id: interrupted,
        mode: 'new',
        status: 'starting',
        cwd,
        taskId,
        runSettings: run.runSettings,
      }),
    );
    db.prepare('INSERT INTO coord_workspace_guests VALUES(?,?)').run(group, interrupted);
    const spool = new Spool(f.config.execution.spoolPath);
    try {
      spool.db.prepare('INSERT INTO runs VALUES(?,0,?,1)').run(taskId, Date.now());
      await f.restart();
      assert.deepEqual((await view()).workspaceGuest, {
        execution: interrupted,
        hold: interrupted,
      });
      assert.equal((await submit()).statusCode, 409);
      assert.equal((await manage('return', interrupted)).statusCode, 409);
      assert.equal(
        (await f.post('/api/coordination/manage', { group, op: 'release', execution: interrupted }))
          .statusCode,
        409,
      );
      spool.finish(taskId);
      await f.manage('release', interrupted);
      assert.equal((await manage('return', interrupted)).statusCode, 200);
      assert.equal(f.rec(interrupted)?.status, 'unknown');
      assert.equal((await view()).paused, true);
    } finally {
      spool.close();
    }
  } finally {
    await f.close();
  }
});

if (process.env.CODEX_STATUS_HANDOFF_BROWSER === '1')
  test('dashboard workspace handoff from New task to Manage enrollment', async () => {
    const { chromium, expect } = await import('@playwright/test');
    const f = await fixture(2, 2);
    const browser = await chromium.launch({ headless: true });
    try {
      const cwd = f.A.profile.cwd;
      const db = f.server.store.db;
      db.prepare('UPDATE coord_members SET profile=?').run(
        JSON.stringify({ ...f.A.profile, cwd, bypass: true }),
      );
      const page = await browser.newPage();
      page.setDefaultTimeout(9000);
      await page.goto(f.port);
      await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
      await page.getByRole('button', { name: 'Open dashboard' }).click();
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await button('Manage enrollment').click();
      page.once('dialog', (dialog) => dialog.accept());
      await button('Hand shared workspace to coordinator').click();
      await expect(button('Release workspace handoff')).toBeVisible();
      await button('Close enrollment').click();
      await button('+ New task').click();
      const folder = page.getByLabel('Working directory', { exact: true });
      await folder.fill(cwd);
      const box = page.getByRole('checkbox', {
        name: 'Temporarily hand this workspace to the new session',
      });
      await expect(box).not.toBeChecked();
      await box.check();
      await folder.fill(f.dir);
      await expect(box).toHaveCount(0);
      await folder.fill(cwd);
      await expect(box).not.toBeChecked();
      await box.check();
      await page.getByLabel('Your prompt', { exact: true }).fill('Browser fixture');
      await page.getByRole('checkbox', { name: 'Allow this run outside a Git repository' }).check();
      await expect(
        page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }),
      ).not.toBeChecked();
      await expect(page.getByLabel('Sandbox', { exact: true })).toHaveValue('workspace-write');
      expect(db.prepare('SELECT count(*) n FROM coord_workspace_guests').get()!.n).toBe(0);
      const response = page.waitForResponse(
        (r) => r.url().endsWith('/api/executions') && r.request().method() === 'POST',
      );
      await button('Run task').click();
      const res = await response;
      expect(res.status()).toBe(200);
      const rec = await f.ended((await res.json()).id);
      expect(rec.status).toBe('ended');
      expect(rec.cwd).toBe(cwd);
      expect(rec.runSettings?.bypass).toBe(false);
      expect(rec.runSettings?.skipGitRepoCheck).toBe(true);
      await page.reload();
      await button('Manage enrollment').click();
      await expect(page.locator('.coordination-panel')).toContainText(rec.sessionId!);
      page.once('dialog', (dialog) => dialog.accept());
      await button('Return workspace to coordinator').click();
      await expect(button('Release workspace handoff')).toBeVisible();
      expect(db.prepare('SELECT count(*) n FROM executions').get()!.n).toBe(3);
    } finally {
      await browser.close();
      await f.close();
    }
  });
