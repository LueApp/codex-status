import { resolveTarget, digest, type Grant } from '../src/server/dot/binding.js';
import { openBridge } from '../src/server/dot/connection.js';
import { nativeWriterBusy, writerWait } from '../src/server/native-writer.js';
import { StatusSource as DotStatus } from '../src/server/dot/status.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/server/app.js';
import { createAuth } from '../src/server/auth.js';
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
async function fixture(capacity: number, count: number, workers = 1) {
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
    ...(process.env.CODEX_STATUS_HANDOFF_BROWSER === '1' ||
    process.env.CODEX_STATUS_DOT_BROWSER === '1'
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
    role: i === 0 ? 'coordinator' : i <= workers ? 'worker' : 'integration',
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
      const { grant } = dotSetup(f);
      const workers = async () =>
        (
          await f.server.app.inject({
            url: '/api/coordination?dot=' + grant.group,
            headers: f.headers,
          })
        ).json().dot.workers;
      await f.manage('pause');
      spool.enqueue(taskId(w), { kind: 'progress', text: 'Time remaining: 9 hours' });
      await f.call(f.A, ['submit', w, 'FEATURE', '1'], 'WAIT_FOR_STOP feature');
      await f.call(f.A, ['submit', i, 'INTEGRATE', '1'], 'WAIT_FOR_STOP integration');
      const queued = await coordinator();
      assert.equal(queued.reportTiming?.queued, 2);
      assert.equal((await workers())[0].eta, undefined);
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
      const rows = await workers();
      assert.match(rows[0].eta, /5–10 min/, JSON.stringify(rows));
      assert.match(rows[1].eta, /8–15 min/);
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
      const queuedBehind = (await workers())[0];
      assert.equal(queuedBehind.revision, 1);
      assert.equal(queuedBehind.queued, 1);
      await f.call(f.A, ['cancel', 'FEATURE', '2']);
      progress(w, 'unknown — next checkpoint in 1 min');
      assert.equal((await coordinator()).reportTiming?.missing, 1);
      spool.enqueue(taskId(i), { kind: 'input', text: 'Choose a configuration' });
      const incomplete = (await coordinator()).reportTiming!;
      assert.equal(incomplete.blocked, 1);
      assert.equal(incomplete.missing, 1);
      const waiting = await workers();
      assert.equal(waiting[1].state, 'awaiting input');
      assert.equal(waiting[0].eta, undefined);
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
    assert.ok(Buffer.byteLength(calls[0].params.input[0].text) < 2300);
    assert.ok(!calls[0].params.input[0].text.includes('"blockers":"none"'));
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

function approve(f: Awaited<ReturnType<typeof fixture>>, sandbox = 'read-only', stdio = false) {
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
          ...(stdio ? { reportTransport: 'stdio' } : {}),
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

function dotSetup(f: Awaited<ReturnType<typeof fixture>>, mode: Grant['mode'] = 'review') {
  const { db } = f.server.store;
  for (const member of [f.A, f.W])
    db.prepare('UPDATE coord_members SET profile=? WHERE thread=?').run(
      JSON.stringify({
        ...member.profile,
        sandbox: 'workspace-write',
        bypass: mode === 'direct' && member === f.A,
      }),
      member.thread,
    );
  const { binding } = resolveTarget(db, 'dot-workflow-test', f.A.profile.cwd);
  const key = randomBytes(32).toString('base64url');
  const grant: Grant = {
    ...binding,
    stdio: mode === 'review',
    id: randomUUID(),
    mode,
    tokenHash: digest(key),
  };
  const paths = {
    spool: f.config.execution.spoolPath,
    port: Number(new URL(f.port).port),
    dashboard: f.config.dbPath,
    client: '/unused',
  };
  const state = paths.spool + '.dot';
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, 'grant.json'), JSON.stringify(grant), { mode: 0o600 });
  const auth = { authorization: 'Bearer ' + key };
  return { state, grant, key, paths, auth };
}

test(
  'Dot holds a queued request across restart while another app owns the native writer',
  { skip: process.platform !== 'linux' },
  async () => {
    const f = await fixture(1, 2);
    const old = process.env.CODEX_HOME;
    const dir = join(f.dir, 'thread-writer-locks');
    mkdirSync(dir);
    process.env.CODEX_HOME = f.dir;
    const path = join(dir, f.A.thread + '.lock');
    const lock = spawn('flock', ['-x', path, 'cat'], { stdio: ['pipe', 'ignore', 'pipe'] });
    try {
      await until(() => nativeWriterBusy(f.A.thread), 'flock held');
      assert.equal(nativeWriterBusy(f.W.thread), false);
      const { grant, paths, auth } = dotSetup(f);
      const { project, group } = grant;
      const key = 'occupied';
      const request = async (op: string, extra = {}) =>
        (await f.post('/api/coordination/dot', { op, project, key, ...extra }, auth)).json();
      const { seq } = await request('submit', { brief: 'Read a project status.' });
      assert.equal(
        (await f.post('/api/coordination/dot-decision', { group, seq, action: 'approve' }))
          .statusCode,
        200,
      );
      await until(() => f.event(key, 1, 'dot')?.detail === writerWait, 'held before launch');
      await f.restart();
      const row = await request('request');
      assert.equal(row.state, 'queued');
      assert.equal(row.execution, null);
      assert.equal(row.waitingForWriter, 'coordinator');
      const board = (
        await f.server.app.inject({ url: '/api/coordination?dot=' + group, headers: f.headers })
      ).json();
      assert.deepEqual(board.dot.waitingForWriter, ['coordinator']);
      if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
        const { chromium, expect } = await import('@playwright/test');
        const browser = await chromium.launch({ headless: true });
        try {
          const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
          await page.goto(f.port);
          await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
          await page.getByRole('button', { name: 'Open dashboard' }).click();
          const card = page.getByRole('region', { name: 'Dot · ' + project });
          await expect(card).toContainText('Waiting for session access');
          await card.getByRole('button', { name: 'View requests' }).click();
          await expect(card).toContainText(
            'Waiting for another app to release the coordinator session',
          );
        } finally {
          await browser.close();
        }
      }
      const status = new DotStatus(paths.dashboard, group, project, grant, paths.spool);
      try {
        assert.deepEqual(status.status()?.waitingForWriter, ['coordinator']);
        lock.stdin.end();
        await until(() => !nativeWriterBusy(f.A.thread), 'writer released');
        assert.equal(statSync(path).isFile(), true);
        await until(() => f.event(key, 1, 'dot')?.state === 'ended', 'resumed once');
        assert.equal(status.status()?.waitingForWriter, undefined);
        assert.equal(f.events().filter((m) => m.kind === 'dot' && m.execution).length, 1);
      } finally {
        status.close();
      }
    } finally {
      lock.stdin.end();
      if (old === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = old;
      await f.close();
    }
  },
);

test('Dot collects related routine results in one review but never waits past the peer deadline', async () => {
  const f = await fixture(1, 2);
  try {
    const { grant } = dotSetup(f);
    await f.manage('pause');
    const db = f.server.store.db;
    const add =
      db.prepare(`INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,enqueued)
      VALUES(?,?,?,?,1,?,?,?,?,?,?)`);
    const lead = f.A.thread;
    const worker = f.W.thread;
    const age = Date.now() - 5000;
    add.run(
      grant.group,
      'dot:PAIR',
      'dot',
      'PAIR',
      'dot',
      lead,
      lead,
      JSON.stringify({ grant: grant.id, brief: 'Review these results together.' }),
      'ended',
      age,
    );
    const report = (task: string, at: number) =>
      add.run(
        grant.group,
        'report:' + task,
        'report',
        task,
        worker,
        lead,
        lead,
        JSON.stringify({ status: 'ready', tests: 'OK' }),
        'queued',
        at,
      );
    const assign = (task: string, state: string) => {
      add.run(
        grant.group,
        'assignment:' + task + ':1',
        'assignment',
        task,
        lead,
        worker,
        lead,
        'task',
        state,
        age,
      );
      add.run(
        grant.group,
        'link:' + task,
        'dot-result',
        'PAIR',
        lead,
        'dot',
        lead,
        JSON.stringify({ status: 'delegated', task, revision: 1 }),
        'recorded',
        age,
      );
    };
    assign('FIRST', 'ended');
    assign('SECOND', 'running');
    report('FIRST', age);
    await f.manage('resume');
    await delay(1600);
    assert.equal(f.event('FIRST', 1, 'report')?.execution, null);
    db.prepare(
      "UPDATE coord_messages SET state='ended' WHERE gid=? AND key='assignment:SECOND:1'",
    ).run(grant.group);
    report('SECOND', Date.now());
    await until(() => f.event('SECOND', 1, 'report')?.state === 'ended', 'combined review');
    const id = f.event('FIRST', 1, 'report')!.execution;
    assert.ok(id);
    assert.equal(f.event('SECOND', 1, 'report')?.execution, id);
    const input = JSON.parse(String(f.event('FIRST', 1, 'report')!.launch));
    assert.match(input.prompt, /"task":"FIRST"/);
    assert.match(input.prompt, /"task":"SECOND"/);
    assign('THIRD', 'ended');
    assign('SLOW', 'running');
    report('THIRD', Date.now() - 80000);
    await until(
      () => f.event('THIRD', 1, 'report')?.state === 'ended',
      'bounded wait for slow peer',
    );
  } finally {
    await f.close();
  }
});

function standaloneSetup(
  f: Awaited<ReturnType<typeof fixture>>,
  connection: () => Awaited<ReturnType<typeof openBridge>>,
) {
  const { paths, grant, key, state } = dotSetup(f);
  const { project, group, coordinator, cwd, profileHash } = grant;
  const dir = join(f.dir, '.config/codex-status/dot');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({ ...paths, target: { project, group, coordinator, cwd, profileHash } }),
    { mode: 0o600 },
  );
  const config = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/server/dot/cli.ts', 'sessions', ...args], {
      env: { ...process.env, HOME: f.dir },
      encoding: 'utf8',
    });
  const rpc = async (method: string, params: object) => {
    const res = await fetch(connection().address + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-auth': readFileSync(join(connection().work, 'header.key'), 'utf8'),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
      }),
    });
    return res.json();
  };
  const call = async (name: string, args: object = {}) => {
    const body = await rpc('tools/call', { name, arguments: args });
    return body.error ? body : JSON.parse(body.result.content[0].text);
  };
  const list = () => call('list_session_targets');
  return { paths, grant, key, state, project, config, call, list, rpc };
}

