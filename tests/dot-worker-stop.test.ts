import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Spool } from '../src/collector/spool.js';
import { Coordination } from '../src/server/coordination.js';
import { policyFile, policyScope } from '../src/server/dot/assignments.js';
import { digest, type Grant } from '../src/server/dot/binding.js';
import { Events } from '../src/server/dot/events.js';
import { adapter } from '../src/server/dot/server.js';
import { StatusSource } from '../src/server/dot/status.js';
import { Executions } from '../src/server/execution.js';
import { Store } from '../src/server/store.js';
import type { ExecutionRequest } from '../src/shared/execution.js';

async function until(check: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail(label);
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-worker-stop-'));
  const log = join(dir, 'calls'),
    path = join(dir, 'dashboard'),
    spoolPath = join(dir, 'spool.sqlite');
  copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'codex'));
  chmodSync(join(dir, 'codex'), 0o700);
  const env = {
    CODEX_STATUS_FIXTURE_CWD: dir,
    PATH: dir + ':' + process.env.PATH,
    CODEX_STATUS_FIXTURE_COORD_ROOT: dir,
    CODEX_STATUS_FIXTURE_RPC_LOG: log,
  };
  const prior = Object.entries(env).map(([k]) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  const store = new Store(path),
    { db } = store;
  const spool = new Spool(spoolPath);
  const runs = new Executions(store, {
    enabled: true,
    machine: 'fixture',
    collectorId: 'local',
    collectorToken: randomUUID(),
    backendUrl: 'https://test.invalid',
    spoolPath,
  });
  const service = new Coordination(store, runs);
  clearInterval(service['timer']); // Drive reconciliation explicitly, with no background launches.
  const token = () => randomBytes(32).toString('base64url');
  const lead = token(),
    key = token(),
    auth = token();
  const group = randomUUID(),
    coordinator = randomUUID(),
    worker = randomUUID(),
    sibling = randomUUID();
  const profile = (thread: string) =>
    JSON.stringify({
      cwd: join(dir, thread),
      model: 'fixture-model',
      bypass: false,
      skipGitRepoCheck: true,
      sandbox: thread === coordinator ? 'workspace-write' : 'read-only',
    });
  const grant: Grant = {
    id: randomUUID(),
    mode: 'review',
    stdio: true,
    group,
    coordinator,
    project: 'dot-workflow-test',
    tokenHash: digest(key),
    profileHash: digest(profile(coordinator)),
    cwd: join(dir, coordinator),
  };
  mkdirSync(spoolPath + '.dot', { mode: 0o700 });
  writeFileSync(join(spoolPath + '.dot', 'grant.json'), JSON.stringify(grant), { mode: 0o600 });
  writeFileSync(policyFile(spoolPath), policyScope(grant), { mode: 0o600 });
  db.prepare(
    "INSERT INTO coord_groups VALUES(?,?,'fixture','local','https://test.invalid',0,1)",
  ).run(group, coordinator);
  for (const thread of [coordinator, worker, sibling]) {
    mkdirSync(join(dir, thread));
    const role = thread === coordinator ? 'coordinator' : 'worker';
    db.prepare('INSERT INTO coord_members VALUES(?,?,?,?,?)').run(
      group,
      thread,
      role,
      profile(thread),
      digest(thread === coordinator ? lead : token()),
    );
    const root = join(spoolPath + '.coordination', thread);
    mkdirSync(join(root, group), { recursive: true });
    writeFileSync(join(root, 'current'), group);
    writeFileSync(
      join(root, group, 'coordinate'),
      '#!/bin/sh\necho "Coordination access verified."\n',
      { mode: 0o700 },
    );
  }
  const source = new StatusSource(path, group, grant.project, grant, spoolPath);
  const updates = new Events(source, ':memory:', 'fixture');
  const mcp = adapter(source, auth, undefined, {
    updates,
    valid: () => true,
    call: async (input) => service.dotRequest(key, input),
  });
  const call = async (name: string, key: string, extra = {}) => {
    const response = await mcp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host: '127.0.0.1:undefined', 'x-internal-auth': auth },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { key, ...extra } },
      },
    });
    const { error, result } = response.json();
    return error ? { error } : JSON.parse(result.content[0].text);
  };
  const cancel = (key: string) => call('cancel_project_task', key);
  const read = (key: string) => call('get_project_request', key);
  const release = (thread: string, status: 'interrupted' | 'completed' = 'interrupted') =>
    writeFileSync(join(dir, thread, 'release-stop'), status);
  const calls = (method: string) =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((r) => r.method === method);
  t.after(async () => {
    for (const thread of [worker, sibling]) release(thread);
    for (const id of runs['controls'].keys()) await runs.stop(id);
    await until(() => !runs['controls'].size, 'fixture shutdown');
    await mcp.close();
    updates.close();
    source.close();
    await service.close();
    spool.close();
    store.close();
    for (const [k, v] of prior) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const start = async (requestKey: string, task: string, thread: string, escalate = true) => {
    // Seed the completed lead, then use the real assignment link, runner IPC and mock App Server.
    const receipt = await call('submit_project_task', requestKey, { brief: 'Synthetic work' });
    assert.equal(receipt.state, 'queued');
    const id = randomUUID();
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
      id,
      '',
      JSON.stringify({
        id,
        sessionId: coordinator,
        status: 'ended',
        turnStarted: true,
        completionObserved: true,
      }),
    );
    db.prepare("UPDATE coord_messages SET state='ended',execution=? WHERE seq=?").run(
      id,
      receipt.seq,
    );
    const text = 'ASYNC_CHOICE_LIVE_STOP';
    const { seq } = (await service.command(lead, () => ({
      op: 'submit',
      requestKey,
      to: thread,
      task,
      revision: 1,
      text,
    }))) as { seq: number };
    const input: ExecutionRequest = {
      id: randomUUID(),
      mode: 'resume',
      sessionId: thread,
      cwd: join(dir, thread),
      prompt: text,
      sandbox: 'read-only',
      bypass: false,
      skipGitRepoCheck: true,
    };
    const record = await runs.launch(input, {
      group,
      role: 'worker',
      sequences: [seq],
      guard: () =>
        db
          .prepare("UPDATE coord_messages SET state='running',execution=?,launch=? WHERE seq=?")
          .run(input.id, JSON.stringify(input), seq),
    });
    await until(
      () =>
        record.status === 'failed' ||
        (record.taskId && runs.taskControls(record.taskId)?.questionControl),
      'worker question',
    );
    assert.equal(record.status, 'running', record.error ?? 'worker failed');
    let decision = '';
    service['questions'].tick(group, (q) => {
      if (q.key === requestKey) decision = q.decision;
    });
    assert.ok(decision);
    if (escalate) {
      await service.command(lead, () => ({ op: 'escalate-question', decision }));
      assert.equal((await read(requestKey)).liveQuestions[0].decision, decision);
    }
    const answer = () =>
      call('answer_project_question', requestKey, { decision, answers: [{ option: 1 }] });
    const turn = runs.liveTurn(thread)!;
    const ack = join(dir, thread, 'interrupt-ack');
    return { record, turn, decision, answer, ack };
  };

  // Deliver the first Stop to the real runner but hold its IPC callback.
  const holdStop = (id: string) => {
    const child = runs['controls'].get(id)!.child;
    const send = child.send.bind(child);
    let stops = 0;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    t.mock.method(
      child,
      'send',
      (message: { type: string }, callback: (error: Error | null) => void) => {
        if (message.type !== 'stop' || ++stops > 1) return send(message, callback);
        return send(message, (error) => void gate.then(() => callback(error)));
      },
    );
    return { resume, count: () => stops };
  };
  return {
    start,
    holdStop,
    runs,
    db,
    call,
    cancel,
    read,
    release,
    calls,
    service,
    spool,
    spoolPath,
    source,
    grant,
    token,
    worker,
    sibling,
    coordinator,
    group,
  };
}

