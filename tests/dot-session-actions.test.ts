import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { Spool } from '../src/collector/spool.js';
import { Coordination } from '../src/server/coordination.js';
import { coordinationRoutes } from '../src/server/coordination-routes.js';
import { digest, DotError, type Grant } from '../src/server/dot/binding.js';
import { localCall } from '../src/server/dot/connection.js';
import { Events } from '../src/server/dot/events.js';
import { folderFile, prepareFolders } from '../src/server/dot/folders.js';
import { adapter } from '../src/server/dot/server.js';
import { reserveSessionTurn, sessionNotice, turnRef } from '../src/server/dot/session-turns.js';
import { sessionTargets } from '../src/server/dot/sessions.js';
import { StatusSource } from '../src/server/dot/status.js';
import { Executions } from '../src/server/execution.js';
import { SessionStore } from '../src/server/sessions.js';
import { Store } from '../src/server/store.js';
import type { ExecutionRecord } from '../src/shared/execution.js';

test('private MCP Stop and Done use only the exact standalone task on its original machine', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dot-actions-'));
  const cwd = join(dir, 'project'),
    path = join(dir, 'dashboard'),
    spoolPath = join(dir, 'spool');
  const store = new Store(path),
    { db } = store;
  new SessionStore(store);
  const spool = new Spool(spoolPath);
  const runs = new Executions(store, {
    enabled: true,
    machine: 'fixture',
    collectorId: 'local',
    collectorToken: randomUUID(),
    backendUrl: 'https://test.invalid',
    spoolPath,
  });
  const launch = t.mock.method(runs, 'launch', () => assert.fail('No launch allowed'));
  const service = new Coordination(store, runs);
  await service.close(); // Disable background dispatch.
  const key = randomBytes(32).toString('base64url');
  const profile = JSON.stringify({ cwd: join(dir, 'lead') });
  const grant: Grant = {
    id: randomUUID(),
    mode: 'review',
    group: randomUUID(),
    coordinator: randomUUID(),
    project: 'fixture',
    tokenHash: digest(key),
    profileHash: digest(profile),
    cwd: join(dir, 'lead'),
  };
  db.prepare(
    "INSERT INTO coord_groups VALUES(?,?,'fixture','local','https://test.invalid',0,1)",
  ).run(grant.group, grant.coordinator);
  db.prepare("INSERT INTO coord_members VALUES(?,?,'coordinator',?,?)").run(
    grant.group,
    grant.coordinator,
    profile,
    randomUUID(),
  );
  for (const d of [cwd, join(dir, 'other'), grant.cwd, spoolPath + '.dot'])
    mkdirSync(d, { mode: 0o700 });
  const setGrant = (fields: Partial<Grant> = {}) =>
    writeFileSync(join(spoolPath + '.dot', 'grant.json'), JSON.stringify({ ...grant, ...fields }), {
      mode: 0o600,
    });
  setGrant();
  const policy = prepareFolders(grant, dir, 'workspace-write');
  const setPolicy = (fields = {}) =>
    writeFileSync(folderFile(spoolPath), JSON.stringify({ ...policy, ...fields }), { mode: 0o600 });
  setPolicy();

  // Keep both HTTP boundaries in memory. The real adapter, localCall, typed
  // service route and grant authorization run without opening a socket.
  const api = Fastify();
  coordinationRoutes(api, service, async () => false);
  api.setErrorHandler((error, _, reply) => {
    if (error instanceof DotError) return reply.code(error.status).send({ error: error.message });
    throw error;
  });
  let dropReceipt = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:1/api/coordination/dot');
    const result = await api.inject({
      method: 'POST',
      url: '/api/coordination/dot',
      headers: init.headers as Record<string, string>,
      payload: String(init.body),
    });
    return new Response(dropReceipt ? '{}' : result.body, { status: result.statusCode });
  });
  const source = new StatusSource(path, grant.group, grant.project, grant, spoolPath);
  const updates = new Events(source, ':memory:', 'fixture');
  const token = randomBytes(32).toString('base64url');
  const mcp = adapter(source, token, undefined, {
    valid: () => true,
    updates,
    call: localCall(1, key),
  });
  t.after(async () => {
    await mcp.close();
    await api.close();
    await service.close();
    updates.close();
    source.close();
    spool.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rpc = (method: string, params = {}, auth = token) =>
    mcp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host: '127.0.0.1:undefined', 'x-internal-auth': auth },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
  const call = async (name: string, args: object) => {
    const response = await rpc('tools/call', { name, arguments: args });
    assert.equal(response.statusCode, 200);
    const { result, error } = response.json();
    return error ? { error } : JSON.parse(result.content[0].text);
  };
  const tools = (await rpc('tools/list')).json().result.tools;
  const stop = 'stop_session',
    done = 'mark_session_done';
  for (const name of [stop, done]) {
    const tool = tools.find((item: { name: string }) => item.name === name);
    assert.deepEqual(tool.inputSchema.required, ['target', 'task', 'expectedSeq', 'requestId']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
  }
  const folder = async (path: string) => (await call('list_session_folders', { path })).target;
  const target = await folder('project'),
    other = await folder('other');
  assert.ok(target && other && target !== other);
  const [binding] = sessionTargets(spoolPath, grant, target);
  const flush = () => {
    const events = spool.batch();
    store.ingest('local', events);
    spool.ack(events.map((e) => e.id));
  };
  const create = () => {
    const createdAt = new Date().toISOString();
    const sessionId = randomUUID(),
      id = randomUUID();
    const taskId = spool.start({
      kind: 'created',
      title: 'Synthetic',
      project: 'test',
      objective: 'Keep history',
      workingDirectory: cwd,
      machine: 'fixture',
      demo: false,
    });
    spool.enqueue(taskId, { kind: 'thread', threadId: sessionId });
    spool.enqueue(taskId, { kind: 'started' });
    flush();
    const record: ExecutionRecord = {
      id,
      taskId,
      sessionId,
      createdAt,
      cwd,
      standaloneDot: true,
      mode: 'new',
      status: 'running',
      exitCode: null,
      turnStarted: true,
      runSettings: { sandbox: 'workspace-write', skipGitRepoCheck: true, bypass: false },
    };
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(id, 'fixture', JSON.stringify(record));
    reserveSessionTurn(db, id, binding);
    const update = (fields: Partial<ExecutionRecord>) =>
      db
        .prepare('UPDATE executions SET json=? WHERE id=?')
        .run(JSON.stringify({ ...record, ...fields }), id);
    const row = async () => {
      const page = await call('list_sessions', { target });
      for (const privateValue of [id, taskId, sessionId, cwd, key, token])
        assert.ok(!JSON.stringify(page).includes(privateValue));
      return page.sessions.find((item: { turn: string }) => item.turn === turnRef(id));
    };
    const request = async () => {
      const { task, expectedSeq } = await row();
      assert.match(task, /^task-[0-9a-f]{32}$/);
      assert.equal(expectedSeq, store.task(taskId)!.lastSeq);
      return { target, task, expectedSeq, requestId: randomUUID() };
    };
    const finish = (stopped: boolean) => {
      runs['controls'].delete(id);
      spool.enqueue(taskId, { kind: 'turn-ended', failed: false, message: 'Saved evidence' });
      spool.enqueue(taskId, { kind: 'run-ended', exitCode: 0, interrupted: false, stopped });
      flush();
      update({ status: stopped ? 'stopped' : 'ended', exitCode: 0, completionObserved: true });
      sessionNotice(db, id, 'finished');
    };
    return { id, sessionId, taskId, record, row, request, update, finish };
  };
  const refused = async (name: string, args: object, pattern: RegExp) => {
    const result = await call(name, args);
    assert.match(result.error?.message ?? '', pattern, JSON.stringify(result));
  };

  const live = create();
  const first = await live.request();
  assert.equal(
    (await rpc('tools/call', { name: stop, arguments: first }, 'wrong')).statusCode,
    401,
  );
  for (const fields of [
    { task: live.taskId },
    { expectedSeq: 0 },
    { requestId: '' },
    { cwd },
    { permission: 'full-access' },
  ])
    await refused(stop, { ...first, ...fields }, /Invalid parameters/);
  for (const name of [stop, done]) {
    await refused(name, { ...first, target: other }, /Task unavailable/);
    await refused(name, { ...first, target: 'missing' }, /target unavailable/);
    await refused(name, { ...first, expectedSeq: first.expectedSeq - 1 }, /Task changed/);
  }
  await refused(stop, first, /live Stop control/);
  await refused(done, first, /verified ended review/);
  setGrant({ tokenHash: digest('revoked') });
  await refused(stop, first, /connection unavailable/);
  setGrant({ mode: 'direct' });
  await refused(stop, first, /reviewed connection/);
  setGrant();
  setPolicy({ maximum: 'read-only' });
  await refused(stop, first, /Task unavailable/);
  setPolicy();
  db.exec("UPDATE coord_groups SET machine='different'");
  await refused(stop, first, /connection unavailable/);
  db.exec("UPDATE coord_groups SET machine='fixture'");
  live.update({ standaloneDot: undefined });
  await refused(stop, first, /Task unavailable/);
  live.update({});
  db.prepare("UPDATE dot_session_turns SET scope='wrong' WHERE execution=?").run(live.id);
  await refused(stop, first, /Task unavailable/);
  db.prepare('UPDATE dot_session_turns SET scope=? WHERE execution=?').run(binding.scope, live.id);

  // Exercise Executions.stop itself. Hold only the synthetic child IPC callback.
  let sends = 0;
  let confirm!: () => void;
  const sent = new Promise<void>((resolve) => {
    const child = {
      send(message: unknown, callback: () => void) {
        assert.deepEqual(message, { type: 'stop' });
        sends++;
        confirm = callback;
        resolve();
      },
    } as unknown as ChildProcess;
    runs['controls'].set(live.id, { record: live.record, child, questions: new Map() });
  });
  spool.enqueue(live.taskId, { kind: 'progress', text: 'Newer local update' });
  await refused(stop, first, /Task changed/);
  flush();
  const stopping = await live.request();
  const pending = call(stop, stopping);
  assert.equal(await Promise.race([sent, pending]), undefined, 'Stop did not wait for IPC');
  await refused(stop, stopping, /unconfirmed/);
  await refused(stop, { ...stopping, requestId: randomUUID() }, /already requested/);
  confirm();
  const accepted = await pending;
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.state, 'running');
  assert.equal((await live.row()).stopRequested, true);
  assert.equal((await live.row()).state, 'running');
  assert.deepEqual(await call(stop, stopping), accepted);
  await refused(done, stopping, /different input/);
  await refused(stop, { ...stopping, expectedSeq: stopping.expectedSeq + 1 }, /different input/);
  live.finish(true);
  assert.equal((await live.row()).state, 'stopped');
  assert.deepEqual(await call(stop, stopping), accepted);
  await refused(stop, { ...stopping, requestId: randomUUID() }, /Task changed/);
  const terminal = await live.request();
  const already = await call(stop, terminal);
  assert.equal(already.outcome, 'already-terminal');
  assert.equal(already.state, 'stopped');
  assert.deepEqual(await call(stop, terminal), already);
  assert.equal(sends, 1);
  await refused(done, await live.request(), /verified ended review/);

  const review = create();
  review.finish(false);
  const before = store.task(review.taskId)!;
  const args = await review.request();
  const file = join(cwd, 'work.txt');
  writeFileSync(file, 'preserve');
  db.exec('UPDATE coord_groups SET paused=1');
  await refused(done, args, /unpaused/);
  db.exec('UPDATE coord_groups SET paused=0');
  for (const fields of [
    { status: 'unknown' },
    { status: 'running' },
    { status: 'starting' },
    { completionObserved: false },
    { stopRequested: true },
    { unconfirmedQuestions: 1 },
  ] as const) {
    review.update({ status: 'ended', completionObserved: true, exitCode: 0, ...fields });
    await refused(done, args, /verified ended review/);
  }
  review.update({ status: 'ended', exitCode: 0, completionObserved: true });
  const setTask = (fields: object) =>
    db
      .prepare('UPDATE tasks SET json=? WHERE id=?')
      .run(JSON.stringify({ ...before, ...fields }), review.taskId);
  for (const fields of [
    { status: 'needs_input' },
    { endedAt: null },
    { endedAt: '2099-01-01T00:00:00.000Z' },
    { replyQuestion: {} },
    { status: 'waiting_for_workers' },
  ]) {
    setTask(fields);
    await refused(done, args, /verified ended review/);
  }
  for (const fields of [
    { machine: 'other' },
    { demo: true },
    { workingDirectory: dir },
    { threadId: live.sessionId },
  ]) {
    setTask(fields);
    await refused(done, args, /Task unavailable/);
  }
  setTask({});
  db.prepare('UPDATE tasks SET collector=? WHERE id=?').run('other', review.taskId);
  await refused(done, args, /Task unavailable/);
  db.prepare('UPDATE tasks SET collector=? WHERE id=?').run('local', review.taskId);
  assert.deepEqual(store.task(review.taskId), before);
  assert.equal((await call(stop, await review.request())).state, 'ended');
  dropReceipt = true;
  await refused(done, args, /Action unconfirmed/);
  dropReceipt = false;
  const result = await call(done, args);
  assert.equal(result.outcome, 'done');
  assert.equal(result.status, 'completed');
  assert.equal(result.seq, before.lastSeq + 1);
  assert.equal((await review.row()).status, 'completed');
  assert.deepEqual(await call(done, args), result);
  await refused(done, { ...args, requestId: randomUUID() }, /Task changed/);
  await refused(done, { ...args, expectedSeq: result.seq }, /different input/);
  await refused(done, { ...terminal, requestId: args.requestId }, /different input/);
  setGrant({ tokenHash: digest('revoked') });
  await refused(done, args, /connection unavailable/);
  setGrant();
  assert.equal(spool.stats().queued, 1);
  flush();
  const after = store.task(review.taskId)!;
  assert.equal(after.outcome, 'Saved evidence');
  assert.equal(after.endedAt, before.endedAt);
  assert.equal(after.threadId, before.threadId);
  assert.equal(readFileSync(file, 'utf8'), 'preserve');
  assert.equal(
    store.timeline(review.taskId).events.filter((e) => e.data.kind === 'review').length,
    1,
  );

  // A newer resume on this card invalidates its old handle, even on a replay.
  const next = { ...review.record, id: randomUUID(), mode: 'resume' };
  db.prepare('INSERT INTO executions VALUES(?,?,?)').run(next.id, 'fixture', JSON.stringify(next));
  reserveSessionTurn(db, next.id, binding);
  await refused(done, args, /Task unavailable/);
  await refused(
    stop,
    { ...args, expectedSeq: result.seq, requestId: randomUUID() },
    /Task unavailable/,
  );
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(sends, 1);
});