test('Dot standalone Fast is explicit and turn-only, with scoped withholding, safe recovery and no paid retry', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call } = standaloneSetup(f, () => bridge!);
    const target = 'speed',
      checkout = join(f.dir, target);
    mkdirSync(checkout);
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    assert.equal(config('--target', target, '--cwd', checkout).status, 0);
    writeFileSync(join(f.dir, 'fast-included'), '');
    bridge = await openBridge(paths, grant, key);
    const log = () =>
      readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const before = log().length;
    const calls = (method: string) =>
      log()
        .slice(before)
        .filter((c) => c.method === method);
    const db = f.server.store.db;
    const last = () =>
      String(
        db
          .prepare(
            "SELECT id FROM executions WHERE json_extract(json,'$.cwd')=? ORDER BY rowid DESC LIMIT 1",
          )
          .get(checkout)!.id,
      );
    const status = (key: string) => call('get_session_status', { target, key });
    const done = async (key: string) => {
      await f.ended(last());
      const r = await status(key);
      assert.ok(r.turn, JSON.stringify(r));
      return r;
    };
    const caps = await call('get_session_capabilities', { target });
    assert.deepEqual(caps.serviceTiers, ['default', 'fast']);
    assert.ok(caps.canSelectFast);
    const fast = { serviceTier: 'fast', fastIntent: 'user-requested' };
    const start = (extra: object) =>
      call('start_session', { target, key: 'first', prompt: 'check', ...extra });
    assert.ok((await start({ serviceTier: 'fast' })).error);
    assert.ok((await start({ ...fast, permission: 'workspace-write' })).error);
    assert.equal(calls('thread/start').length, 0);
    const first = await start(fast);
    assert.ok(first.turn, JSON.stringify(first));
    const r = await done('first');
    assert.equal(r.state, 'ended');
    assert.equal((await f.ended(last())).runSettings?.serviceTier, undefined);
    assert.equal(r.settings.requested.serviceTier, 'fast');
    assert.equal(r.settings.billingPolicy, 'included-only');
    assert.equal(r.settings.admittedSpeed, 'fast');
    assert.equal(r.settings.observedSpeed, null);
    assert.equal(r.settings.submitted.serviceTier, 'fast');
    assert.equal(r.settings.serviceTierForTurn, 'priority');
    assert.equal(r.settings.observed, null);
    assert.equal(r.usage.uncachedInputTokens, 32);
    assert.equal((await start(fast)).turn, first.turn);
    assert.match(
      (
        await start({
          ...fast,
          fastConsent: {
            usage: 'metered',
            key: 'first',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        })
      ).error.message,
      /different input/,
    );
    assert.ok((await start({ serviceTier: 'default' })).error);
    const resume = async (key: string, extra: object = {}) => {
      const receipt = await call('resume_session', {
        target,
        key,
        session: r.session,
        prompt: 'continue',
        ...extra,
      });
      assert.ok(receipt.turn, JSON.stringify(receipt));
      return done(key);
    };
    assert.equal((await resume('second', fast)).settings.serviceTierForTurn, 'priority');
    assert.equal((await resume('normal')).settings.serviceTierForTurn, null);
    assert.deepEqual(
      calls('turn/start').map((c) => c.params.serviceTierForTurn),
      ['priority', 'priority', undefined],
    );
    for (const c of [...calls('thread/start'), ...calls('thread/resume'), ...calls('turn/start')]) {
      assert.equal(c.params.serviceTier, undefined);
      assert.equal(c.params.config?.service_tier, undefined);
      assert.equal(c.params.config?.model_reasoning_effort, undefined);
      assert.equal(c.params.model, undefined);
      assert.equal(c.params.effort, undefined);
    }
    const inherited = join(checkout, 'inherited-fast');
    writeFileSync(inherited, '');
    const held = await resume('held');
    assert.equal(held.turnStarted, false);
    assert.equal(held.launchIssue.code, 'nonstandard-inherited-speed');
    assert.match(held.details, /Standard/);
    assert.equal(held.settings.submitted, null);
    assert.equal((await resume('held')).turn, held.turn);
    assert.ok((await call('get_session_status', { target: 'other', key: 'held' })).error);
    assert.equal(calls('turn/start').length, 3);
    // Legacy diagnostic must match exactly. Never project raw diagnostics.
    const diagnostic = (message: string) =>
      db
        .prepare(
          "UPDATE executions SET json=json_set(json_remove(json,'$.turnMetrics.withheld','$.turnMetrics.blocker'),'$.error',?) WHERE id=?",
        )
        .run(message, last());
    diagnostic('Nonstandard inherited speed. Turn withheld.\n');
    assert.equal((await status('held')).launchIssue.code, 'nonstandard-inherited-speed');
    diagnostic('Nonstandard inherited speed. Turn withheld. /private/must-not-leak');
    const unknown = await status('held');
    assert.equal(unknown.launchIssue.code, 'launch-unconfirmed');
    assert.ok(!JSON.stringify(unknown).includes('must-not-leak'));
    const standard = await resume('standard', { serviceTier: 'default' });
    assert.equal(standard.settings.thread.serviceTier, 'priority');
    assert.equal(standard.settings.serviceTierForTurn, 'default');
    assert.equal(standard.settings.billingPolicy, 'ordinary-standard');
    assert.equal(standard.settings.admittedSpeed, 'default');
    assert.equal((await resume('still-held')).launchIssue.code, 'nonstandard-inherited-speed');
    assert.equal(calls('turn/start').length, 4);
    rmSync(inherited);
    const busy = join(checkout, 'active-thread');
    writeFileSync(busy, '');
    assert.equal((await resume('busy', fast)).launchIssue.code, 'thread-active');
    rmSync(busy);
    const revoked = join(checkout, 'late-credits');
    writeFileSync(revoked, '');
    assert.equal((await resume('revoked', fast)).launchIssue.code, 'fast-unverified');
    assert.equal(calls('turn/start').length, 4);
    rmSync(revoked);
    const failed = await resume('failed', { ...fast, prompt: 'TRANSIENT_ERROR' });
    assert.equal(failed.turnStarted, true);
    assert.equal(failed.launchIssue.code, 'turn-failed');
    assert.ok(!JSON.stringify(failed).includes('fixture-private'));
    assert.equal(calls('turn/start').length, 5);
    writeFileSync(join(f.dir, 'credits'), '');
    assert.equal((await start(fast)).turn, first.turn);
    const stale = await resume('changed', fast);
    assert.equal(stale.turnStarted, false);
    assert.equal(stale.launchIssue.code, 'fast-unverified');
    assert.equal(calls('turn/start').length, 5);
    assert.ok(
      log().every(
        (c) => !c.method?.startsWith('config/write') && !c.method?.startsWith('account/login'),
      ),
    );
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone Fast submits authorized metered priority once, respects late provider vetoes and reports refusals', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call, rpc } = standaloneSetup(f, () => bridge!);
    const target = 'priority',
      checkout = join(f.dir, target);
    mkdirSync(checkout);
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    assert.equal(config('--target', target, '--cwd', checkout).status, 0);
    writeFileSync(join(f.dir, 'credits'), '');
    bridge = await openBridge(paths, grant, key);
    const tools = (await rpc('tools/list', {})).result.tools;
    for (const name of ['start_session', 'resume_session']) {
      const props = tools.find((t: any) => t.name === name).inputSchema.properties;
      assert.ok(props.fastConsent);
      assert.ok(!props.paidFastConsent);
    }
    const log = () =>
      readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const startAt = log().length;
    const turns = () =>
      log()
        .slice(startAt)
        .filter((c) => c.method === 'turn/start');
    const request = (key: string, prompt = 'check') => ({
      target,
      key,
      prompt,
      serviceTier: 'fast',
      fastIntent: 'user-requested',
      fastConsent: {
        usage: 'metered',
        key,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    });
    const first = request('first');
    const done = async (key: string) => {
      const row = f.server.store.db
        .prepare(
          "SELECT id FROM executions WHERE json_extract(json,'$.cwd')=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(checkout)!;
      const saved = await f.ended(String(row.id));
      assert.equal(saved.runSettings?.serviceTier, undefined);
      assert.doesNotMatch(
        JSON.stringify(saved),
        /fastConsent|expiresAt|fixture-private|METERED_UNTIL/,
      );
      const status = await call('get_session_status', { target, key });
      assert.doesNotMatch(JSON.stringify(status), /fixture-private|expiresAt|accountId|balance/);
      assert.equal(status.settings.billingPolicy, 'metered-authorized');
      assert.equal(status.settings.requested.serviceTier, 'fast');
      assert.equal(status.settings.observedSpeed, null);
      assert.equal(status.settings.observedBilling, null);
      assert.match(status.settings.billingDisclosure, /unknown/);
      return status;
    };
    const receipt = await call('start_session', first);
    assert.ok(receipt.turn, JSON.stringify(receipt));
    const accepted = await done('first');
    assert.equal(accepted.settings.fastRequest, 'accepted');
    assert.equal(accepted.settings.admittedSpeed, 'fast');
    assert.equal(accepted.state, 'ended');
    assert.equal((await call('start_session', first)).turn, accepted.turn);
    assert.match(
      (await call('start_session', { ...first, fastConsent: undefined })).error.message,
      /different input/,
    );
    assert.equal(turns().length, 1);
    const resume = async (key: string, prompt?: string) => {
      const args = { ...request(key, prompt), session: accepted.session };
      const r = await call('resume_session', args);
      assert.ok(r.turn, JSON.stringify(r));
      const result = await done(key);
      assert.equal((await call('resume_session', args)).turn, r.turn);
      return result;
    };
    assert.equal((await resume('resume')).settings.admittedSpeed, 'fast');
    for (const [flag, reason] of [
      ['disable-fast', 'fast-disabled'],
      ['block-spend', 'fast-spend-blocked'],
      ['switch-account', 'fast-identity-unverified'],
    ]) {
      const path = join(checkout, flag);
      writeFileSync(path, '');
      const held = await resume(flag);
      rmSync(path);
      assert.equal(held.launchIssue.code, reason);
      assert.equal(held.turnStarted, false);
      assert.equal(held.settings.fastRequest, 'withheld');
    }
    assert.equal(turns().length, 2);
    for (const [key, prompt, code, started] of [
      ['denied', 'TIER_REFUSE', 'fast-request-rejected', false],
      ['limited', 'TIER_LIMIT', 'fast-limit-reached', true],
      ['disabled', 'TIER_DENY', 'fast-access-denied', true],
      ['lost', 'FAST_DISCONNECT', 'launch-unconfirmed', false],
    ] as const) {
      const r = await resume(key, prompt);
      assert.equal(r.turnStarted, started);
      assert.equal(r.launchIssue.code, code);
      assert.equal(r.settings.fastRequest, key === 'lost' ? 'unconfirmed' : 'rejected');
      assert.equal(r.settings.admittedSpeed, null);
    }
    assert.equal(turns().length, 6);
    assert.ok(turns().every((c) => c.params.serviceTierForTurn === 'priority'));
    for (const c of log().slice(startAt)) {
      assert.ok(
        !/account\/(login|rateLimitResetCredit)|config\/.*write|enablement\/set/.test(c.method),
      );
      if (['thread/start', 'thread/resume', 'turn/start'].includes(c.method)) {
        assert.equal(c.params.serviceTier, undefined);
        assert.equal(c.params.model, undefined);
        assert.equal(c.params.effort, undefined);
        assert.equal(c.params.fastConsent, undefined);
      }
    }
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone blocked selection withholds inherited Fast and recovers after an authorized native Standard reset', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call } = standaloneSetup(f, () => bridge!);
    const target = 'inherited',
      checkout = join(f.dir, target);
    mkdirSync(checkout);
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    assert.equal(config('--target', target, '--cwd', checkout).status, 0);
    writeFileSync(join(f.dir, 'credits'), '');
    bridge = await openBridge(paths, grant, key);
    const log = () =>
      readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const before = log().length;
    const caps = await call('get_session_capabilities', { target });
    assert.equal(caps.canSelect, false);
    assert.equal(caps.canSelectFast, false);
    assert.equal(caps.fastReason, 'included-only-unverified');
    assert.equal(caps.fastRequestReason, null);
    assert.equal(caps.canRequestFast, true);
    assert.deepEqual(caps.serviceTiers, ['default', 'fast']);
    assert.equal(caps.more, false);
    assert.ok(caps.models.some((m: any) => m.fastTier === 'priority'));
    const paid = (key: string, ms = 60000) => ({
      target,
      key,
      prompt: 'check',
      serviceTier: 'fast',
      fastIntent: 'user-requested',
      fastConsent: {
        usage: 'metered',
        key,
        expiresAt: new Date(Date.now() + ms).toISOString(),
      },
    });
    const paidRequest = paid('urgent');
    for (const invalid of [
      { ...paidRequest, fastIntent: undefined },
      { ...paidRequest, key: 'another' },
      { ...paidRequest, serviceTier: 'default' },
    ])
      assert.match((await call('start_session', invalid)).error.message, /Invalid Fast/);
    assert.match(
      (await call('start_session', paid('expired', -1000))).error.message,
      /fast-consent-invalid/,
    );
    for (const opts of [
      { serviceTier: 'default', model: 'fixture-model' },
      { serviceTier: 'default', workload: 'routine' },
      { serviceTier: 'fast', fastIntent: 'user-requested' },
    ]) {
      const denied = await call('start_session', {
        target,
        key: 'denied',
        prompt: 'check',
        ...opts,
      });
      assert.match(denied.error.message, /not started.*included-only-unverified/);
    }
    assert.ok(
      !log()
        .slice(before)
        .some((c) => ['thread/start', 'thread/resume', 'turn/start'].includes(c.method)),
    );
    const finish = async (key: string) => {
      const row = f.server.store.db
        .prepare(
          "SELECT id FROM executions WHERE json_extract(json,'$.cwd')=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(checkout)!;
      await f.ended(String(row.id));
      return call('get_session_status', { target, key });
    };
    await call('start_session', { target, key: 'legacy', prompt: 'check' });
    const { session } = await finish('legacy');
    assert.equal(
      (await call('get_session_status', { target, key: 'legacy' })).settings.billingPolicy,
      'inherited',
    );
    assert.ok(
      !log()
        .slice(before)
        .some((c) => c.method === 'thread/resume'),
    );
    const resume = (key: string) =>
      call('resume_session', { target, key, session, prompt: 'check' });
    const flag = join(checkout, 'inherited-fast');
    writeFileSync(flag, '');
    await resume('held');
    const held = await finish('held');
    assert.equal(held.turnStarted, false);
    assert.equal(held.launchIssue.code, 'nonstandard-inherited-speed');
    rmSync(flag); // The owner switched the native thread back to Standard.
    await resume('authorized-new-turn');
    const after = await finish('authorized-new-turn');
    assert.ok(after.turnStarted);
    assert.equal(after.session, session);
    assert.equal(after.launchIssue, undefined);
    const turns = log()
      .slice(before)
      .filter((c) => c.method === 'turn/start');
    assert.equal(turns.length, 2);
    assert.ok(turns.every((c) => !c.params.serviceTier && !c.params.serviceTierForTurn));
    const request = {
      target,
      session,
      key: 'standard-only',
      prompt: 'check',
      serviceTier: 'default',
    };
    const receipt = await call('resume_session', request);
    assert.ok(receipt.turn, JSON.stringify(receipt));
    const standard = await finish(request.key);
    assert.ok(standard.turnStarted);
    assert.equal(standard.settings.serviceTierForTurn, 'default');
    assert.equal(standard.settings.billingPolicy, 'ordinary-standard');
    assert.equal(standard.settings.observedBilling, null);
    assert.deepEqual(standard.settings.inherited, ['model', 'reasoningEffort']);
    assert.equal((await call('resume_session', request)).turn, receipt.turn);
    assert.equal(caps.canRequestStandard, true);
    assert.equal(caps.standardReason, null);
    const submitted = () =>
      log()
        .slice(before)
        .filter((c) => c.method === 'turn/start');
    assert.equal(submitted().length, 3);
    const wire = submitted()[2].params;
    assert.equal(wire.serviceTierForTurn, 'default');
    for (const field of ['model', 'effort', 'serviceTier']) assert.equal(wire[field], undefined);
    // The discovery cache still allows Standard. Both fresh checks must veto it.
    const deny = join(f.dir, 'deny-ordinary');
    writeFileSync(deny, '');
    const denied = await call('start_session', {
      target,
      key: 'denied-ordinary',
      prompt: 'check',
      serviceTier: 'default',
    });
    assert.match(denied.error.message, /not started.*standard-usage-denied/);
    rmSync(deny);
    const block = join(checkout, 'block-spend');
    writeFileSync(block, '');
    await call('resume_session', { ...request, key: 'late-block' });
    const late = await finish('late-block');
    assert.equal(late.turnStarted, false);
    assert.equal(late.launchIssue.code, 'standard-spend-blocked');
    assert.equal(submitted().length, 3);
    rmSync(block);
    for (const [prompt, reason, started] of [
      ['TIER_REFUSE', 'standard-request-rejected', false],
      ['TIER_DENY', 'standard-access-denied', true],
      ['TIER_LIMIT', 'standard-limit-reached', true],
    ] as const) {
      const count = submitted().length;
      await call('resume_session', { ...request, key: reason, prompt });
      const rejected = await finish(reason);
      assert.equal(rejected.turnStarted, started);
      assert.equal(rejected.launchIssue.code, reason);
      assert.equal(rejected.settings.admittedSpeed, null);
      assert.equal(rejected.settings.observedBilling, null);
      assert.ok(!JSON.stringify(rejected).includes('fixture-private'));
      assert.equal(submitted().length, count + 1);
      assert.equal(submitted().at(-1).params.serviceTierForTurn, 'default');
    }
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone settings validate before launch, preserve scope and idempotency and report reroutes', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call, rpc } = standaloneSetup(f, () => bridge!);
    const checkout = join(f.dir, 'selection');
    mkdirSync(checkout);
    const target = 'selection';
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    assert.equal(config('--target', target, '--cwd', checkout).status, 0);
    bridge = await openBridge(paths, grant, key);
    const tool = 'get_session_capabilities';
    const { turnTier } = await import('../src/collector/dot-models.js');
    process.env.CODEX_STATUS_FIXTURE_LEGACY = '1';
    try {
      assert.equal(await turnTier(), false);
    } finally {
      delete process.env.CODEX_STATUS_FIXTURE_LEGACY;
    }
    assert.equal(
      (await rpc('tools/list', {})).result.tools.find((t: any) => t.name === tool).annotations
        .readOnlyHint,
      true,
    );
    assert.ok((await call(tool, { target: 'wrong' })).error);
    const log = () =>
      readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const startCount = log().length;
    const calls = (method: string) =>
      log()
        .slice(startCount)
        .filter((c) => c.method === method);
    const [a, b] = await Promise.all([call(tool, { target }), call(tool, { target })]);
    assert.deepEqual(a, b);
    assert.equal(a.canSelect, true, JSON.stringify(a));
    assert.equal(calls('model/list').length, 1);
    assert.equal(calls('thread/start').length, 0);
    assert.equal(JSON.stringify(a).includes('must-not-leak'), false);
    assert.deepEqual(a.serviceTiers, ['default', 'fast']);
    assert.equal(a.canRequestFast, true);
    assert.equal(a.canSelectFast, false);
    const unapproved = await call('start_session', {
      target,
      key: 'not-approved',
      prompt: 'check',
      serviceTier: 'fast',
      fastIntent: 'user-requested',
    });
    assert.match(unapproved.error.message, /not started.*fast-included-only-unverified/);
    const ref = { target, key: 'select-1' };
    const start = (extra: object = {}) =>
      call('start_session', { ...ref, prompt: 'REROUTE', workload: 'complex', ...extra });
    for (const bad of [
      { model: 'absent' },
      { reasoningEffort: 'low', workload: undefined },
      { reasoningEffort: 'high' },
      { serviceTier: 'fast' },
      { permission: 'workspace-write' },
    ])
      assert.ok((await start(bad)).error);
    const runs = () =>
      f.server.store.db
        .prepare("SELECT id FROM executions WHERE json_extract(json,'$.cwd')=?")
        .all(checkout);
    assert.equal(runs().length, 0);
    const [first, again] = await Promise.all([start(), start()]);
    assert.ok(first.turn);
    assert.equal(first.turn, again.turn);
    const one = await f.ended(String(runs()[0].id));
    assert.equal(one.status, 'ended', one.error ?? '');
    assert.equal(runs().length, 1);
    const r = await call('get_session_status', ref);
    assert.equal(r.settings.requested.workload, 'complex');
    assert.equal(r.settings.requested.model, null);
    assert.deepEqual(r.settings.submitted, {
      model: 'fixture-model',
      reasoningEffort: 'high',
      serviceTier: 'default',
    });
    assert.equal(r.settings.thread.model, 'fixture-model');
    assert.equal(r.settings.observed.model, 'fixture-alternate');
    assert.equal(r.usage.uncachedInputTokens, 32);
    assert.ok(Number.isSafeInteger(r.runMs));
    assert.equal(calls('turn/start').length, 1);
    assert.ok((await start({ workload: 'routine' })).error);
    const resume = (extra: object) =>
      call('resume_session', {
        target,
        key: 'select-2',
        session: r.session,
        prompt: 'Continue',
        ...extra,
      });
    assert.ok((await resume({ model: 'fixture-model' })).error);
    assert.equal(calls('thread/resume').length, 0);
    const resumed = await resume({ serviceTier: 'default' });
    assert.ok(resumed.turn, JSON.stringify(resumed));
    assert.equal((await f.ended(String(runs()[1].id))).status, 'ended');
    assert.deepEqual(
      (await call('get_session_status', { target, key: 'select-2' })).settings.inherited,
      ['model', 'reasoningEffort'],
    );
    await resume({
      key: 'select-3',
      settingsScope: 'thread',
      model: 'fixture-model',
      reasoningEffort: 'medium',
    });
    assert.equal((await f.ended(String(runs()[2].id))).status, 'ended');
    assert.equal(calls('turn/start')[2].params.effort, 'medium');
    assert.equal(calls('turn/start')[1].params.model, undefined);
    for (const c of [...calls('thread/resume'), ...calls('thread/start'), ...calls('turn/start')]) {
      assert.equal(c.params.serviceTier, undefined);
      if (c.method === 'turn/start') assert.equal(c.params.serviceTierForTurn, 'default');
      if (c.method === 'thread/resume') assert.equal(c.params.model, undefined);
    }
    // A positive cache does not authorize a turn after the account changes.
    writeFileSync(join(f.dir, 'credits'), '');
    assert.equal((await start()).turn, first.turn);
    await start({ key: 'stale' });
    assert.equal((await f.ended(String(runs()[3].id))).turnStarted, false);
    assert.match(
      (await call('get_session_status', { target, key: 'stale' })).details,
      /withheld before launch/,
    );
    assert.equal(calls('turn/start').length, 3);
    assert.equal(calls('thread/start').length, 1);
    assert.ok(
      log().every(
        (c) => !c.method?.startsWith('config/write') && !c.method?.startsWith('account/login'),
      ),
    );
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone New task uses one locally approved checkout, no coordinator and one durable execution', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, state, project, config, call, list } = standaloneSetup(
      f,
      () => bridge!,
    );
    const checkout = join(f.dir, 'separate');
    mkdirSync(checkout);
    const target = 'urdf-raw';
    const enable = () => config('--target', target, '--cwd', checkout);
    const ref = { target, key: 'mr-35' };
    const prompt = 'Review the naming change in MR !35. Do not edit files.';
    const start = (extra: object = {}) => call('start_session', { ...ref, prompt, ...extra });
    const status = () => call('get_session_status', ref);
    const runs = () =>
      f.server.store.db
        .prepare('SELECT json FROM executions')
        .all()
        .map((row) => JSON.parse(String(row.json)) as ExecutionRecord)
        .filter((r) => r.cwd === checkout);
    bridge = await openBridge(paths, grant, key);
    assert.deepEqual(await list(), {
      service: 'online',
      unavailable: 'no-active-target',
      targets: [],
    });
    assert.ok((await start()).error);
    assert.notEqual(enable().status, 0);
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    const saved = enable();
    assert.equal(saved.status, 0, saved.stderr);
    assert.deepEqual((await list()).targets, [
      { target, permissions: ['read-only'], machine: 'fixture' },
    ]);
    for (const bad of [
      { target: project },
      { project },
      { cwd: checkout },
      { sandbox: 'workspace-write' },
      { bypass: true },
      { permission: 'full-access' },
      { permission: 'workspace-write' },
      { op: 'submit' },
      { prompt: 'Bearer abcdef' },
      { prompt: '' },
    ])
      assert.ok((await start(bad)).error);
    assert.ok((await status()).error);
    assert.equal(runs().length, 0);
    const [first, again] = await Promise.all([start(), start()]);
    assert.equal(first.key, ref.key, JSON.stringify(first));
    assert.equal(again.key, ref.key, JSON.stringify(again));
    assert.equal(first.turn, again.turn);
    assert.equal(runs().length, 1);
    const record = await f.ended(runs()[0].id);
    assert.equal(record.status, 'ended', record.error ?? '');
    assert.equal(record.mode, 'new');
    assert.deepEqual(record.turnMetrics?.submitted, {});
    assert.ok(record.sessionId && !f.ids.some((id) => id === record.sessionId));
    assert.equal(record.coordination, undefined);
    assert.deepEqual(record.runSettings, {
      sandbox: 'read-only',
      bypass: false,
      skipGitRepoCheck: false,
    });
    const result = await status();
    assert.equal(result.turnStarted, true);
    assert.equal(result.state, 'ended');
    assert.equal(result.exitCode, 0);
    assert.match(result.details, /short summary/i);
    assert.equal(result.result.text, 'Fixture response');
    for (const value of [checkout, record.sessionId, record.id, key, prompt])
      assert.ok(!JSON.stringify(result).includes(value));
    assert.ok((await start({ prompt: 'Different task' })).error);
    assert.equal(f.events().length, 0);
    const spool = new Spool(paths.spool);
    try {
      for (let batch = spool.batch(); batch.length; batch = spool.batch()) {
        f.server.store.ingest('local', batch);
        spool.ack(batch.map((e) => e.id));
      }
    } finally {
      spool.close();
    }
    const tasks = (
      await f.server.app.inject({ url: '/api/snapshot', headers: f.headers })
    ).json<Snapshot>().tasks;
    const task = tasks.find((t) => t.id === record.taskId);
    assert.ok(task && !task.coordination);
    assert.equal(task?.title, result.title);
    assert.equal(task?.workingDirectory, checkout);
    await bridge.close();
    bridge = undefined;
    await f.restart();
    bridge = await openBridge(paths, grant, key);
    // Simulate a lost launch response. Recover by key after both services
    // restart, then replay the identical request without creating a new task.
    assert.deepEqual(await status(), result);
    assert.deepEqual(await start(), result);
    assert.equal(runs().length, 1);
    assert.equal(runs()[0].taskId, record.taskId);
    assert.equal(f.events().length, 0);
    const file = join(state, 'session.json');
    chmodSync(file, 0o644);
    assert.ok((await start({ key: 'wrong-mode' })).error);
    chmodSync(file, 0o600);
    writeFileSync(join(checkout, 'wrong-sandbox'), '');
    const denied = await start({ key: 'sandbox-check' });
    assert.equal(denied.state, 'starting');
    const withheld = await f.ended(runs().find((r) => r.id !== record.id)!.id);
    assert.equal(withheld.turnStarted, false);
    assert.equal(withheld.status, 'failed');
    assert.equal(config('--disable').status, 0);
    assert.deepEqual((await list()).targets, []);
    assert.ok((await start({ key: 'revoked' })).error);
    assert.ok((await status()).error);
    assert.equal(runs().length, 2);
    rmSync(join(checkout, 'wrong-sandbox'));
    const optIn = config('--target', target, '--cwd', checkout, '--max-permission', 'full-access');
    assert.equal(optIn.status, 0, optIn.stderr);
    const permissions = ['read-only', 'workspace-write', 'full-access'];
    assert.deepEqual((await list()).targets[0].permissions, permissions);
    const listSessions = () => call('list_sessions', { target });
    assert.deepEqual(
      (await listSessions()).sessions.map((s: any) => s.session),
      [result.session],
    );
    const resume = (permission: string, extra: object = {}) =>
      call('resume_session', {
        target,
        key: 'continue-' + permission,
        session: result.session,
        permission,
        prompt: 'Continue the review',
        ...extra,
      });
    assert.ok((await resume('read-only', { session: f.W.thread })).error);
    assert.ok((await resume('read-only', { session: 'l-' + '0'.repeat(32) })).error);
    assert.ok((await resume('read-only', { target: 'elsewhere' })).error);
    assert.ok((await resume('read-only', { key: ref.key })).error);
    assert.equal(runs().length, 2);
    for (const permission of permissions) {
      for (const mode of ['new', 'resume']) {
        const before = runs().length;
        const launch = () =>
          mode === 'new' ? start({ key: 'new-' + permission, permission }) : resume(permission);
        const receipt = await launch();
        assert.equal(receipt.mode, mode, JSON.stringify(receipt));
        assert.equal(receipt.permission, permission);
        assert.equal(runs().length, before + 1);
        const sent = await f.ended(runs().at(-1)!.id);
        assert.equal(sent.status, 'ended', sent.error ?? JSON.stringify(sent));
        assert.equal(sent.turnStarted, true);
        assert.equal(sent.runSettings!.bypass, permission === 'full-access');
        assert.equal(
          sent.runSettings!.sandbox,
          permission === 'read-only' ? 'read-only' : 'workspace-write',
        );
        assert.equal(sent.sessionId === record.sessionId, mode === 'resume');
        assert.equal(sent.coordination, undefined);
        const after = await call('get_session_status', { target, key: receipt.key });
        assert.equal(after.state, 'ended');
        assert.equal(after.session === result.session, mode === 'resume');
        assert.deepEqual(await launch(), after);
        assert.equal(runs().length, before + 1);
      }
    }
    assert.equal(f.events().length, 0);
    assert.equal((await listSessions()).sessions.length, 4);
    const settings = await f.server.app.inject({
      url: '/api/executions?sessionId=' + record.sessionId,
      headers: f.headers,
    });
    assert.deepEqual(settings.json().replySettings, {
      bypass: false,
      skipGitRepoCheck: false,
      sandbox: 'read-only',
    });
    const existing = randomUUID();
    const catalog = (thread: string, changes: object = {}) => {
      const entry = {
        id: thread,
        updatedAt: new Date().toISOString(),
        archived: false,
        cwd: checkout,
        machine: 'fixture',
        ...changes,
      };
      f.server.store.db
        .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
        .run('local', thread, entry.updatedAt, JSON.stringify(entry), 'scan', entry.updatedAt);
    };
    catalog(existing);
    catalog(f.W.thread);
    catalog(randomUUID(), { archived: true });
    catalog(randomUUID(), { cwd: f.A.profile.cwd });
    catalog(randomUUID(), { machine: 'another' });
    catalog(randomUUID(), { subagent: { parentThreadId: existing } });
    const sessions = await listSessions();
    assert.equal(sessions.sessions.length, 5);
    assert.ok(!JSON.stringify(sessions).includes(existing));
    const other = sessions.sessions[0].session;
    // The saved catalog alone cannot override a conflicting native directory.
    await resume('read-only', { session: other, key: 'wrong-directory' });
    const wrong = await f.ended(runs().at(-1)!.id);
    assert.equal(wrong.turnStarted, false);
    assert.match(wrong.error ?? '', /directory changed/);
    process.env.CODEX_STATUS_FIXTURE_CWD = checkout;
    assert.equal(
      (await resume('read-only', { session: other, key: 'existing-turn' })).mode,
      'resume',
    );
    const resumed = await f.ended(runs().at(-1)!.id);
    assert.equal(resumed.sessionId, existing);
    assert.equal(resumed.turnStarted, true, resumed.error ?? '');
    const held = await resume('workspace-write', { key: 'held', prompt: 'WAIT_FOR_STOP' });
    assert.equal(held.mode, 'resume');
    const active = runs().at(-1)!.id;
    await f.control(active);
    const count = runs().length;
    assert.ok((await resume('read-only', { key: 'busy' })).error);
    assert.ok((await start({ key: 'concurrent', permission: 'workspace-write' })).error);
    assert.equal(runs().length, count);
    await f.stop(active);
    const grantFile = join(state, 'grant.json');
    writeFileSync(grantFile, JSON.stringify({ ...grant, id: randomUUID() }));
    assert.ok(
      (
        await f.post(
          '/api/coordination/dot',
          { op: 'start_session', project, target, key: 'old-grant', prompt },
          { authorization: 'Bearer ' + key },
        )
      ).statusCode === 403,
    );
    assert.equal(f.events().length, 0);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone projects keep independent permissions, sessions and request keys across restarts and selective removal', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, state, config, call, list } = standaloneSetup(f, () => bridge!);
    const repo = (name: string) => {
      const dir = join(f.dir, name);
      assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
      return dir;
    };
    const a = repo('first'),
      b = repo('second');
    const file = join(state, 'session.json');
    const args = (name: string, cwd: string, maximum = 'read-only') => [
      '--target',
      name,
      '--cwd',
      cwd,
      '--max-permission',
      maximum,
    ];
    const admin = (...args: string[]) => {
      const p = config(...args);
      assert.equal(p.status, 0, p.stderr);
    };
    const ref = (target: string) => ({ target, key: 'shared' });
    const status = (target: string) => call('get_session_status', ref(target));
    const sessions = async (target: string) => (await call('list_sessions', { target })).sessions;
    const launch = (target: string, permission = 'read-only') =>
      call('start_session', { ...ref(target), permission, prompt: 'WAIT_FOR_STOP' });
    const executions = () =>
      f.server.store.db
        .prepare('SELECT json FROM executions ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(String(row.json)) as ExecutionRecord)
        .filter((r) => r.standaloneDot);
    const one = { target: 'alpha', permissions: ['read-only'], machine: 'fixture' };
    const two = {
      target: 'beta',
      permissions: ['read-only', 'workspace-write'],
      machine: 'fixture',
    };
    admin(...args('alpha', a));
    const legacy = readFileSync(file, 'utf8');
    assert.equal(JSON.parse(legacy).name, 'alpha');
    bridge = await openBridge(paths, grant, key);
    assert.deepEqual((await list()).targets, [one]);
    assert.equal(readFileSync(file, 'utf8'), legacy);
    assert.equal((await launch('alpha')).state, 'starting');
    const first = executions()[0];
    await f.control(first.id);
    admin(...args('beta', b, 'workspace-write'));
    admin(...args('beta', b, 'workspace-write'));
    assert.equal(statSync(file).mode & 0o077, 0);
    assert.deepEqual((await list()).targets, [one, two]);
    // Neither a duplicate name nor a second alias can silently raise access.
    for (const options of [
      args('alpha', b),
      args('alpha', a, 'full-access'),
      args('copy', a),
      ['--disable', '--target', 'missing'],
    ])
      assert.notEqual(config(...options).status, 0);
    assert.ok((await launch('alpha', 'workspace-write')).error);
    assert.ok((await launch('beta', 'full-access')).error);
    assert.ok((await status('beta')).error);
    assert.ok((await call('start_session', { key: 'unspecified', prompt: 'check' })).error);
    assert.equal((await launch('beta', 'workspace-write')).state, 'starting');
    const second = executions()[1];
    await f.control(second.id);
    await until(() => executions().every((r) => r.turnStarted), 'both independent turns started');
    const left = await status('alpha'),
      right = await status('beta');
    assert.equal(left.permission, 'read-only');
    assert.equal(right.permission, 'workspace-write');
    assert.ok(left.session && right.session && left.session !== right.session);
    assert.deepEqual(
      executions().map((r) => r.cwd),
      [a, b],
    );
    assert.equal((await launch('alpha')).session, left.session);
    assert.equal((await launch('beta', 'workspace-write')).session, right.session);
    assert.equal(executions().length, 2);
    await f.stop(first.id);
    await f.stop(second.id);
    await bridge.close();
    bridge = undefined;
    await f.restart();
    bridge = await openBridge(paths, grant, key);
    assert.deepEqual((await list()).targets, [one, two]);
    assert.deepEqual(
      (await sessions('alpha')).map((r: any) => r.session),
      [left.session],
    );
    assert.deepEqual(
      (await sessions('beta')).map((r: any) => r.session),
      [right.session],
    );
    const resume = (target: string, session: string) =>
      call('resume_session', { target, session, prompt: 'Continue the review', key: 'next' });
    assert.ok((await resume('alpha', right.session)).error);
    assert.ok((await resume('beta', left.session)).error);
    assert.equal(executions().length, 2);
    const moved = a + '-saved';
    renameSync(a, moved);
    mkdirSync(a);
    assert.deepEqual((await list()).targets, [two]);
    assert.ok((await status('alpha')).error);
    assert.equal((await status('beta')).session, right.session);
    rmSync(a, { recursive: true });
    renameSync(moved, a);
    assert.deepEqual((await list()).targets, [one, two]);
    admin('--disable', '--target', 'alpha');
    assert.deepEqual((await list()).targets, [two]);
    assert.ok((await resume('alpha', left.session)).error);
    assert.ok((await status('alpha')).error);
    assert.equal((await status('beta')).session, right.session);
    assert.equal((await resume('beta', right.session)).mode, 'resume');
    const continued = await f.ended(executions()[2].id);
    assert.equal(continued.status, 'ended', continued.error ?? '');
    assert.equal(continued.sessionId, f.rec(second.id)?.sessionId);
    assert.equal(continued.cwd, b);
    assert.equal(f.events().length, 0);
    admin(...args('alpha', a));
    admin('--disable');
    assert.deepEqual((await list()).targets, []);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone folder picker starts and resumes in unregistered folders without leaking or replacing a named checkout', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, state, config, call, list } = standaloneSetup(f, () => bridge!);
    const root = join(f.dir, 'home');
    const notes = join(root, 'teams', '测试 A');
    const repo = join(root, 'teams', 'checkout');
    mkdirSync(notes, { recursive: true });
    mkdirSync(join(root, '.private'));
    mkdirSync(join(root, 'many'));
    for (let i = 0; i < 61; i++) mkdirSync(join(root, 'many', 'dir-' + i));
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    mkdirSync(join(repo, 'nested'));
    writeFileSync(join(root, 'secret.txt'), 'hidden');
    symlinkSync(f.dir, join(root, 'outside'));
    symlinkSync(notes, join(root, 'alias'));
    const configure = (...a: string[]) => {
      const result = config(...a);
      assert.equal(result.status, 0, result.stderr);
    };
    const browse = (path?: string, offset?: number) =>
      call('list_session_folders', { path, offset });
    const reviewKey = 'Codex-status-architecture-review-2026-12-22';
    assert.equal(reviewKey.length, 43);
    const launch = (target: string, permission?: string) =>
      call('start_session', {
        target,
        key: reviewKey,
        prompt:
          'Use Codex Status to start a new read-only session in /home/dev/projects/codex-status. Review the project architecture and identify three potential improvements. Do not modify any files. Tell me when the session starts.',
        permission,
      });
    const runs = () =>
      f.server.store.db
        .prepare('SELECT json FROM executions ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(String(row.json)) as ExecutionRecord)
        .filter((r) => r.standaloneDot);
    bridge = await openBridge(paths, grant, key);
    assert.ok((await browse()).error);
    const enable = ['--browse', '--cwd', root];
    for (const bad of [
      [...enable, '--max-permission', 'invalid'],
      [...enable, '--target', 'name'],
      ['--browse', '--cwd', grant.cwd],
      ['--browse', '--cwd', '/'],
    ])
      assert.notEqual(config(...bad).status, 0);
    configure(...enable);
    assert.equal(statSync(join(state, 'folders.json')).mode & 0o077, 0);
    assert.deepEqual(await list(), {
      service: 'online',
      targets: [],
      browse: { machine: 'fixture', tool: 'list_session_folders', maximum: 'read-only' },
    });
    const home = await browse();
    assert.deepEqual(home.folders, ['many', 'teams']);
    assert.equal(home.parent, null);
    assert.equal(home.target, undefined);
    assert.ok(!JSON.stringify(home).includes(f.dir));
    const page = await browse('many');
    assert.equal(page.nextOffset, 50);
    assert.equal(
      new Set([...page.folders, ...(await browse('many', page.nextOffset)).folders]).size,
      61,
    );
    for (const path of [
      '..',
      'teams/../many',
      f.dir,
      'outside',
      'alias',
      '.private',
      'teams/.config',
      'secret.txt',
      'teams/checkout/.git',
      'missing',
    ])
      assert.ok((await browse(path)).error, path);
    const picked = await browse('teams/测试 A');
    assert.equal(picked.parent, 'teams');
    assert.deepEqual(picked.permissions, ['read-only']);
    const { target } = picked;
    assert.equal((await browse(notes)).target, target);
    assert.ok(target.startsWith('@') && !target.includes(root));
    assert.ok((await launch(target, 'workspace-write')).error);
    assert.ok((await launch(target.replace('测试 A', 'checkout'))).error);
    assert.ok((await launch(notes)).error);
    // Never echo the rejected field, even when a key is otherwise a valid label.
    const opaque = 'Ab3x'.repeat(10) + '9Qz';
    for (const [field, value] of [
      ['key', opaque],
      ['key', key],
      ['key', 'review-' + opaque],
      ['key', 'sk-' + 'abcde'.repeat(3)],
      ['key', 'sk-' + reviewKey.slice(3)],
      ['prompt', 'Bearer fake-bearer-value'],
      ['prompt', 'Review ' + opaque],
      ['prompt', 'Review ' + reviewKey],
      ['prompt', 'Check ' + key],
    ]) {
      const rejected = await call('start_session', {
        target,
        key: 'check-1',
        prompt: 'Review architecture',
        [field]: value,
      });
      assert.match(
        rejected.error.message,
        field === 'key' ? /session request key/ : /session prompt/,
      );
      assert.ok(!JSON.stringify(rejected).includes(value));
    }
    assert.equal(runs().length, 0);
    const result = await launch(target);
    assert.equal(result.state, 'starting', JSON.stringify(result));
    assert.equal(result.key, reviewKey);
    const finished = await f.ended(runs()[0].id);
    assert.equal(finished.status, 'ended', finished.error ?? '');
    assert.equal(finished.cwd, notes);
    assert.equal(finished.runSettings?.skipGitRepoCheck, true);
    const session = (await call('get_session_status', { target, key: reviewKey })).session;
    assert.ok(session);
    assert.equal((await launch(target)).session, session);
    assert.equal(runs().length, 1);
    await bridge.close();
    bridge = undefined;
    await f.restart();
    bridge = await openBridge(paths, grant, key);
    assert.equal((await browse(notes)).target, target);
    assert.equal((await call('list_sessions', { target })).sessions[0].session, session);
    const resume = (target: string) =>
      call('resume_session', {
        target,
        session,
        key: reviewKey.toLowerCase().replaceAll('-', '_'),
        prompt: 'Continue here',
      });
    assert.ok((await resume((await browse(repo)).target)).error);
    assert.equal((await resume(target)).mode, 'resume');
    assert.equal((await f.ended(runs()[1].id)).sessionId, finished.sessionId);
    renameSync(notes, notes + '-old');
    mkdirSync(notes);
    assert.ok((await launch(target)).error);
    assert.notEqual((await browse(notes)).target, target);
    configure('--disable', '--browse');
    assert.ok((await browse()).error);
    configure(...enable, '--max-permission', 'workspace-write');
    const before = (await browse(repo)).target;
    configure('--target', 'named', '--cwd', repo);
    assert.equal((await browse(repo)).target, 'named');
    assert.deepEqual((await browse(join(repo, 'nested'))).permissions, ['read-only']);
    assert.ok((await launch(before, 'workspace-write')).error);
    assert.ok((await launch('named', 'workspace-write')).error);
    const fresh = (await browse(notes)).target;
    assert.equal((await launch(fresh, 'workspace-write')).state, 'starting');
    const written = await f.ended(runs()[2].id);
    assert.equal(written.status, 'ended', written.error ?? '');
    assert.equal(written.runSettings?.sandbox, 'workspace-write');
    configure('--disable', '--target', 'named');
    configure(...enable, '--max-permission', 'full-access');
    assert.equal((await browse(notes)).target, fresh);
    assert.ok((await browse(repo)).error);
    assert.ok((await launch(before)).error);
    configure('--disable');
    assert.ok((await browse()).error);
    assert.ok((await launch(fresh)).error);
    assert.equal(runs().length, 3);
    assert.equal(f.events().length, 0);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone local evidence uses a safe view and never credits a closed decision', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call } = standaloneSetup(f, () => bridge!);
    const root = join(f.dir, 'projects');
    const folder = join(root, 'evidence');
    mkdirSync(folder, { recursive: true });
    assert.equal(config('--browse', '--cwd', root).status, 0);
    bridge = await openBridge(paths, grant, key);
    const { target } = await call('list_session_folders', { path: folder });
    const db = f.server.store.db;
    const latest = () =>
      String(
        db
          .prepare(
            "SELECT id FROM executions WHERE json_extract(json,'$.standaloneDot')=1 ORDER BY rowid DESC LIMIT 1",
          )
          .get()!.id,
      );
    const calls = () =>
      readFileSync(join(f.dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const before = calls().filter((c) => c.method === 'turn/start').length;
    const status = (key: string) => call('get_session_status', { target, key });
    let session: string | undefined;
    for (const late of [false, true]) {
      const ref = { target, key: late ? 'socket-check-2' : 'evidence-1' };
      const request = { ...ref, session, prompt: late ? 'ASYNC_EVIDENCE_LATE' : 'ASYNC_EVIDENCE' };
      const op = session ? 'resume_session' : 'start_session';
      const launch = await call(op, request);
      assert.ok(launch.turn);
      const id = latest();
      let info = await status(ref.key);
      for (let i = 0; i < 150 && !info.needsInput; i++) {
        await delay(60);
        info = await status(ref.key);
      }
      assert.ok(info.question, info.details);
      assert.equal(info.decisionState, 'live');
      assert.equal(info.turn, launch.turn);
      if (session) assert.equal(info.session, session);
      session = info.session;
      assert.doesNotMatch(JSON.stringify(info), /canary|trace\.log|\/home\//);
      assert.match(info.question.questions[0].question, /local evidence/i);
      assert.equal(info.question.questions[0].options[0].label, 'Check locally');
      const answer = (answers = [{ option: 0 }] as object[]) =>
        call('answer_session_question', {
          ...ref,
          decision: info.question.decision,
          answers,
          respondent: 'user',
        });
      assert.ok((await answer([{ text: '/home/fixture/canary/trace.log' }])).error);
      const response = await answer();
      assert.equal((await f.ended(id)).status, 'ended');
      const ended = await status(ref.key);
      assert.equal(ended.turn, launch.turn);
      assert.equal(ended.needsInput, false);
      assert.equal(ended.question, undefined);
      assert.doesNotMatch(JSON.stringify(ended), /canary|trace\.log/);
      const again = await answer();
      if (late) {
        assert.match(response.error.message, /not confirmed/i);
        assert.match(again.error.message, /ended/i);
        assert.equal(ended.decisionState, 'ended');
        assert.equal(
          db.prepare('SELECT 1 FROM dot_session_answers WHERE execution=?').get(id),
          undefined,
        );
      } else {
        assert.equal(response.answered, true);
        assert.equal(response.turn, launch.turn);
        assert.equal(ended.decisionState, 'delivered');
        assert.deepEqual(again, response);
        assert.ok((await answer([{ option: 1 }])).error);
      }
      assert.equal((await call(op, request)).turn, launch.turn);
    }
    for (const mode of ['ENDED', 'FAILED']) {
      const key = mode === 'ENDED' ? 'check-3' : 'codex-status-architecture-review-2026-12-22-v2';
      const next = await call('resume_session', {
        target,
        key,
        session,
        prompt: 'ASYNC_CHOICE_' + mode,
      });
      assert.ok(next.turn);
      await f.ended(latest());
      const done = await status(key);
      assert.equal(done.state, mode.toLowerCase());
      assert.equal(done.decisionState, 'ended');
      assert.equal(done.needsInput, false);
      assert.equal(done.question, undefined);
    }
    const starts = calls()
      .filter((c) => c.method === 'turn/start')
      .slice(before);
    assert.equal(starts.length, 4);
    assert.ok(
      starts.every((c) => c.params.input[0].text.includes('keep this turn open until answered')),
    );
    assert.equal(calls().filter((c) => c.method === 'turn/steer').length, 2);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone stacked branch question relays the exact async choices and answers only the current turn', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call } = standaloneSetup(f, () => bridge!);
    const root = join(f.dir, 'projects'),
      folder = join(root, 'stack');
    mkdirSync(folder, { recursive: true });
    assert.equal(config('--browse', '--cwd', root).status, 0);
    bridge = await openBridge(paths, grant, key);
    const { target } = await call('list_session_folders', { path: folder });
    const latest = () =>
      String(
        f.server.store.db
          .prepare(
            "SELECT id FROM executions WHERE json_extract(json,'$.standaloneDot')=1 ORDER BY rowid DESC LIMIT 1",
          )
          .get()!.id,
      );
    const status = (key: string) => call('get_session_status', { target, key });
    const wait = async (key: string) => {
      for (let i = 0; i < 150; i++) {
        const info = await status(key);
        if (info.needsInput) return info;
        await delay(60);
      }
      assert.fail('No live question');
    };
    const start = async (key: string, prompt: string) => {
      const r = await call('start_session', { target, key, prompt });
      assert.ok(r.turn);
      return latest();
    };
    const id = await start('branch', 'ASYNC_STACK');
    const a = await wait('branch');
    assert.ok(a.question, a.details);
    assert.equal(a.question.blocking, false);
    assert.deepEqual(a.question.questions, [
      {
        header: '',
        question:
          'Your no-force-push instructions still apply. Should I make one local merge of the corrected upgrade branch into the stacked feature branch and push normally? Both MRs stay drafts with main untouched.',
        allowText: true,
        options: [
          { option: 0, label: 'Allow one local branch integration only', description: '' },
          { option: 1, label: 'Keep the feature branch on its current base', description: '' },
        ],
      },
    ]);
    assert.match(a.question.decision, /^q-[a-f0-9]{32}$/);
    const other = await start('peer', 'ASYNC_STACK_TEXT');
    const b = await wait('peer');
    assert.notEqual(a.turn, b.turn);
    assert.notEqual(a.question.decision, b.question.decision);
    const answer = (extra: object = {}) =>
      call('answer_session_question', {
        target,
        key: 'branch',
        decision: a.question.decision,
        answers: [{ option: 0 }],
        respondent: 'user',
        ...extra,
      });
    for (const bad of [
      { target: 'other' },
      { key: 'peer' },
      { decision: b.question.decision },
      { answers: [{ option: 2 }] },
      { answers: [{ text: 'git push --force' }] },
      { answers: [{ text: 'Deploy it' }] },
      { answers: [{ text: 'password=hidden' }] },
    ])
      assert.ok((await answer(bad)).error);
    const receipt = await answer();
    assert.equal(receipt.answered, true);
    assert.equal(receipt.respondent, 'user');
    assert.equal(receipt.turn, a.turn);
    assert.equal((await f.ended(id)).status, 'ended');
    const after = await status('branch');
    assert.equal(after.needsInput, false);
    assert.equal(after.turn, a.turn);
    assert.equal(after.result.text, 'Continued on original turn');
    assert.equal(after.question, undefined);
    assert.deepEqual(await answer(), receipt);
    assert.ok((await answer({ respondent: 'dot' })).error);
    assert.ok((await answer({ answers: [{ option: 1 }] })).error);
    assert.deepEqual((await status('peer')).question, b.question);
    const direct = await answer({
      key: 'peer',
      decision: b.question.decision,
      answers: [{ text: 'Keep the current base' }],
      respondent: 'dot',
    });
    assert.equal(direct.respondent, 'dot');
    assert.equal(direct.turn, b.turn);
    assert.equal((await f.ended(other)).status, 'ended');
    const peer = await status('peer');
    assert.equal(peer.turn, b.turn);
    assert.equal(peer.result.text, 'Continued on original turn');
    const log = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    assert.equal(log.filter((c) => c.method === 'turn/steer').length, 2);
    assert.equal(f.events().length, 0);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone turn results, questions, notifications and per-turn permission changes remain isolated on resume', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const { paths, grant, key, config, call, rpc } = standaloneSetup(f, () => bridge!);
    const root = join(f.dir, 'projects');
    const folder = join(root, 'notes');
    mkdirSync(folder, { recursive: true });
    const configure = (limit: string) => {
      const result = config('--browse', '--cwd', root, '--max-permission', limit);
      assert.equal(result.status, 0, result.stderr);
    };
    const observed: any[] = [];
    const open = () =>
      openBridge(paths, grant, key, async (_, packet) => {
        const event = JSON.parse(packet.body);
        if (event.type === 'verification')
          return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
        observed.push(event);
        return { status: 202, body: '' };
      });
    configure('read-only');
    bridge = await open();
    const { instructions } = (await rpc('initialize', { protocolVersion: '2025-11-25' })).result;
    const { tools } = (await rpc('tools/list', {})).result;
    const { events } = (await rpc('events/list', {})).result;
    const guidance = [
      instructions,
      ...['get_session_status', 'get_project_request'].map(
        (name) => tools.find((t: { name: string }) => t.name === name).description,
      ),
      ...['status.session_updated', 'status.request_updated'].map(
        (name) => events.find((e: { name: string }) => e.name === name).description,
      ),
    ];
    for (const message of guidance) {
      assert.match(message, /by default.*short summary/i);
      assert.match(message, /conclusion.*checks.*blockers.*token usage once.*next action/i);
      assert.match(message, /full reply only when the user explicitly asks/i);
      assert.doesNotMatch(message, /report the complete reply/i);
    }
    assert.match(instructions, /result\.nextOffset.*resultOffset.*internally/i);
    const sub = await rpc('events/subscribe', {
      name: 'status.session_updated',
      arguments: { project: grant.project },
      delivery: {
        mode: 'webhook',
        url: 'https://test.chatgpt.com/fixture',
        secret: 'whsec_' + randomBytes(32).toString('base64'),
      },
    });
    assert.ok(sub.result?.id, JSON.stringify(sub.error));
    const browse = () => call('list_session_folders', { path: folder });
    const { target } = await browse();
    const ref = { target, key: 'architecture-1' };
    const status = (key: string) => call('get_session_status', { target, key });
    const latest = () =>
      String(
        f.server.store.db
          .prepare(
            "SELECT id FROM executions WHERE json_extract(json,'$.standaloneDot')=1 ORDER BY rowid DESC LIMIT 1",
          )
          .get()!.id,
      );
    const waitForInput = async (key: string) => {
      for (let i = 0; i < 150; i++) {
        const state = await status(key);
        if (state.needsInput) return state;
        await delay(70);
      }
      assert.fail('Expected a live question');
    };
    const first = await call('start_session', { ...ref, prompt: 'STANDALONE_RESULT' });
    assert.equal(first.permission, 'read-only', JSON.stringify(first));
    assert.equal((await f.ended(latest())).status, 'ended');
    const read = await status(ref.key);
    assert.equal(read.monitoring.active, true);
    assert.equal(read.result.text.length, 8000);
    assert.ok(read.result.truncated);
    assert.match(read.result.text, /^Review done \[REDACTED\]/);
    const page = (resultOffset: number) => call('get_session_status', { ...ref, resultOffset });
    assert.equal(read.result.nextOffset, 8000);
    const middle = await page(read.result.nextOffset);
    assert.equal(middle.result.nextOffset, 15999);
    const last = await page(middle.result.nextOffset);
    assert.equal(last.result.nextOffset, undefined);
    assert.equal(last.result.truncated, false);
    for (const part of [read, middle])
      assert.match(part.details, /resultOffset.*internally.*last page/i);
    assert.match(last.details, /short summary.*full reply only/i);
    assert.equal(last.result.text, '🦀tail');
    assert.equal(last.turn, read.turn);
    assert.deepEqual(last.usage, read.usage);
    assert.equal(
      read.result.text + middle.result.text + last.result.text,
      'Review done [REDACTED] ' +
        ' '.repeat(7970) +
        '[REDACTED]' +
        ' more'.repeat(1599) +
        '.🦀tail',
    );
    for (const bad of [-1, 1.2, 16000, 20000]) assert.ok((await page(bad)).error);
    assert.ok(
      (await call('start_session', { ...ref, prompt: 'STANDALONE_RESULT', resultOffset: 8000 }))
        .error,
    );
    assert.equal(read.usage.totalTokens, 50);
    assert.ok(!JSON.stringify(read).includes('canary'));
    const resume = (key: string, prompt: string, permission?: string) =>
      call('resume_session', { target, session: read.session, key, prompt, permission });
    assert.ok((await resume('second', 'ASK_NATIVE_STANDALONE', 'full-access')).error);
    configure('full-access');
    assert.equal((await browse()).target, target);
    assert.deepEqual((await browse()).permissions, ['read-only', 'workspace-write', 'full-access']);
    const second = await resume('second', 'ASK_NATIVE_STANDALONE', 'full-access');
    assert.equal(second.permission, 'full-access', JSON.stringify(second));
    const info = await waitForInput('second');
    assert.notEqual(info.turn, read.turn);
    assert.equal(info.session, read.session);
    assert.equal(info.result, undefined);
    assert.equal(info.question.questions[0].options[1].label, 'JSON');
    assert.equal(info.question.questions[1].allowText, true);
    assert.ok(!JSON.stringify(info).includes(latest()));
    assert.deepEqual(await status(ref.key), read);
    await until(() => observed.length >= 2, 'completion and question webhook');
    assert.deepEqual(
      observed.map((x) => x.data),
      [
        { project: grant.project, turn: read.turn, status: 'finished' },
        { project: grant.project, turn: info.turn, status: 'question' },
      ],
    );
    const decision = info.question.decision;
    const answers = [{ option: 1 }, { text: 'red trace' }];
    const answer = (extra: object = {}) =>
      call('answer_session_question', {
        target,
        key: 'second',
        decision,
        answers,
        respondent: 'dot',
        ...extra,
      });
    for (const bad of [
      { key: ref.key },
      { decision: 'q-' + '1'.repeat(32) },
      { answers: [{ option: 1 }] },
      { answers: [{ option: 1 }, { text: 'delete it' }] },
      { answers: [{ option: 1 }, { text: key }] },
      { answers: [{ option: 3 }, { text: 'red trace' }] },
    ])
      assert.ok((await answer(bad)).error);
    const receipt = await answer();
    assert.equal(receipt.answered, true, JSON.stringify(receipt));
    assert.ok(!JSON.stringify(receipt).includes('red trace'));
    assert.equal((await f.ended(latest())).status, 'ended');
    assert.equal((await status('second')).result.text, 'Confirmed choice');
    assert.ok((await answer({ answers: [{ option: 0 }, { text: 'green trace' }] })).error);
    await bridge.close();
    bridge = undefined;
    await f.restart();
    bridge = await open();
    assert.deepEqual(await answer(), receipt);
    assert.deepEqual(await status(ref.key), read);
    assert.deepEqual(await page(8000), middle);
    assert.equal((await status('second')).result.text, 'Confirmed choice');
    const third = await resume('third', 'ASYNC_CHOICE_LIVE');
    assert.equal(third.permission, 'read-only');
    const fruit = await waitForInput('third');
    assert.equal(fruit.question.blocking, false);
    assert.equal(
      (
        await answer({
          key: 'third',
          decision: fruit.question.decision,
          answers: [{ option: 1 }],
          respondent: 'user',
        })
      ).answered,
      true,
    );
    assert.equal((await f.ended(latest())).status, 'ended');
    assert.equal((await status('third')).result, undefined);
    configure('workspace-write');
    assert.ok((await resume('fourth', 'NATIVE_QUESTIONS', 'full-access')).error);
    assert.equal(
      (await resume('fourth', 'NATIVE_QUESTIONS', 'workspace-write')).permission,
      'workspace-write',
    );
    const secret = await waitForInput('fourth');
    assert.equal(secret.question, undefined);
    assert.equal(secret.decisionState, 'private');
    assert.ok(!JSON.stringify(secret).includes('Platform'));
    assert.ok((await answer({ key: 'fourth' })).error);
    await f.stop(latest());
    assert.equal((await status('fourth')).result, undefined);
    assert.equal(f.events().length, 0);
    assert.equal(config('--disable', '--browse').status, 0);
    assert.ok((await status(ref.key)).error);
    assert.ok((await answer()).error);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Dot standalone legacy recovery requires the original completed turn and the entire saved prefix', async () => {
  const f = await fixture(2, 2);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  const oldHistory = process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE;
  const oldCwd = process.env.CODEX_STATUS_FIXTURE_CWD;
  try {
    const { paths, grant, key, config, call } = standaloneSetup(f, () => bridge!);
    const root = join(f.dir, 'home'),
      folder = join(root, 'review');
    mkdirSync(folder, { recursive: true });
    assert.equal(config('--browse', '--cwd', root).status, 0);
    bridge = await openBridge(paths, grant, key);
    const { target } = await call('list_session_folders', { path: folder });
    const ref = { target, key: 'legacy-1' };
    const status = (resultOffset = 0) => call('get_session_status', { ...ref, resultOffset });
    await call('start_session', { ...ref, prompt: 'STANDALONE_RESULT' });
    const db = f.server.store.db;
    const row = db.prepare('SELECT execution FROM dot_session_turns').get()!;
    const run = await f.ended(String(row.execution));
    const spool = new Spool(paths.spool);
    try {
      for (let batch = spool.batch(); batch.length; batch = spool.batch()) {
        f.server.store.ingest('local', batch);
        spool.ack(batch.map((e) => e.id));
      }
    } finally {
      spool.close();
    }
    const prefix = (await status()).result.text;
    const { turnId } = db
      .prepare(
        "SELECT json_extract(json,'$.data.turnId') AS turnId FROM events WHERE task=? AND json_extract(json,'$.data.kind')='started'",
      )
      .get(run.taskId!)!;
    db.prepare('UPDATE dot_session_turns SET reply=? WHERE execution=?').run(
      JSON.stringify({ text: prefix, truncated: true }),
      row.execution,
    );
    const history = join(f.dir, 'history.json');
    process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE = history;
    process.env.CODEX_STATUS_FIXTURE_CWD = folder;
    const final = (text: string) => ({ type: 'agentMessage', phase: 'final_answer', text });
    const turn = {
      id: turnId,
      status: 'completed',
      items: [final(prefix + ' original api_key=canary')],
    };
    const save = (entry: unknown) =>
      writeFileSync(
        history,
        JSON.stringify({
          [run.sessionId!]: [
            entry,
            { ...turn, id: randomUUID(), items: [final(prefix + ' later turn')] },
          ],
        }),
      );
    for (const wrong of [
      { ...turn, id: randomUUID() },
      { ...turn, status: 'failed' },
      { ...turn, items: [final('x' + prefix.slice(1) + ' wrong prefix')] },
      { ...turn, items: [{ ...final(prefix + ' wrong item'), phase: 'commentary' }] },
    ]) {
      save(wrong);
      const { result: partial, details } = await status();
      assert.match(details, /incomplete.*only the available text/i);
      assert.equal(partial.text, prefix);
      assert.equal(partial.incomplete, true);
      assert.equal(partial.nextOffset, undefined);
    }
    save(turn);
    const page = (await status()).result;
    assert.equal(page.nextOffset, 8000);
    const last = (await status(page.nextOffset)).result;
    assert.equal(last.text, ' original [REDACTED]');
    assert.equal(last.truncated, false);
    assert.equal(db.prepare('SELECT count(*) n FROM dot_session_turns').get()?.n, 1);
    assert.equal(f.events().length, 0);
  } finally {
    if (oldHistory === undefined) delete process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE;
    else process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE = oldHistory;
    process.env.CODEX_STATUS_FIXTURE_CWD = oldCwd;
    await bridge?.close();
    await f.close();
  }
});

test('Dot automatic assignments are local to one grant and queue once without a dashboard vote', async () => {
  const f = await fixture(1, 2);
  try {
    const { auth, grant, paths, state } = dotSetup(f);
    const { project, group, coordinator, cwd, profileHash } = grant;
    const dir = join(f.dir, '.config/codex-status/dot');
    mkdirSync(dir, { mode: 0o700, recursive: true });
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ ...paths, target: { project, group, coordinator, cwd, profileHash } }),
      { mode: 0o600 },
    );
    const configure = (policy: string, name = project) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'src/server/dot/cli.ts',
          'assignments',
          '--project',
          name,
          '--policy',
          policy,
        ],
        { env: { ...process.env, HOME: f.dir }, encoding: 'utf8' },
      );
    const submit = async (key: string) =>
      (
        await f.post(
          '/api/coordination/dot',
          { project, op: 'submit', key, brief: 'DOT_FIXTURE_EDIT ' + f.W.thread },
          auth,
        )
      ).json();
    const policy = async () =>
      (await f.post('/api/coordination/dot', { project, op: 'check' }, auth)).json()
        .assignmentPolicy;
    const paused = await f.manage('pause');
    const worker = paused.dot!.permissions![f.W.thread];
    assert.equal(await policy(), 'review');
    const setPermission = async (version: number, permission: string) => {
      const result = await f.post('/api/coordination/dot-permission', {
        group,
        action: 'set',
        session: worker.session,
        version,
        permission,
      });
      assert.equal(result.statusCode, 200, result.body);
      return result.json<GroupView>().dot!.permissions![f.W.thread].version;
    };
    const broad = await setPermission(worker.version, 'full-access');
    assert.notEqual(configure('automatic').status, 0);
    worker.version = await setPermission(broad, 'workspace-write');
    assert.equal((await submit('old')).state, 'approval');
    assert.notEqual(configure('automatic', 'wrong').status, 0);
    assert.equal(await policy(), 'review');
    const optIn = configure('automatic');
    assert.equal(optIn.status, 0, optIn.stderr);
    const file = join(state, 'assignments');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(await policy(), 'automatic');
    assert.equal((await submit('old')).state, 'approval');
    const path = join(state, 'grant.json');
    writeFileSync(path, JSON.stringify({ ...grant, id: randomUUID() }));
    assert.equal(await policy(), 'review');
    writeFileSync(path, JSON.stringify(grant));
    chmodSync(file, 0o644);
    assert.equal(await policy(), 'review');
    chmodSync(file, 0o600);
    const held = await submit('held');
    assert.equal(held.state, 'queued');
    assert.equal((await submit('held')).seq, held.seq);
    assert.equal(f.events().filter((x) => x.execution).length, 0);
    assert.equal(configure('review').status, 0);
    await f.manage('resume');
    await until(
      () => f.event('held', 1, 'dot')?.state === 'approval',
      'held request returns for review',
    );
    assert.equal(f.events().filter((x) => x.execution).length, 0);
    await f.manage('pause');
    assert.equal(configure('automatic').status, 0);
    const proposal = {
      project,
      session: worker.session,
      version: worker.version,
      permission: 'full-access',
    };
    const change = (
      await f.post(
        '/api/coordination/dot',
        { op: 'permission', key: 'privilege', ...proposal },
        auth,
      )
    ).json();
    assert.equal(change.state, 'pending');
    assert.equal(await policy(), 'review');
    assert.equal((await submit('pending')).state, 'approval');
    assert.equal(
      (
        await f.post('/api/coordination/dot-permission', {
          group,
          action: 'reject',
          session: worker.session,
          version: worker.version,
          permission: 'full-access',
          proposal: change.seq,
        })
      ).statusCode,
      200,
    );
    assert.equal(await policy(), 'automatic');
    const request = await submit('one');
    assert.equal(request.state, 'queued');
    await f.restart();
    assert.equal((await submit('one')).seq, request.seq);
    const resumed = await f.manage('resume');
    assert.equal(resumed.dot?.assignmentPolicy, 'automatic');
    assert.equal(resumed.dot?.permissions?.[f.W.thread].permission, 'workspace-write');
    await until(
      () => f.event('DOT-EDIT', 1, 'report')?.state === 'ended',
      'automatic worker and coordinator',
    );
    assert.equal(f.event('DOT-EDIT')?.accepted, 1);
    assert.equal(f.events().filter((x) => x.kind === 'dot' && x.execution).length, 1);
    assert.equal((await submit('one')).result.status, 'completed');
    assert.equal(readFileSync(join(f.W.profile.cwd, 'dot-fixture.txt'), 'utf8'), 'fixture change');
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(f.port);
        await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
        await page.getByRole('button', { name: 'Open dashboard' }).click();
        const card = page.getByRole('region', { name: 'Dot · ' + project });
        await card.getByRole('button', { name: 'Review requests' }).click();
        await expect(card).toContainText('New Dot assignments queue automatically');
        await expect(card).toContainText('Accepted');
        await expect(card.getByRole('button', { name: 'Approve and queue' })).toHaveCount(3);
      } finally {
        await browser.close();
      }
    }
  } finally {
    await f.close();
  }
});