test('cancel_project_task cannot claim a dashboard Stop awaiting delivery', async (t) => {
  const { start, worker, runs, holdStop, cancel, db, release, read } = fixture(t);
  const target = await start('race', 'RACE', worker);
  const gate = holdStop(target.record.id);
  const dashboard = runs.stop(target.record.id);
  let competing;
  try {
    await until(() => existsSync(target.ack), 'dashboard interrupt');
    competing = await cancel('race');
  } finally {
    gate.resume();
    await dashboard;
  }
  // Preserve the dashboard's own Stop semantics without crediting the project
  // when this native turn actually completes normally.
  release(worker, 'completed');
  await until(() => target.record.status === 'stopped', 'dashboard stop');
  assert.equal((await read('race')).stopRequest, undefined);
  assert.ok(competing.error);
  assert.equal(gate.count(), 1);
  assert.equal(db.prepare('SELECT 1 FROM coord_dot_stops').get(), undefined);
});

test('cancel_project_task keeps natural completion when dashboard Stop overlaps', async (t) => {
  const { start, worker, runs, holdStop, cancel, read, calls } = fixture(t);
  const target = await start('race', 'RACE', worker);
  const gate = holdStop(target.record.id);
  const project = cancel('race');
  let dashboard;
  try {
    await until(() => existsSync(target.ack), 'worker interrupt');
    const pending = await read('race');
    assert.equal(pending.stopRequest, 'unconfirmed');
    assert.equal(pending.liveQuestions[0].decision, target.decision);
    dashboard = runs.stop(target.record.id);
  } finally {
    gate.resume();
  }
  await dashboard;
  assert.equal(gate.count(), 1);
  assert.equal((await project).stopRequest, 'requested');
  assert.equal((await target.answer()).answered, true);
  await until(() => target.record.status === 'ended', 'completion won');
  assert.equal((await read('race')).stopRequest, 'ended');
  assert.equal(calls('turn/interrupt').length, 1);
});