test('Dot submits one private brief through MCP, reviewed by A with one slot, a writable worker, one result and no echo', async () => {
  const f = await fixture(1, 2);
  const { paths, grant, key, auth } = dotSetup(f);
  const deliveries: any[] = [];
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  let proxy: ReturnType<typeof spawn> | undefined;
  let browser: import('@playwright/test').Browser | undefined;
  try {
    await f.manage('pause');
    bridge = await openBridge(paths, grant, key, async (_, packet) => {
      const data = JSON.parse(packet.body);
      if (data.type === 'verification')
        return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
      deliveries.push(data);
      return { status: 202, body: '' };
    });
    let url = bridge.address + '/mcp';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (process.env.CODEX_STATUS_DOT_CLIENT) {
      const hint = join(f.dir, 'proxy.json');
      proxy = spawn(
        process.env.CODEX_STATUS_DOT_CLIENT,
        [
          'dev',
          'proxy',
          '--profile-file',
          bridge.config,
          '--duration',
          '90s',
          '--url-file',
          hint,
          '--health-url-file',
          join(bridge.work, 'health'),
        ],
        { env: { PATH: '/usr/bin:/bin', HOME: f.dir }, stdio: 'ignore' },
      );
      url = await until(() => {
        try {
          return JSON.parse(readFileSync(hint, 'utf8')).mcp_url as string;
        } catch {
          return null;
        }
      }, 'local test proxy');
      assert.equal(new URL(url).hostname, '127.0.0.1');
      const health = join(bridge.work, 'health');
      assert.equal(statSync(health).mode & 0o077, 0);
      assert.equal((await fetch(new URL('/health', readFileSync(health, 'utf8').trim()))).ok, true);
    } else headers['x-internal-auth'] = readFileSync(join(bridge.work, 'header.key'), 'utf8');
    const rpc = async (method: string, params: object = {}) => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: randomUUID(), jsonrpc: '2.0', method, params }),
        signal: AbortSignal.timeout(7500),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const project = grant.project;
    const request = { project, key: 'LAB-001-r1', brief: 'DOT_FIXTURE_EDIT ' + f.W.thread };
    const call = async (name: string, args: object) => {
      const res = await rpc('tools/call', { name, arguments: args });
      return res.error ? res : JSON.parse(res.result.content[0].text);
    };
    const submit = (extras: object = {}) => call('submit_project_task', { ...request, ...extras });
    assert.ok(
      (
        await rpc('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'pilot', version: '1' },
        })
      ).result,
    );
    const tools = (await rpc('tools/list')).result.tools;
    assert.deepEqual(
      tools.map((t: any) => t.name),
      [
        'get_project_status',
        'request_session_permission',
        'propose_attachment_handoff',
        'begin_artifact_handoff',
        'finalize_artifact_handoff',
        'get_artifact_handoff_status',
        'get_project_request',
        'submit_project_task',
        'cancel_project_task',
        'answer_project_question',
        'list_session_targets',
        'list_session_folders',
        'list_sessions',
        'get_session_capabilities',
        'start_session',
        'resume_session',
        'get_session_status',
        'answer_session_question',
        'stop_session',
        'mark_session_done',
      ],
    );
    for (const name of ['submit_project_task', 'request_session_permission'])
      assert.equal(
        tools.find((tool: { name: string }) => tool.name === name).annotations.readOnlyHint,
        false,
      );
    assert.equal((await call('get_project_status', { project })).sessions, undefined);
    const sessionView = await call('get_project_status', { project, includeSessions: true });
    assert.equal(sessionView.sessions.length, 2);
    assert.equal(sessionView.sessions[1].profile.model, 'fixture-model');
    assert.deepEqual(
      (await f.call(f.A, ['inspect'])).participants[1].settings,
      sessionView.sessions[1].profile,
    );
    assert.equal((await f.call(f.W, ['inspect'])).participants[0].settings, undefined);
    for (const privateValue of [f.A.thread, f.W.thread, f.dir, key])
      assert.ok(!JSON.stringify(sessionView).includes(privateValue));
    const { session, version } = sessionView.sessions.find((m: any) => m.role === 'worker');
    const proposal = { project, session, version, key: 'PERM-1', permission: 'read-only' };
    const proposed = await call('request_session_permission', proposal);
    assert.equal(proposed.state, 'pending');
    assert.deepEqual(await call('request_session_permission', proposal), proposed);
    assert.ok(
      (await call('request_session_permission', { ...proposal, permission: 'full-access' })).error,
    );
    assert.ok((await call('request_session_permission', { ...proposal, key: 'PERM-2' })).error);
    assert.ok((await call('request_session_permission', { ...proposal, action: 'approve' })).error);
    assert.ok((await submit({ key: proposal.key })).error);
    assert.equal(f.events().length, 0);
    const change = '/api/coordination/dot-permission';
    const vote = {
      group: grant.group,
      action: 'approve',
      version,
      session,
      permission: proposal.permission,
      proposal: proposed.seq,
    };
    assert.ok((await f.post(change, vote, auth)).statusCode >= 400);
    assert.equal(allowedRemoteRequest('POST', change), false);
    for (const header of [
      'x-codex-remote-internal',
      'forwarded',
      'x-forwarded-for',
      'cf-connecting-ip',
    ]) {
      assert.equal(
        (await f.post(change, vote, { ...f.headers, [header]: 'stub' })).statusCode,
        403,
      );
    }
    assert.equal((await f.post(change, { ...vote, permission: 'full-access' })).statusCode, 409);
    await f.restart();
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.goto(f.port);
      await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
      await page.getByRole('button', { name: 'Open dashboard' }).click();
      await page.getByRole('button', { name: 'Manage enrollment', exact: true }).click();
      const worker = page.getByRole('group', {
        name: 'Workflow permissions for worker · ' + session,
      });
      await expect(worker).toContainText(proposal.key);
      page.once('dialog', (d) => d.accept());
      await worker.getByRole('button', { name: 'Approve permission' }).click();
      const options = worker.getByRole('combobox');
      await expect(options).toHaveValue('read-only');
      await options.selectOption('full-access');
      await expect(worker).toContainText('Files outside this project');
      page.once('dialog', (d) => d.dismiss());
      await worker.getByRole('button', { name: 'Apply permission' }).click();
      await expect(worker).toContainText('Workflow access · Read only');
      await options.selectOption('workspace-write');
      page.once('dialog', (d) => d.accept());
      await worker.getByRole('button', { name: 'Apply permission' }).click();
      await expect(worker).toContainText('Workflow access · Project write access');
      assert.equal(await worker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
      await browser.close();
      browser = undefined;
    } else {
      assert.equal((await f.post(change, vote)).statusCode, 200);
      assert.equal(
        (
          await f.post(change, {
            group: grant.group,
            action: 'set',
            session,
            version: proposed.seq,
            permission: 'workspace-write',
          })
        ).statusCode,
        200,
      );
    }
    assert.equal((await f.post(change, vote)).statusCode, 409);
    assert.equal(
      (await call('get_project_request', { project, key: proposal.key })).state,
      'approved',
    );
    assert.equal(
      (await call('get_project_status', { project, includeSessions: true })).sessions[1].permission,
      'workspace-write',
    );
    assert.equal(f.events().length, 0);
    assert.equal(deliveries.length, 0);
    assert.deepEqual(
      (await rpc('events/list')).result.events.map((e: any) => e.name),
      ['status.attention_required', 'status.request_updated', 'status.session_updated'],
    );
    const sub = await rpc('events/subscribe', {
      name: 'status.request_updated',
      arguments: { project },
      delivery: {
        mode: 'webhook',
        url: 'https://test.chatgpt.com/fixture',
        secret: 'whsec_' + randomBytes(32).toString('base64'),
      },
    });
    assert.ok(sub.result.id);
    for (const extra of [
      { project: 'elsewhere' },
      { group: grant.group },
      { cwd: f.dir },
      { bypass: true },
      { op: 'check' },
      { sessionId: f.A.thread },
      { brief: 'api_key=sk-redactedcanary1234' },
    ])
      assert.ok((await submit(extra)).error);
    const [one, duplicate] = await Promise.all([submit(), submit()]);
    assert.deepEqual(duplicate, one);
    assert.equal(one.state, 'approval');
    assert.equal(one.execution, null);
    assert.ok(!JSON.stringify(one).includes(request.brief));
    const get = async (url: string, headers = f.headers) => f.server.app.inject({ url, headers });
    const snapshot = (await get('/api/snapshot')).json<Snapshot>();
    const shortPath = '/api/snapshot?tasksSince=' + snapshot.taskToken;
    const reviewPath = '/api/coordination?dot=' + grant.group;
    const viewer = {
      authorization: 'Bearer ' + (await createAuth(f.config).issue(undefined, 'viewer')),
    };
    assert.equal((await get(shortPath, viewer)).json().dot, undefined);
    assert.equal((await get(reviewPath, viewer)).statusCode, 403);
    assert.equal((await get('/api/coordination?dot=' + randomUUID())).statusCode, 409);
    assert.equal((await get(shortPath)).json().tasks, undefined);
    assert.equal((await get(shortPath)).json().dot.approvals, 1);
    assert.equal(snapshot.dot?.project, project);
    assert.equal(snapshot.dot?.latest?.status, 'approval');
    assert.ok(JSON.stringify(snapshot.dot).length < 512);
    for (const sensitive of [request.brief, grant.id, key, f.A.thread, f.dir])
      assert.ok(!JSON.stringify(snapshot.dot).includes(sensitive));
    const details = (await get(reviewPath)).json();
    assert.equal(details.dot.requests[0].brief, request.brief);
    assert.equal(details.messages, undefined);
    assert.equal(details.participants, undefined);
    assert.equal(details.paused, true);
    assert.ok((await submit({ brief: 'changed' })).error);
    const decision = { group: f.view.group, seq: one.seq, action: 'approve' };
    const endpoint = '/api/coordination/dot-decision';
    assert.ok((await f.post(endpoint, decision, auth)).statusCode >= 400);
    assert.equal(allowedRemoteRequest('POST', '/api/coordination/dot'), false);
    assert.equal(allowedRemoteRequest('POST', endpoint), true);
    await assert.rejects(
      f.call(f.W, ['dot-result', request.key, 'completed'], 'wrong owner'),
      /Coordinator access/,
    );
    await assert.rejects(
      f.call(f.A, ['dot-result', request.key, 'completed'], 'premature'),
      /no started/,
    );
    await f.restart();
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.goto(f.port);
      await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
      await page.getByRole('button', { name: 'Open dashboard' }).click();
      const overview = page.getByRole('region', { name: 'Dot · ' + project });
      await expect(overview).toContainText('1 awaiting approval');
      await expect(overview).not.toContainText(request.brief);
      await overview.getByRole('button', { name: 'Review requests' }).click();
      const panel = page.getByRole('region', { name: 'Dot requests' });
      await expect(panel).toContainText(request.brief);
      await expect(panel).toContainText('Project write access');
      await expect(overview).toContainText('Dispatch paused');
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 860 });
        assert.ok(
          await overview.evaluate(
            (el) =>
              el.scrollWidth <= el.clientWidth + 1 &&
              el.getBoundingClientRect().right <= innerWidth + 1,
          ),
        );
      }
      page.once('dialog', (d) => d.dismiss());
      await panel.getByRole('button', { name: 'Approve and queue' }).click();
      assert.equal((await submit()).state, 'approval');
      page.once('dialog', (d) => d.accept());
      await panel.getByRole('button', { name: 'Approve and queue' }).click();
      await expect(panel).toContainText('Queued');
      await expect(overview.locator('.dot-status')).toContainText('Queued');
    } else assert.equal((await f.post(endpoint, decision)).statusCode, 200);
    assert.equal((await f.post(endpoint, decision)).statusCode, 409);
    assert.equal((await submit()).state, 'queued');
    await delay(1000);
    assert.equal(f.events().length, 1);
    assert.equal(f.events()[0].execution, null);
    await f.manage('resume');
    await until(
      () => deliveries.find((d) => d.data.status === 'completed'),
      'verified result callback',
    );
    const status = await call('get_project_request', { project, key: request.key });
    assert.equal(status.result.status, 'completed');
    assert.equal(status.state, 'ended');
    assert.equal(status.result.text, 'Fixture edit checked. No hardware tests.');
    const finalSummary = (await get(shortPath)).json().dot;
    assert.equal(finalSummary.approvals, 0);
    assert.equal(finalSummary.latest.status, 'completed');
    assert.ok(!JSON.stringify(finalSummary).includes(status.result.text));
    const log = (await get(reviewPath)).json().dot.results;
    assert.deepEqual(
      log.map((n: { status: string }) => n.status),
      ['completed', 'delegated'],
    );
    if (browser) {
      const { expect } = await import('@playwright/test');
      const page = browser.contexts()[0].pages()[0];
      const overview = page.getByRole('region', { name: 'Dot · ' + project });
      await expect(overview.locator('.dot-status')).toContainText('Completed');
      await overview.locator('summary').filter({ hasText: 'Completed' }).click({ timeout: 10000 });
      await expect(overview).toContainText(status.result.text);
      await expect(overview.locator('.dot-worker')).toContainText('DOT-EDIT');
      await expect(overview.locator('.dot-worker')).toContainText('Accepted');
      await expect(overview.getByRole('button', { name: 'Approve and queue' })).toHaveCount(0);
    }
    assert.equal(f.rec(status.execution)?.sessionId, f.A.thread);
    assert.equal(f.rec(status.execution)?.runSettings?.bypass, false);
    assert.equal(f.rec(status.execution)?.cwd, f.A.profile.cwd);
    assert.equal(readFileSync(join(f.W.profile.cwd, 'dot-fixture.txt'), 'utf8'), 'fixture change');
    assert.deepEqual(
      deliveries.map((item) => item.data.status),
      ['delegated', 'completed'],
    );
    assert.equal(f.event('DOT-EDIT')?.accepted, 1);
    assert.equal((await call('get_project_status', { project })).tasks[0].accepted, true);
    assert.deepEqual(await submit(), status);
    await until(() => f.event('DOT-EDIT', 1, 'report')?.state === 'ended', 'review ended');
    assert.equal(f.events().filter((m) => m.execution).length, 3);
    assert.equal(f.events().filter((m) => m.kind === 'dot-result').length, 2);
    await assert.rejects(
      f.call(f.A, ['dot-result', request.key, 'failed'], 'stale'),
      /final result/,
    );
    for (const privateValue of [key, f.dir, f.A.thread, f.W.thread, request.brief])
      assert.ok(!JSON.stringify(deliveries).includes(privateValue));
    if (browser && process.env.CODEX_STATUS_DOT_RELAY === '1') {
      await f.manage('pause');
      const next = await submit({
        key: 'LAB-002-r1',
        brief: 'Check the next fixture task on the worker branch. Preserve existing files.',
      });
      assert.equal(next.state, 'approval');
      const { expect } = await import('@playwright/test');
      const { githubFixture, localRelay, login, post } = await import('./remote-harness.js');
      const github = githubFixture();
      const relay = await localRelay(join(f.dir, 'relay'), github, 0, true);
      try {
        const cookie = await login(relay.origin, github, { id: 104, login: 'dot-lab' });
        const remote = f.server.remote;
        const pair = (await remote.startPair(relay.origin)).pairing!;
        assert.equal(
          (await post(relay.origin, '/remote/enrollment/claim', { code: pair.code }, cookie))
            .status,
          200,
        );
        await remote.confirm(pair.id, 'github:104');
        await until(() => remote.status().state === 'connected', 'remote Dot review');
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        await context.addCookies([
          {
            name: 'dev_codex_account',
            value: cookie.split('=')[1],
            url: relay.origin,
            httpOnly: true,
            sameSite: 'Strict',
          },
        ]);
        const phone = await context.newPage();
        await phone.goto(relay.origin + '/#all-pcs');
        const card = phone.getByRole('region', { name: 'Dot · ' + project + ' on fixture' });
        await card.getByRole('button', { name: 'Review requests' }).click({ timeout: 10000 });
        await expect(card).toContainText('LAB-002-r1');
        await expect(card.locator('.dot-worker')).toContainText('DOT-EDIT');
        await card.locator('summary').filter({ hasText: 'Completed' }).click();
        await expect(card).toContainText(status.result.text);
        await expect(card.getByRole('button', { name: 'Approve permission' })).toHaveCount(0);
        assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        if (process.env.CODEX_STATUS_DOT_SCREENSHOT)
          await card.screenshot({ path: process.env.CODEX_STATUS_DOT_SCREENSHOT });
        phone.once('dialog', (d) => d.accept());
        await card.getByRole('button', { name: 'Approve and queue' }).click();
        await expect(card).toContainText('Queued');
        await card.getByRole('button', { name: 'Decline request' }).click();
        await expect(card).toContainText('Declined');
        assert.equal(f.events().filter((m) => m.execution).length, 3);
        await context.close();
        await remote.disable();
      } finally {
        await relay.mf.dispose();
      }
    }
  } finally {
    proxy?.kill();
    await browser?.close();
    await bridge?.close();
    await f.close();
  }
});

test('Reviewed permissions target just one idle enrolled session and never broaden manual resumes', async () => {
  const f = await fixture(1, 3);
  try {
    const { grant, auth, state } = dotSetup(f);
    const group = grant.group;
    const view = () => f.manage('pause');
    const before = await view();
    const [lead, worker, third] = f.ids.map((id) => before.dot!.permissions![id]);
    const url = '/api/coordination/dot-permission';
    const set = (session: string, version: number, permission: string) =>
      f.post(url, { action: 'set', group, session, version, permission });
    const propose = (permission: string, key: string) =>
      f.post(
        '/api/coordination/dot',
        {
          op: 'permission',
          project: grant.project,
          session: worker.session,
          key,
          version: 0,
          permission,
        },
        auth,
      );
    const r = (await propose('full-access', 'review-perm')).json();
    const decision = {
      group,
      session: worker.session,
      version: 0,
      permission: 'full-access',
      proposal: r.seq,
      action: 'reject',
    };
    assert.equal((await f.post(url, decision)).statusCode, 200);
    assert.equal((await propose('full-access', 'review-perm')).json().state, 'rejected');
    assert.equal((await f.post(url, { ...decision, action: 'approve' })).statusCode, 409);
    assert.equal((await set(lead.session, 0, 'read-only')).statusCode, 200);
    assert.equal((await set(worker.session, 0, 'full-access')).statusCode, 200);
    assert.equal((await set(worker.session, 0, 'read-only')).statusCode, 409);
    assert.equal((await set(third.session, 0, 'workspace-write')).statusCode, 200);
    const now = (await view()).dot!.permissions!;
    assert.equal(now[f.A.thread].permission, 'read-only');
    assert.equal(now[f.W.thread].permission, 'full-access');
    assert.equal(now[f.ids[2]].permission, 'workspace-write');
    assert.equal(f.events().length, 0);
    await f.call(f.A, ['submit', f.W.thread, 'PERM', '1'], 'FIXTURE_REPORT');
    assert.equal((await set(worker.session, now[f.W.thread].version, 'read-only')).statusCode, 409);
    await f.restart();
    await f.manage('resume');
    await until(() => f.event('PERM', 1, 'report')?.state === 'ended', 'review returned');
    const run = f.rec(String(f.event('PERM')?.execution))!;
    const review = f.rec(String(f.event('PERM', 1, 'report')?.execution))!;
    assert.equal(run.runSettings?.bypass, true);
    assert.equal(run.runSettings?.serviceTier, 'fast');
    assert.equal(run.model, 'fixture-model');
    assert.equal(run.reasoningEffort, 'high');
    assert.equal(review.runSettings?.bypass, false);
    assert.equal(review.runSettings?.sandbox, 'read-only');
    assert.equal(run.coordination?.dotPermission, now[f.W.thread].version);
    const manual = await f.server.app.inject({
      url: '/api/executions?sessionId=' + f.W.thread,
      headers: f.headers,
    });
    assert.equal(manual.json().replySettings.bypass, false);
    const latest = (await view()).dot!.permissions![f.W.thread];
    assert.equal((await set(worker.session, latest.version, 'workspace-write')).statusCode, 200);
    rmSync(join(state, 'grant.json'));
    assert.equal((await set(lead.session, now[f.A.thread].version, 'full-access')).statusCode, 403);
    assert.equal((await view()).dot, undefined);
  } finally {
    await f.close();
  }
});