test('cancel_project_task during launch preparation defers live question review', async (t) => {
  const { start, worker, coordinator, spool, service, runs, db, cancel, release, holdStop, group } =
    fixture(t);
  const target = await start('review', 'REVIEW', worker, false);
  const task = spool.attach(coordinator, {
    kind: 'created',
    title: 'lead',
    machine: 'fixture',
    project: 'dot-workflow-test',
    objective: 'review',
    demo: false,
  });
  spool.finish(task);
  const gate = holdStop(target.record.id);
  let status: string | undefined;
  let eligible: boolean | undefined;
  const launch = t.mock.method(
    runs,
    'launch',
    async (...[, options]: Parameters<Executions['launch']>) => {
      const pending = cancel('review');
      try {
        await until(() => existsSync(target.ack), 'interrupt during preparation');
        eligible = !!service['questions'].review(group, target.decision);
      } finally {
        gate.resume();
      }
      status = (await pending).stopRequest;
      options!.guard();
    },
  );
  await service.tick();
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(status, 'requested');
  const review = () =>
    db
      .prepare('SELECT execution, launch, state FROM coord_messages WHERE key=?')
      .get('live:' + target.decision)!;
  assert.equal(review().execution, null);
  assert.equal(review().launch, null);
  assert.equal(eligible, false);
  await service.tick();
  assert.equal(review().state, 'cancelled');
  assert.equal(launch.mock.callCount(), 1);
  release(worker);
  await until(() => target.record.status === 'stopped', 'exact worker interrupted');
});