test('App Server must confirm the reviewed sandbox before starting a worker turn', async () => {
  const f = await fixture(1, 2);
  try {
    const { grant } = dotSetup(f);
    const info = (await f.manage('pause')).dot!.permissions![f.W.thread];
    const apply = () =>
      f.post('/api/coordination/dot-permission', {
        group: grant.group,
        action: 'set',
        session: info.session,
        version: 0,
        permission: 'read-only',
      });
    const run = await f.launch(f.W.thread, 'WAIT_FOR_STOP');
    await f.control(run);
    assert.equal((await apply()).statusCode, 409);
    await f.stop(run);
    await until(() => f.rec(run)?.status === 'stopped', 'worker stopped');
    assert.equal((await apply()).statusCode, 200);
    writeFileSync(join(f.dir, 'mismatch-sandbox'), '');
    await f.call(f.A, ['submit', f.W.thread, 'GUARD', '1'], 'FIXTURE_REPORT');
    await f.manage('resume');
    const row = await until(() => {
      const r = f.event('GUARD');
      return r?.execution && f.rec(String(r.execution))?.status === 'failed' ? r : undefined;
    }, 'permission mismatch');
    assert.equal(f.rec(String(row.execution))?.turnStarted, false);
    assert.equal(f.event('GUARD', 1, 'report'), undefined);
  } finally {
    await f.close();
  }
});

test('Queued permission choices fail closed on disconnect and read-only participants cannot take another writer’s checkout', async () => {
  const f = await fixture(1, 3);
  try {
    const { grant, state } = dotSetup(f);
    const db = f.server.store.db;
    const group = grant.group;
    const third = f.ids[2];
    db.prepare("UPDATE coord_members SET profile=json_set(profile,'$.cwd',?) WHERE thread=?").run(
      f.W.profile.cwd,
      third,
    );
    const view = await f.manage('pause');
    const permissions = view.dot!.permissions!;
    const set = (id: string, permission: string) =>
      f.post('/api/coordination/dot-permission', {
        group,
        action: 'set',
        session: permissions[id].session,
        version: 0,
        permission,
      });
    assert.equal((await set(third, 'full-access')).statusCode, 409);
    assert.equal((await set(f.W.thread, 'read-only')).statusCode, 200);
    await f.call(f.A, ['submit', f.W.thread, 'REVOKED', '1'], 'Do not dispatch.');
    rmSync(join(state, 'grant.json'));
    await f.manage('resume');
    await until(() => f.event('REVOKED')?.state === 'needs-setup', 'withdrawn policy');
    assert.equal(f.event('REVOKED')?.execution, null);
  } finally {
    await f.close();
  }
});

test('Dot direct requests respect pause, fail closed on grant withdrawal and do not infer success', async () => {
  const f = await fixture(1, 2);
  try {
    await f.manage('pause');
    const { auth, state, grant } = dotSetup(f, 'direct');
    const post = (key: string, headers = auth) =>
      f.post(
        '/api/coordination/dot',
        { op: 'submit', project: grant.project, key, brief: 'Check fixture only' },
        headers,
      );
    assert.equal((await post('brief', { authorization: 'Bearer invalid' })).statusCode, 403);
    assert.equal(
      (
        await f.post(
          '/api/coordination/dot',
          {
            op: 'permission',
            project: grant.project,
            key: 'p',
            session: 's-' + 'a'.repeat(24),
            version: 0,
            permission: 'full-access',
          },
          auth,
        )
      ).statusCode,
      403,
    );
    const first = (await post('brief')).json();
    assert.equal(first.state, 'queued');
    assert.equal(first.execution, null);
    await f.manage('resume');
    await until(() => f.event('brief', 1, 'dot')?.state === 'ended', 'coordinator finish');
    const done = (await post('brief')).json();
    assert.equal(done.result.status, 'needs-report');
    await f.manage('pause');
    for (let i = 0; i < 5; i++) assert.equal((await post('next' + i)).json().state, 'queued');
    assert.equal((await post('too-many')).statusCode, 409);
    const r = f.event('next0', 1, 'dot')!;
    assert.equal(
      (
        await f.post('/api/coordination/dot-decision', {
          group: f.view.group,
          seq: r.seq,
          action: 'reject',
        })
      ).statusCode,
      200,
    );
    assert.equal((await post('next0')).json().result.status, 'rejected');
    rmSync(join(state, 'grant.json'));
    assert.equal((await post('next1')).statusCode, 403);
    await f.manage('resume');
    await until(() => f.event('next4', 1, 'dot')?.state === 'needs-setup', 'withdrawn grant');
    assert.equal(f.events().filter((m) => m.execution).length, 1);
  } finally {
    await f.close();
  }
});

test('scoped stdio reporting gates a new writable worker and binds each subsequent revision', async () => {
  const f = await fixture(1, 1);
  try {
    const { execFileSync } = await import('node:child_process');
    const folder = join(f.dir, 'prepared');
    execFileSync('git', ['init', '-q', folder]);
    approve(f, 'workspace-write', true);
    writeFileSync(join(f.dir, 'deny-probe'), '');
    const first = await f.call(
      f.A,
      ['create', 'isolated', 'worker', 'Isolated', folder, 'selected', 'TASK', '1'],
      'FIXTURE_REPORT',
    );
    await until(() => f.event('TASK')?.state === 'needs-setup', 'tool unavailable');
    const original = await f.call(f.A, ['creation', 'isolated']);
    assert.ok(original.thread);
    assert.equal(f.rec(first.execution)?.turnStarted, false);
    rmSync(join(f.dir, 'deny-probe'));
    await f.call(f.A, ['repair', 'isolated']);
    await until(() => f.event('TASK', 1, 'report')?.state === 'ended', 'report through tool');
    await f.call(f.A, ['submit', original.thread, 'TASK', '2'], 'FIXTURE_REPORT');
    await until(() => f.event('TASK', 2, 'report')?.state === 'ended', 'second tool report');
    assert.equal(f.event('TASK', 2, 'report')?.sender, original.thread);
    assert.equal(f.rec(first.execution)?.runSettings?.bypass, false);
    const calls = readFileSync(join(f.dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.equal(
      calls.filter((c) => c.method === 'turn/start' && c.params.threadId === original.thread)
        .length,
      2,
    );
  } finally {
    await f.close();
  }
});

test('Dot ordinary brief, retries, cancellation, clarification and recovery stay scoped across restarts', async () => {
  const f = await fixture(1, 2);
  const { grant, paths, key, auth, state } = dotSetup(f);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  const { group, project } = grant;
  const observed: any[] = [];
  let offline = true;
  const open = () =>
    openBridge(paths, grant, key, async (_, packet) => {
      const data = JSON.parse(packet.body);
      if (data.type === 'verification')
        return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
      observed.push(data);
      return { status: offline ? 503 : 200, body: '' };
    });
  async function rpc(method: string, params: object) {
    const response = await fetch(bridge!.address + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-auth': readFileSync(join(bridge!.work, 'header.key'), 'utf8'),
      },
      body: JSON.stringify({ id: randomUUID(), jsonrpc: '2.0', method, params }),
    });
    return response.json();
  }
  async function call(name: string, args: object = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    return r.error ? r : JSON.parse(r.result.content[0].text);
  }
  const submit = (brief: string, extra: object = {}) =>
    call('submit_project_task', { brief, ...extra });
  const cancel = (key: string) => call('cancel_project_task', { key });
  const poll = (key: string) => call('get_project_request', { key });
  const dashboard = async () =>
    (
      await f.server.app.inject({ url: '/api/coordination?dot=' + group, headers: f.headers })
    ).json().dot;
  const approve = async (seq: number) =>
    assert.equal(
      (await f.post('/api/coordination/dot-decision', { group, seq, action: 'approve' }))
        .statusCode,
      200,
    );
  const sub = {
    name: 'status.request_updated',
    arguments: { project },
    delivery: {
      mode: 'webhook',
      url: 'https://test.chatgpt.com/results',
      secret: 'whsec_' + randomBytes(32).toString('base64'),
    },
  };
  try {
    await f.manage('pause');
    bridge = await open();
    const schema = (await rpc('tools/list', {})).result.tools;
    assert.deepEqual(
      schema.find((x: any) => x.name === 'submit_project_task').inputSchema.required,
      ['brief'],
    );
    const before = await call('get_project_status');
    assert.equal(before.monitoring.active, false);
    assert.ok((await submit('test', { project: 'other' })).error);
    const start = await submit('Add a test for negative samples.');
    assert.equal(start.project, project);
    assert.match(start.key, /^req-[a-f0-9]{24}$/);
    assert.deepEqual(await submit(' Add a test for negative samples. '), start);
    assert.equal((await cancel(start.key)).result.status, 'cancelled');
    assert.equal((await cancel(start.key)).state, 'cancelled');
    assert.equal((await submit('Add a test for negative samples.')).state, 'cancelled');
    await assert.rejects(f.call(f.W, ['dot-context']), /Coordinator access/);
    const original = await submit('Test only in this repository.');
    assert.ok((await submit('Change it.', { followUpTo: original.key })).error);
    assert.equal((await call('get_project_status')).open.length, 1);
    await approve(original.seq);
    const withdrawn = await submit('A queued test');
    await approve(withdrawn.seq);
    assert.equal((await cancel(withdrawn.key)).state, 'cancelled');
    assert.equal(f.events().filter((m) => m.execution).length, 0);
    const subscription = (await rpc('events/subscribe', sub)).result;
    assert.ok(subscription.id);
    assert.equal((await poll(original.key)).monitoring.active, true);
    await f.manage('resume');
    await until(() => f.event(original.key, 1, 'dot')?.state === 'ended', 'original request');
    assert.ok((await cancel(original.key)).error);
    await f.call(f.A, ['dot-note', original.key], 'Use only synthetic traces. Awaiting input.');
    await f.call(f.A, ['dot-result', original.key, 'question'], 'Which samples?');
    await until(() => observed.length > 0, 'delivery interrupted');
    await bridge.close();
    bridge = undefined;
    await f.restart();
    offline = false;
    bridge = await open();
    await until(
      () => observed.length > 1 && observed.some((x) => x.data.status === 'question'),
      'callback recovered',
    );
    assert.equal(observed[0].eventId, observed[1].eventId);
    assert.equal((await rpc('events/subscribe', sub)).result.id, subscription.id);
    const context = await f.call(f.A, ['dot-context', original.key]);
    assert.equal(context.checkpoint, 'Use only synthetic traces. Awaiting input.');
    assert.equal(context.decision, 'Which samples?');
    const board = await dashboard();
    assert.equal(board.backlog.items[0].key, original.key);
    assert.equal(board.backlog.items[0].status, 'question');
    assert.equal(board.workers.length, 1);
    assert.equal(board.workers[0].state, 'idle');
    const reply = await submit('Use [-2,-8,-3].', { followUpTo: original.key });
    assert.equal(reply.followUpTo, original.key);
    assert.equal(reply.state, 'approval');
    assert.equal((await submit('Use [-2,-8,-3].', { followUpTo: original.key })).seq, reply.seq);
    assert.ok((await submit('changed', { key: reply.key, followUpTo: original.key })).error);
    await approve(reply.seq);
    await until(() => f.event(reply.key, 1, 'dot')?.state === 'ended', 'clarification');
    const prompt = JSON.parse(String(f.event(reply.key, 1, 'dot')!.launch)).prompt;
    assert.match(prompt, /Use only synthetic traces/);
    assert.match(prompt, /Which samples/);
    await f.call(f.A, ['dot-result', reply.key, 'blocked'], 'Waiting for a fixture.');
    assert.equal((await poll(reply.key)).result.status, 'blocked');
    await f.call(f.A, ['dot-result', reply.key, 'failed'], 'Fixture unavailable.');
    await until(() => observed.some((x) => x.data.status === 'failed'), 'failure event');
    assert.ok(observed.some((x) => x.data.status === 'blocked'));
    const history = await call('get_project_status', { afterResult: before.resultCursor });
    assert.ok(history.results.some((r: any) => r.status === 'failed'));
    assert.ok(!JSON.stringify(history).includes('Use only synthetic'));
    assert.ok(!JSON.stringify(history).includes('Test only in this repository.'));
    assert.deepEqual(
      (await call('get_project_status', { afterResult: history.resultCursor })).results,
      [],
    );
    // Seed older ended turns without running ten more workers. A newer page must
    // never hide the unanswered question or replay private briefs over MCP.
    await f.manage('pause');
    const archived = f.server.store.db.prepare(`INSERT INTO coord_messages
      (gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,enqueued)
      VALUES(?,?,'dot',?,1,'dot',?,?,?,'ended',?)`);
    for (let n = 0; n < 10; n++) {
      const key = 'backlog-' + n;
      archived.run(
        group,
        'dot:' + key,
        key,
        grant.coordinator,
        grant.coordinator,
        JSON.stringify({ grant: grant.id, project, brief: 'Private archived brief ' + n }),
        Date.now(),
      );
    }
    const newest = await call('get_project_status');
    assert.equal(newest.open.length, 10);
    assert.ok(newest.nextBefore);
    assert.ok(!JSON.stringify(newest).includes('Private archived brief'));
    const older = await call('get_project_status', { beforeRequest: newest.nextBefore });
    assert.deepEqual(
      older.open.map((row: any) => row.key),
      [reply.key, original.key],
    );
    assert.equal(older.nextBefore, null);
    const dashboardPage = await f.server.app.inject({
      url: '/api/coordination?dot=' + group + '&before=' + newest.nextBefore,
      headers: f.headers,
    });
    assert.deepEqual(
      dashboardPage.json().dot.backlog.items.map((item: any) => item.key),
      [reply.key, original.key],
    );
    assert.equal(dashboardPage.json().dot.backlog.items[1].checkpoint, context.checkpoint);
    const earlier = await f.call(f.A, ['dot-context', 'before', String(newest.nextBefore)]);
    assert.deepEqual(
      earlier.items.map((item: any) => item.key),
      [reply.key, original.key],
    );
    const replacement = { ...grant, id: randomUUID() };
    writeFileSync(join(state, 'grant.json'), JSON.stringify(replacement));
    assert.equal(
      (await f.post('/api/coordination/dot', { op: 'request', project, key: original.key }, auth))
        .statusCode,
      409,
    );
    assert.deepEqual((await dashboard()).backlog.items, []);
  } finally {
    await bridge?.close();
    await f.close();
  }
});