test('cancel_project_task pins one enrolled worker through interrupt, completion and replay', async (t) => {
  const {
    start,
    runs,
    db,
    call,
    cancel,
    read,
    release,
    calls,
    service,
    spool,
    spoolPath,
    source,
    grant,
    token,
    worker,
    sibling,
    coordinator,
    group,
  } = fixture(t);
  const req = 'LAB-008-routing-v0504-r1';
  assert.equal(
    (await call('submit_project_task', 'pending', { brief: 'Withdraw' })).state,
    'queued',
  );
  assert.equal((await cancel('pending')).result.status, 'cancelled');
  assert.equal((await cancel('pending')).state, 'cancelled');
  rmSync(policyFile(spoolPath));
  assert.equal(
    (await call('submit_project_task', 'review', { brief: 'Withdraw' })).state,
    'approval',
  );
  assert.equal((await cancel('review')).result.status, 'cancelled');
  writeFileSync(policyFile(spoolPath), policyScope(grant), { mode: 0o600 });
  const target = await start(req, 'LAB-008', worker);
  const other = await start('other', 'SIBLING', sibling);
  const count = calls('turn/start').length;
  assert.equal(count, 2);
  const stale = { op: 'cancel', key: req, project: grant.project } as const;
  await assert.rejects(async () => service.dotRequest(token(), stale), /connection unavailable/);
  assert.ok((await call('cancel_project_task', req, { project: 'wrong' })).error);
  db.exec('UPDATE coord_groups SET paused=1');
  assert.ok((await cancel(req)).error);
  db.exec('UPDATE coord_groups SET paused=0');
  const change = db.prepare('UPDATE executions SET json=? WHERE id=?');
  for (const fields of [
    { taskId: other.record.taskId },
    { sessionId: sibling },
    { completionObserved: true },
    {
      coordination: {
        ...target.record.coordination,
        sequences: other.record.coordination!.sequences,
      },
    },
  ]) {
    change.run(JSON.stringify({ ...target.record, ...fields }), target.record.id);
    assert.ok((await cancel(req)).error);
  }
  change.run(JSON.stringify(target.record), target.record.id);
  assert.equal(db.prepare('SELECT 1 FROM coord_dot_stops').get(), undefined);
  assert.equal(calls('turn/interrupt').length, 0);
  const [first, retry] = await Promise.all([cancel(req), cancel(req)]);
  assert.equal(first.stopRequest, 'requested', JSON.stringify(first));
  assert.ok(['unconfirmed', 'requested'].includes(retry.stopRequest));
  await until(() => existsSync(target.ack), 'native interrupt');
  assert.equal(readFileSync(target.ack, 'utf8'), target.turn.turn);
  assert.deepEqual(
    calls('turn/interrupt').map((r) => r.params),
    [{ threadId: worker, turnId: target.turn.turn }],
  );
  assert.equal(target.record.status, 'running');
  assert.ok(!target.record.completionObserved);
  const review = 'live:' + target.decision;
  db.prepare(
    `INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,enqueued)
    VALUES(?,?,'outcome','LAB-008',1,'service',?,?,?,?)`,
  ).run(
    group,
    review,
    coordinator,
    coordinator,
    JSON.stringify({ liveQuestion: target.decision }),
    Date.now(),
  );
  await service.tick();
  assert.equal(
    db.prepare('SELECT state FROM coord_messages WHERE key=?').get(review)?.state,
    'cancelled',
  );
  const pending = await read(req);
  assert.equal(pending.stopRequest, 'requested');
  assert.equal(pending.result.status, 'delegated');
  assert.equal(pending.liveQuestions[0].decision, target.decision);
  assert.equal(runs.taskControls(target.record.taskId!)?.stopControl.stopping, true);
  release(worker);
  await until(() => target.record.status === 'stopped', 'verified interruption');
  assert.equal(target.record.completionObserved, true);
  const end = spool
    .batch()
    .find((e) => e.taskId === target.record.taskId && e.data.kind === 'run-ended');
  assert.ok(end?.data.kind === 'run-ended' && end.data.stopped);
  await service.tick();
  const stopped = await read(req);
  assert.equal(stopped.result.status, 'stopped');
  assert.equal(stopped.stopRequest, 'stopped');
  const final = db
    .prepare(
      "SELECT seq FROM coord_messages WHERE kind='dot-result' AND task=? ORDER BY seq DESC LIMIT 1",
    )
    .get(req)!;
  const event = source.nextResult(Number(final.seq) - 1, Number(final.seq))!;
  assert.equal(event.data.status, 'stopped');
  for (const value of [target.turn.turn, worker, target.record.taskId!, target.record.id])
    assert.ok(!JSON.stringify(stopped).includes(value));
  assert.equal(stopped.liveQuestions, undefined);
  assert.ok((await target.answer()).error);
  assert.deepEqual(stopped.decisionHistory, []);
  assert.deepEqual(runs.liveTurn(sibling), other.turn);
  assert.equal((await read('other')).liveQuestions[0].decision, other.decision);
  assert.equal(calls('turn/start').length, count);
  assert.equal(
    db.prepare("SELECT 1 FROM coord_messages WHERE kind='outcome' AND state!='cancelled'").get(),
    undefined,
  );

  // A real answer wins the race while interrupt is acknowledged but not terminal.
  assert.equal((await cancel('other')).stopRequest, 'requested');
  await until(() => existsSync(other.ack), 'sibling interrupt');
  assert.equal((await other.answer()).answered, true);
  await until(() => other.record.status === 'ended', 'completion won');
  assert.equal(other.record.completionObserved, true);
  const completed = spool
    .batch()
    .find((e) => e.taskId === other.record.taskId && e.data.kind === 'run-ended');
  assert.ok(completed?.data.kind === 'run-ended' && !completed.data.stopped);
  await service.tick();
  assert.equal((await read('other')).stopRequest, 'ended');
  assert.notEqual((await read('other')).result.status, 'stopped');
  assert.equal(calls('turn/start').length, count);

  const later = await start('later', 'NEXT', worker);
  assert.equal(later.record.taskId, target.record.taskId);
  assert.notEqual(later.turn.turn, target.turn.turn);
  assert.equal((await cancel(event.data.key)).result.status, 'stopped');
  await assert.rejects(runs.stop(later.record.id, target.turn.turn), /no longer live/);
  assert.ok((await target.answer()).error);
  assert.equal(calls('turn/interrupt').length, 2);
  assert.deepEqual(runs.liveTurn(worker), later.turn);

  // Withdrawing the owner's opt-in restores operator review, even on replay.
  rmSync(policyFile(spoolPath));
  assert.equal((await cancel('later')).stopRequest, 'awaiting-dashboard-stop');
  writeFileSync(policyFile(spoolPath), policyScope(grant), { mode: 0o600 });
  assert.equal((await cancel('later')).stopRequest, 'awaiting-dashboard-stop');
  assert.equal(calls('turn/interrupt').length, 2);
  assert.deepEqual(runs.liveTurn(worker), later.turn);
});