test('Approved automatic worktrees isolate two writers and gate real Git conflict integration on accepted dependencies', async () => {
  const { execFileSync } = await import('node:child_process');
  const f = await fixture(3, 1);
  try {
    await f.manage('pause');
    const repo = f.A.profile.cwd;
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-C',
          repo,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@localhost',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { encoding: 'utf8' },
      ).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'sample.txt'), 'base');
    git('add', 'sample.txt');
    git('commit', '-qm', 'base');
    const autoBase = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'sample.txt'), 'dirty lead');
    const root = join(f.dir, 'scratch');
    mkdirSync(root);
    const profile = {
      root,
      model: 'fixture-model',
      reasoningEffort: 'high',
      serviceTier: 'fast',
      sandbox: 'workspace-write',
      bypass: false,
      skipGitRepoCheck: false,
      reportTransport: 'stdio',
    };
    writeFileSync(
      f.config.execution.spoolPath + '.creation-profiles.json',
      JSON.stringify({
        [f.view.group!]: {
          manual: { ...profile, role: 'worker' },
          writer: { ...profile, role: 'worker', autoBase },
          merge: { ...profile, role: 'integration', autoBase },
        },
      }),
    );
    const deps = JSON.stringify([
      { task: 'LEFT', revision: 1 },
      { task: 'RIGHT', revision: 1 },
    ]);
    const create = (
      task: string,
      profile = task === 'INTEGRATE' ? 'merge' : 'writer',
      requirements?: string,
    ) =>
      f.call(
        f.A,
        [
          'create',
          'req-' + task,
          task === 'INTEGRATE' ? 'integration' : 'worker',
          task,
          '@new',
          profile,
          task,
          '1',
          'routine',
          ...(requirements ? [requirements] : []),
        ],
        'FIXTURE_REPORT_GIT_' + task,
      );
    await assert.rejects(create('LEFT', 'manual'), /automatic worktree/);
    await assert.rejects(create('INTEGRATE', 'merge', deps), /Dependency/);
    const left = await create('LEFT'),
      right = await create('RIGHT');
    assert.deepEqual(await create('LEFT'), left);
    const cwd = (task: string) => JSON.parse(String(f.event(task)!.launch)).cwd as string;
    assert.notEqual(cwd('LEFT'), cwd('RIGHT'));
    const attached = (task: string) =>
      execFileSync('git', ['-C', cwd(task), 'symbolic-ref', 'HEAD'], { encoding: 'utf8' }).trim();
    for (const t of ['LEFT', 'RIGHT'])
      assert.match(attached(t), /^refs\/heads\/codex-status\/[0-9a-f]{32}$/);
    assert.notEqual(attached('LEFT'), attached('RIGHT'));
    assert.equal(readFileSync(join(cwd('LEFT'), 'sample.txt'), 'utf8'), 'base');
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 3);
    await f.restart();
    await f.manage('resume');
    await until(
      () =>
        ['LEFT', 'RIGHT'].every((t) => f.event(t)?.state === 'ended' && f.event(t, 1, 'report')),
      'parallel workers',
    );
    assert.notEqual(f.rec(left.execution)?.sessionId, f.rec(right.execution)?.sessionId);
    await f.call(f.A, ['accept', 'LEFT', '1']);
    await assert.rejects(create('INTEGRATE', 'merge', deps), /Dependency RIGHT/);
    await f.call(f.A, ['accept', 'RIGHT', '1']);
    const integration = await create('INTEGRATE', 'merge', deps);
    assert.match(attached('INTEGRATE'), /^refs\/heads\/codex-status\/[0-9a-f]{32}$/);
    const launch = JSON.parse(String(f.event('INTEGRATE')!.launch));
    const assignment = JSON.parse(/^Coordination assignment (.+)$/m.exec(launch.prompt)![1]);
    assert.deepEqual(
      assignment.acceptedSources,
      JSON.parse(deps).map((dep: { task: string }) => ({ ...dep, worktree: cwd(dep.task) })),
    );
    await until(
      () => f.event('INTEGRATE', 1, 'report') && f.event('INTEGRATE')?.state === 'ended',
      'conflict integration',
    );
    assert.ok(f.rec(integration.execution)?.turnStarted);
    assert.match(
      String(f.event('INTEGRATE', 1, 'report')?.payload),
      /Resolved sample.txt conflict/,
    );
    assert.equal(readFileSync(join(cwd('INTEGRATE'), 'sample.txt'), 'utf8'), 'left + right');
    assert.equal(readFileSync(join(repo, 'sample.txt'), 'utf8'), 'dirty lead');
    assert.equal(git('rev-parse', 'HEAD'), autoBase);
    await f.call(f.A, ['accept', 'INTEGRATE', '1']);
    await f.manage('pause');
    const target = f.rec(integration.execution)!.sessionId!;
    await f.call(f.A, ['submit', target, 'FOLLOW', '1', 'routine', deps], 'FIXTURE_REPORT');
    await f.call(f.A, ['submit', f.rec(left.execution)!.sessionId!, 'LEFT', '2'], 'FIXTURE_REPORT');
    await f.manage('resume');
    await until(
      () => f.event('FOLLOW')?.state === 'needs-setup',
      'superseded prerequisite withheld',
    );
    assert.equal(f.event('FOLLOW')?.execution, null);
  } finally {
    await f.close();
  }
});

test('Dot cancellation targets a specific running worker and waits for operator Stop', async () => {
  const f = await fixture(2, 2);
  let browser: import('@playwright/test').Browser | undefined;
  let panel: import('@playwright/test').Locator | undefined;
  try {
    const { grant, auth } = dotSetup(f);
    const { project, group } = grant;
    const key = 'stop-live';
    const send = (op: string, extra: object = {}) =>
      f.post('/api/coordination/dot', { project, key, op, ...extra }, auth);
    const board = async () =>
      (
        await f.server.app.inject({ url: '/api/coordination?dot=' + group, headers: f.headers })
      ).json().dot;
    const { seq } = (await send('submit', { brief: 'Check a fixture.' })).json();
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.goto(f.port);
      await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
      await page.getByRole('button', { name: 'Open dashboard' }).click();
      const overview = page.getByRole('region', { name: 'Dot · ' + project });
      await overview.getByRole('button', { name: 'Review requests' }).click({ timeout: 10000 });
      panel = page.getByRole('region', { name: 'Dot requests' });
      // Playwright dismisses unexpected dialogs. A low-risk approval must work in one click.
      await panel.getByRole('button', { name: 'Approve and queue' }).click();
      await expect(panel).toContainText('Unfinished work');
    } else {
      assert.equal(
        (await f.post('/api/coordination/dot-decision', { group, seq, action: 'approve' }))
          .statusCode,
        200,
      );
    }
    await until(() => f.event(key, 1, 'dot')?.state === 'ended', 'first lead turn');
    await f.call(f.A, ['submit', f.W.thread, 'HOLD', '1'], 'WAIT_FOR_STOP fixture');
    await f.call(f.A, ['dot-result', key, 'delegated', 'HOLD', '1'], 'Checking.');
    const id = await until(() => {
      const id = String(f.event('HOLD')?.execution);
      return f.rec(id)?.turnStarted && id;
    }, 'running worker');
    const requested = (await send('cancel')).json();
    assert.equal(requested.stopRequest, 'awaiting-dashboard-stop');
    assert.deepEqual((await send('cancel')).json(), requested);
    assert.equal((await board()).stops[0].execution, id);
    assert.equal(f.rec(id)?.status, 'running');
    assert.ok(!f.rec(id)?.stopRequested);
    assert.equal((await f.post('/api/executions/' + id + '/stop', {}, auth)).statusCode, 401);
    await f.manage('pause');
    if (panel) {
      const { expect } = await import('@playwright/test');
      await expect(panel).toContainText('HOLD r1', { timeout: 10000 });
      await panel.getByRole('button', { name: 'Stop', exact: true }).click();
      await f.ended(id);
      await expect(panel.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, {
        timeout: 10000,
      });
    } else await f.stop(id);
    assert.equal((await board()).stops.length, 0);
    assert.equal((await send('request')).json().stopRequest, undefined);
  } finally {
    await browser?.close();
    await f.close();
  }
});

test('Upgraded Dot dashboards and result replay tolerate plain-text assignments', async () => {
  const f = await fixture(1, 2);
  try {
    await f.manage('pause');
    const { grant, auth } = dotSetup(f);
    const { project, group } = grant;
    // Older installations added these indexes after coord_assignments. The
    // resulting plan may evaluate a JSON predicate before filtering by kind.
    f.server.store.db.exec(`
      DROP INDEX coord_unfinished;
      DROP INDEX coord_execution;
      CREATE INDEX coord_unfinished ON coord_messages(gid,recipient,seq) WHERE state IN ('queued','starting','running');
      CREATE INDEX coord_execution ON coord_messages(gid,execution);
    `);
    await f.call(f.A, ['submit', f.W.thread, 'REGRESSION', '1'], 'Plain text, not a JSON object.');
    const request = {
      project,
      key: 'overview-regression',
      op: 'submit',
      brief: 'Check the dashboard',
    };
    const endpoint = '/api/coordination/dot';
    const receipt = await f.post(endpoint, request, auth);
    await f.restart();
    const get = async (url: string) => f.server.app.inject({ url, headers: f.headers });
    const snap = await get('/api/snapshot');
    assert.equal(snap.statusCode, 200);
    assert.equal(receipt.statusCode, 200);
    assert.equal(snap.json().dot.approvals, 1);
    const review = await get('/api/coordination?dot=' + group);
    assert.equal(review.statusCode, 200);
    assert.deepEqual(review.json().dot.stops, []);
    assert.equal(review.json().dot.backlog.items[0].key, request.key);
    assert.equal(review.json().dot.workers[0].task, 'REGRESSION');
    const { StatusSource } = await import('../src/server/dot/status.js');
    const source = new StatusSource(f.config.dbPath, group, project, grant);
    try {
      assert.deepEqual(source.status(undefined, 0, true, 0)?.results, []);
      const cancel = await f.post(endpoint, { op: 'cancel', project, key: request.key }, auth);
      assert.equal(cancel.statusCode, 200);
      assert.equal(source.nextResult(0, source.position()!.last)?.data.status, 'cancelled');
      assert.equal(source.next(0, source.position()!.last), undefined);
    } finally {
      source.close();
    }
  } finally {
    await f.close();
  }
});

function decisionClient(bridge: Awaited<ReturnType<typeof openBridge>>) {
  async function rpc(method: string, params: object) {
    const res = await fetch(bridge.address + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-auth': readFileSync(join(bridge.work, 'header.key'), 'utf8'),
      },
      body: JSON.stringify({ id: randomUUID(), jsonrpc: '2.0', method, params }),
    });
    return res.json();
  }
  async function call(name: string, args: object = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    return r.error ? r : JSON.parse(r.result.content[0].text);
  }
  return { rpc, call };
}

test('Dot live decisions go to the coordinator first, then back to the exact waiting turn', async () => {
  const f = await fixture(3, 2);
  const { grant, paths, key } = dotSetup(f);
  const { policyFile, policyScope } = await import('../src/server/dot/assignments.js');
  writeFileSync(policyFile(paths.spool), policyScope(grant), { mode: 0o600 });
  const observed: any[] = [];
  const bridge = await openBridge(paths, grant, key, async (_, packet) => {
    const data = JSON.parse(packet.body);
    if (data.type === 'verification')
      return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
    observed.push(data);
    return { status: 200, body: '' };
  });
  const { rpc, call } = decisionClient(bridge);
  const request = 'LIVE';
  const read = (key = request) => call('get_project_request', { key });
  const answer = (decision: string, answers: object[], key = request) =>
    call('answer_project_question', { key, decision, answers });
  const assign = async (task: string, text: string) => {
    await f.call(f.A, ['submit', f.W.thread, task, '1'], text);
    await f.call(f.A, ['dot-result', request, 'delegated', task, '1'], 'Assigned');
  };
  const notices = () => f.events().filter((m) => m.kind === 'dot-live');
  try {
    const sub = await rpc('events/subscribe', {
      name: 'status.request_updated',
      arguments: { project: grant.project },
      delivery: {
        mode: 'webhook',
        url: 'https://test.chatgpt.com/results',
        secret: 'whsec_' + randomBytes(32).toString('base64'),
      },
    });
    assert.ok(sub.result?.id);
    assert.equal(
      (
        await call('submit_project_task', {
          key: request,
          brief: 'Use Pear for the fruit. Ask about other decisions.',
        })
      ).state,
      'queued',
    );
    await until(() => f.event(request, 1, 'dot')?.state === 'ended', 'original request');
    await assign('AUTO-DECIDE', 'ASYNC_CHOICE_LIVE');
    await until(() => f.event('AUTO-DECIDE')?.state === 'ended', 'lead answered an async question');
    assert.equal(notices().length, 0);
    assert.equal((await read()).liveQuestions, undefined);
    const live = f
      .events()
      .filter((m) => m.kind === 'outcome' && String(m.key).startsWith('live:'));
    assert.equal(live.length, 1);
    const local = JSON.parse(String(live[0].payload)).liveQuestion;
    assert.ok((await answer(local, [{ option: 1 }])).error);
    const [direct] = (await read()).decisionHistory;
    assert.equal(direct.via, 'coordinator');
    assert.equal(direct.decision, local);
    assert.equal(direct.reportedRespondent, null);
    await assign('FORWARD', 'ASK_NATIVE');
    await until(() => notices().length === 1, 'lead escalated');
    assert.deepEqual((await call('get_project_status')).liveQuestionKeys, [request]);
    const { liveQuestions } = await read();
    assert.equal(liveQuestions.length, 1);
    const [q] = liveQuestions;
    assert.equal(q.role, 'worker');
    assert.equal(q.task, 'FORWARD');
    assert.equal(q.blocking, true);
    assert.equal(q.questions[0].options[1].label, 'JSON');
    assert.equal(q.questions[1].allowText, true);
    assert.equal(q.questions[0].allowText, false);
    for (const secret of [f.A.thread, f.W.thread, paths.spool, 'executionId', 'token'])
      assert.ok(!JSON.stringify(q).includes(secret));
    await until(
      () => observed.some((e) => JSON.stringify(e).includes('Live decision pending')),
      'update notification',
    );
    assert.ok(!JSON.stringify(observed).includes('Which format?'));
    const { decision } = q;
    const answers = [{ option: 1 }, { text: 'red trace' }];
    await assert.rejects(
      f.call(f.W, ['resolve-question', decision], JSON.stringify(answers)),
      /Coordinator access/,
    );
    await assert.rejects(
      f.call(f.A, ['resolve-question', decision], JSON.stringify(answers)),
      /escalated/,
    );
    assert.ok((await answer(decision, answers, 'OTHER')).error);
    assert.ok((await answer(decision, [{ option: 0 }])).error);
    assert.ok((await answer(decision, [{ text: 'JSON' }, { text: 'red trace' }])).error);
    assert.ok((await answer(decision, [{ option: 1 }, { text: 'api key' }])).error);
    await f.manage('pause');
    assert.ok((await answer(decision, answers)).error);
    assert.equal((await read()).liveQuestions, undefined);
    await f.manage('resume');
    const receipts = await Promise.all([answer(decision, answers), answer(decision, answers)]);
    assert.equal(receipts.filter((v) => v.answered).length, 1);
    const recorded = receipts.find((v) => v.answered).receipt;
    assert.equal(recorded.via, 'dot');
    assert.equal(recorded.reportedRespondent, null);
    assert.equal(recorded.session, q.session);
    assert.deepEqual((await read()).decisionHistory, [recorded, direct]);
    await until(() => f.event('FORWARD')?.state === 'ended', 'same worker resumed');
    assert.equal((await read()).liveQuestions, undefined);
    assert.ok((await answer(decision, answers)).error);
    assert.equal(f.events().filter((m) => m.kind === 'assignment').length, 2);
    assert.equal(f.events().filter((m) => m.kind === 'dot').length, 1);
    assert.equal(notices().length, 1);
    const lead = 'LEAD-ASK';
    await call('submit_project_task', { key: lead, brief: 'ASK_LEAD' });
    await until(() => notices().length === 2, 'coordinator escalated own decision');
    const own = (await read(lead)).liveQuestions[0];
    assert.equal(own.role, 'coordinator');
    assert.ok((await answer(own.decision, answers)).error);
    assert.ok((await answer(own.decision, answers, lead)).answered);
    await until(() => f.event(lead, 1, 'dot')?.state === 'ended', 'lead resumed');
    const history = (await read(lead)).decisionHistory;
    assert.equal(history.length, 1);
    assert.equal(history[0].role, 'coordinator');
    assert.equal(history[0].decision, own.decision);
    assert.deepEqual((await read()).decisionHistory, [recorded, direct]);
  } finally {
    await bridge.close();
    await f.close();
  }
});

test('Dot concurrent worker decisions retain distinct respondents across restart and grant changes', async () => {
  const f = await fixture(3, 3, 2);
  const { paths, key, grant, state } = dotSetup(f);
  const { policyFile, policyScope } = await import('../src/server/dot/assignments.js');
  writeFileSync(policyFile(paths.spool), policyScope(grant), { mode: 0o600 });
  const open = () =>
    openBridge(paths, grant, key, async () => {
      throw Error('Unexpected callback');
    });
  let bridge = await open();
  const request = 'MULTI';
  // Resumed threads need a known baseline. The fixture emits 50 twice per turn.
  for (const id of f.ids)
    writeFileSync(
      join(f.dir, id, 'fixture-session.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 8,
              output_tokens: 2,
              cached_input_tokens: 2,
              reasoning_output_tokens: 1,
              total_tokens: 10,
            },
          },
        },
      }) + '\n',
    );
  const board = async () =>
    (
      await f.server.app.inject({ url: '/api/coordination?dot=' + grant.group, headers: f.headers })
    ).json().dot;
  try {
    const { rpc, call } = decisionClient(bridge);
    const tools = (await rpc('tools/list', {})).result.tools;
    const schema = tools.find((t: any) => t.name === 'answer_project_question').inputSchema;
    assert.deepEqual(schema.properties.respondent.enum, ['dot', 'user']);
    assert.ok(!schema.required.includes('respondent'));
    const read = () => call('get_project_request', { key: request });
    await call('submit_project_task', {
      key: request,
      brief: 'Exercise two independent questions.',
    });
    await until(() => f.event(request, 1, 'dot')?.state === 'ended', 'request launched once');
    await f.manage('pause');
    const delegations = () =>
      f
        .events()
        .filter(
          (m) => m.kind === 'dot-result' && JSON.parse(String(m.payload)).status === 'delegated',
        );
    assert.equal(delegations().length, 0);
    for (const [i, task] of ['RED', 'GREEN'].entries()) {
      const member = f.member(f.ids[i + 1]);
      assert.equal(member.role, 'worker');
      const linked = (key: string) =>
        f.call(
          f.A,
          ['submit', member.thread, task, '1', 'substantial', '', key],
          'ASK_NATIVE_' + task,
        );
      await assert.rejects(linked('MISSING'), /request unavailable/);
      assert.equal(f.event(task), undefined);
      const receipt = await linked(request);
      assert.deepEqual(await linked(request), receipt);
      await assert.rejects(linked('MISSING'), /request unavailable/);
      assert.equal(delegations().length, i + 1);
    }
    await f.manage('resume');
    await until(
      () => f.events().filter((m) => m.kind === 'dot-live' && m.state === 'recorded').length === 2,
      'two simultaneous escalations',
    );
    const initial = await read();
    const reviews = f.events().filter((m) => String(m.key).startsWith('live:'));
    assert.equal(reviews.length, 2);
    assert.ok(reviews[0].execution);
    assert.equal(reviews[0].execution, reviews[1].execution);
    assert.equal(initial.usage.status, 'pending');
    assert.equal(initial.usage.totalTokens, null);
    assert.equal(initial.usage.executions, 4);
    assert.equal(initial.liveQuestions.length, 2);
    const [red, green] = ['RED', 'GREEN'].map((task) =>
      initial.liveQuestions.find((q: any) => q.task === task),
    );
    assert.notEqual(red.decision, green.decision);
    assert.notEqual(red.session, green.session);
    const workers = (await board()).workers;
    for (const live of [red, green]) {
      assert.equal(live.session, workers.find((w: any) => w.task === live.task).session);
      assert.equal(f.rec(String(f.event(live.task)!.execution))?.status, 'running');
    }
    const answer = (
      decision: string,
      respondent: string,
      option: number,
      text: string,
      extra = {},
    ) =>
      call('answer_project_question', {
        key: request,
        decision,
        respondent,
        answers: [{ option }, { text }],
        ...extra,
      });
    assert.ok((await answer(red.decision, 'coordinator', 1, 'red trace')).error);
    assert.ok((await answer(red.decision, 'user', 1, 'red trace', { via: 'dashboard' })).error);
    assert.deepEqual((await read()).decisionHistory, []);
    // Reply to GREEN first and replay it with a conflicting attribution.
    const first = await answer(green.decision, 'user', 0, 'green trace');
    assert.ok(first.answered);
    assert.ok((await answer(green.decision, 'dot', 0, 'green trace')).error);
    const middle = await read();
    assert.deepEqual(middle.liveQuestions, [red]);
    assert.deepEqual(middle.decisionHistory, [first.receipt]);
    const second = await answer(red.decision, 'dot', 1, 'red trace');
    assert.ok(second.answered);
    for (const task of ['RED', 'GREEN']) {
      await until(() => f.event(task)?.state === 'ended', task + ' received its own answer');
      assert.equal(f.rec(String(f.event(task)!.execution))?.exitCode, 0);
    }
    assert.equal(f.events().filter((m) => m.kind === 'assignment').length, 2);
    assert.equal(f.events().filter((m) => m.kind === 'dot').length, 1);
    const history = [second.receipt, first.receipt];
    for (const [i, q] of [red, green].entries()) {
      assert.deepEqual(history[i], {
        key: request,
        task: q.task,
        role: 'worker',
        session: q.session,
        revision: 1,
        decision: q.decision,
        via: 'dot',
        reportedRespondent: i ? 'user' : 'dot',
        answeredAt: history[i].answeredAt,
      });
      assert.ok(Number.isSafeInteger(history[i].answeredAt));
    }
    const saved = f.server.store.db.prepare('SELECT * FROM coord_dot_answers').all();
    assert.equal(saved.length, 2);
    for (const value of [
      ...f.ids,
      'red trace',
      'green trace',
      'Which format?',
      'token',
      paths.spool,
    ])
      assert.ok(!JSON.stringify(saved).includes(value));
    assert.deepEqual((await board()).decisionHistory, history);
    const { DotInbox } = await import('../src/server/dot/inbox.js');
    const dot = new DotInbox(f.server.store.db, paths.spool, (g) => g === grant.group);
    const followUp = dot.prompt({
      gid: grant.group,
      task: 'FOLLOW',
      payload: JSON.stringify({
        project: grant.project,
        brief: 'Check again',
        followUpTo: request,
      }),
    });
    assert.match(followUp, /Exercise two independent questions/);
    assert.match(followUp, /"answerReceipts":2/);
    for (const q of [red, green]) {
      assert.ok(followUp.includes(q.task));
      assert.ok(!followUp.includes(q.decision));
      assert.ok(!followUp.includes(q.session));
    }
    assert.deepEqual((await f.call(f.A, ['dot-context', request])).decisionHistory, history);
    await f.call(f.A, ['dot-result', request, 'completed'], 'Both resumed.');
    await until(
      () => f.events().every((m) => !['starting', 'running', 'queued'].includes(String(m.state))),
      'coordinator idle',
    );
    await bridge.close();
    await f.restart();
    bridge = await open();
    const recovered = await decisionClient(bridge).call('get_project_request', { key: request });
    assert.equal(recovered.liveQuestions, undefined);
    assert.deepEqual(recovered.decisionHistory, history);
    assert.equal(recovered.result.status, 'completed');
    const retry = await f.call(
      f.A,
      ['submit', f.ids[1], 'RED', '1', 'substantial', '', request],
      'ASK_NATIVE_RED',
    );
    assert.equal(retry.seq, f.event('RED')!.seq);
    await assert.rejects(
      f.call(f.A, ['submit', f.ids[1], 'AFTER', '1', 'routine', '', request], 'closed'),
      /not open/,
    );
    assert.equal(f.event('AFTER'), undefined);
    assert.equal(delegations().length, 2);
    // Count each native turn once, including the combined live review.
    // Final worker outcomes can be collected together or separately.
    const turnCount = new Set(
      f
        .events()
        .map((m) => m.execution)
        .filter(Boolean),
    ).size;
    assert.ok(turnCount >= 4);
    assert.equal(recovered.usage.status, 'complete');
    assert.equal(recovered.usage.executions, turnCount);
    assert.equal(recovered.usage.reviewTurns, turnCount - 3);
    assert.equal(recovered.usage.resultReviewTurns, 0);
    assert.equal(recovered.usage.turns.length, turnCount);
    assert.ok(
      recovered.usage.turns.every(
        (t: any) => Number.isSafeInteger(t.queueMs) && Number.isSafeInteger(t.runMs),
      ),
    );
    assert.equal(recovered.usage.uncachedInputTokens, 26 * turnCount);
    assert.equal(recovered.usage.totalTokens, 40 * turnCount);
    assert.equal(recovered.usage.cachedInputTokens, 6 * turnCount);
    assert.deepEqual(
      recovered.usage.roles.map((r: any) => [r.role, r.totalTokens]),
      [
        ['coordinator', 40 * (turnCount - 2)],
        ['worker', 80],
      ],
    );
    assert.deepEqual(
      recovered.usage.assignments.map((r: any) => [r.task, r.totalTokens]),
      [
        ['RED', 40],
        ['GREEN', 40],
      ],
    );
    const results = await decisionClient(bridge).call('get_project_status', { afterResult: 0 });
    assert.match(
      results.results.at(-1).text,
      new RegExp(
        'Measured Codex tokens ' + 40 * turnCount + ' .*Includes ' + 6 * turnCount + ' cached',
      ),
    );
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(f.port);
        await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
        await page.getByRole('button', { name: 'Open dashboard' }).click();
        const card = page.getByRole('region', { name: 'Dot · ' + grant.project });
        await card.getByRole('button', { name: 'View requests' }).click();
        await expect(card.getByText('Recent live answers')).toBeVisible();
        await expect(card.getByText(/RED · r1 · Dot \(self-reported\)/)).toBeVisible();
        await card.getByText(/GREEN · r1 · User \(reported by Dot\)/).click();
        await expect(card.getByText(green.decision)).toBeVisible();
        assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      } finally {
        await browser.close();
      }
    }
    writeFileSync(join(state, 'grant.json'), JSON.stringify({ ...grant, id: randomUUID() }));
    assert.deepEqual((await board()).decisionHistory, []);
  } finally {
    await bridge.close();
    await f.close();
  }
});

test('Dot live decisions retain dashboard priority when capacity is full and keep secret questions local', async () => {
  const f = await fixture(1, 2);
  const { paths, grant, auth } = dotSetup(f);
  const { policyFile, policyScope } = await import('../src/server/dot/assignments.js');
  writeFileSync(policyFile(paths.spool), policyScope(grant), { mode: 0o600 });
  const key = 'BUSY',
    project = grant.project;
  const request = async (op: string, extra = {}) =>
    f.post('/api/coordination/dot', { op, project, key, ...extra }, auth);
  const spool = new Spool(paths.spool);
  const card = async (id: string) => {
    const batch = spool.batch();
    if (batch.length) {
      f.server.store.ingest('local', batch);
      spool.ack(batch.map((e) => e.id));
    }
    const tasks = (
      await f.server.app.inject({ url: '/api/snapshot', headers: f.headers })
    ).json<Snapshot>().tasks;
    return tasks.find((t) => t.questionControl?.executionId === id)?.questionControl;
  };
  const reviews = () => f.events().filter((m) => String(m.key).startsWith('live:'));
  const alerts = () => f.events().filter((m) => m.kind === 'dot-live');
  const start = async (task: string, text: string) => {
    await f.call(f.A, ['submit', f.W.thread, task, '1'], text);
    await f.call(f.A, ['dot-result', key, 'delegated', task, '1'], 'Worker started');
    const id = (await until(() => f.event(task)?.execution, 'worker started')) as string;
    for (let i = 0; i < 100; i++) {
      const q = await card(id);
      if (q) return q;
      await delay(65);
    }
    assert.fail('No question on dashboard');
  };
  try {
    assert.equal((await request('submit', { brief: 'Check decision fallback' })).statusCode, 200);
    await until(() => f.event(key, 1, 'dot')?.state === 'ended', 'lead done');
    const q = await start('SLOT', 'ASK_NATIVE');
    await until(() => reviews().length === 1, 'worker waiting');
    assert.equal((await card(q.executionId))?.route, 'coordinator');
    assert.equal(alerts().length, 0);
    f.server.store.db
      .prepare('UPDATE coord_messages SET enqueued=? WHERE seq=?')
      .run(Date.now() - 35000, reviews()[0].seq);
    await until(() => alerts().length === 1, 'operator fallback');
    assert.match(String(alerts()[0].payload), /Input requested/);
    assert.equal((await request('request')).json().liveQuestions, undefined);
    const decision = JSON.parse(String(reviews()[0].payload)).liveQuestion;
    const answers = [{ option: 1 }, { text: 'red trace' }];
    assert.equal((await request('answer', { decision, answers })).statusCode, 409);
    if (process.env.CODEX_STATUS_DOT_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(f.port);
        await page.getByLabel('Dashboard password').fill(f.config.viewerPassword);
        await page.getByRole('button', { name: 'Open dashboard' }).click();
        const form = page.locator('form').filter({ hasText: 'Which format?' });
        await expect(form).toContainText('Sent to the coordinator for review.');
        await form.getByRole('radio', { name: /JSON/ }).check();
        await form.getByRole('textbox').fill('red trace');
        await form.getByRole('button', { name: 'Send answer' }).click();
        await expect(form).toHaveCount(0);
      } finally {
        await browser.close();
      }
    } else
      assert.equal(
        (await f.post('/api/executions/' + q.executionId + '/answer', { token: q.token, answers }))
          .statusCode,
        200,
      );
    assert.equal((await f.ended(q.executionId)).status, 'ended');
    await until(
      () => reviews()[0].state === 'cancelled' && alerts()[0].state === 'closed',
      'queued review retired',
    );
    assert.equal(reviews()[0].execution, null);
    const [receipt] = (await request('request')).json().decisionHistory;
    assert.equal(receipt.via, 'dashboard');
    assert.equal(receipt.decision, decision);
    assert.equal(receipt.reportedRespondent, null);
    await assert.rejects(
      f.call(f.A, ['resolve-question', decision], JSON.stringify(answers)),
      /closed/,
    );
    const sensitive = await start('SENSITIVE', 'NATIVE_QUESTIONS');
    assert.ok(sensitive.questions.some((item) => item.isSecret));
    await delay(1300);
    assert.equal((await card(sensitive.executionId))?.route, undefined);
    assert.equal((await request('request')).json().liveQuestions, undefined);
    assert.equal(reviews().length, 1);
    assert.equal(alerts().length, 1);
    await f.stop(sensitive.executionId);
    assert.deepEqual((await request('request')).json().decisionHistory, [receipt]);
  } finally {
    spool.close();
    await f.close();
  }
});

test('Dot live answers require the current automatic grant and cannot follow a stopped lead into another turn', async () => {
  const f = await fixture(2, 2);
  const { paths, grant, auth } = dotSetup(f);
  const { policyFile, policyScope } = await import('../src/server/dot/assignments.js');
  const file = policyFile(paths.spool);
  writeFileSync(file, policyScope(grant), { mode: 0o600 });
  const project = grant.project;
  const invoke = (key: string, op: string, fields: object = {}, headers = auth) =>
    f.post('/api/coordination/dot', { op, key, project, ...fields }, headers);
  const start = async (key: string) => {
    const result = await invoke(key, 'submit', { brief: 'ASK_LEAD' });
    assert.equal(result.statusCode, 200);
    await until(() => f.event(key, 1, 'dot-live'), 'lead live notice');
    const receipt = (await invoke(key, 'request')).json();
    assert.equal(receipt.liveQuestions.length, 1);
    return { id: receipt.execution, decision: receipt.liveQuestions[0].decision };
  };
  try {
    const first = await start('ONE');
    const answer = { decision: first.decision, answers: [{ option: 1 }, { text: 'red trace' }] };
    const wrong = { authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
    assert.equal((await invoke('ONE', 'answer', answer, wrong)).statusCode, 403);
    writeFileSync(file, 'inactive');
    assert.equal((await invoke('ONE', 'request')).json().liveQuestions, undefined);
    assert.equal((await invoke('ONE', 'answer', answer)).statusCode, 409);
    await f.stop(first.id);
    writeFileSync(file, policyScope(grant));
    await until(() => f.event('ONE', 1, 'dot')?.state === 'stopped', 'stopped lead');
    const second = await start('TWO');
    assert.notEqual(first.decision, second.decision);
    assert.equal((await invoke('ONE', 'answer', answer)).statusCode, 409);
    assert.equal((await invoke('TWO', 'answer', answer)).statusCode, 409);
    assert.equal(
      (await invoke('TWO', 'answer', { ...answer, decision: second.decision })).json().answered,
      true,
    );
    assert.equal((await f.ended(second.id)).status, 'ended');
  } finally {
    await f.close();
  }
});
