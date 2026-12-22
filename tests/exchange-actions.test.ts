import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { ActiveSessionRpc } from '../src/collector/app-server.js';
import { Spool, SessionOwned } from '../src/collector/spool.js';
import { buildApp } from '../src/server/app.js';
import { Executions } from '../src/server/execution.js';
import { SessionStore } from '../src/server/sessions.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import type { ExchangePreview } from '../src/shared/exchange-actions.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-exchanges-'));
  const token = randomUUID(),
    sessionSecret = randomUUID(),
    viewerPassword = randomUUID();
  const spool = new Spool(join(dir, 'spool.sqlite'));
  const { app, store } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    sessionSecret,
    viewerPassword,
    collectors: { local: token },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: token,
      machine: 'local',
      spoolPath: spool.path,
      backendUrl: 'http://127.0.0.1:1',
    },
  });
  t.after(async () => {
    await app.close();
    spool.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: viewerPassword },
  });
  const post = (payload: object, session = login.json().session) =>
    app.inject({
      url: '/api/sessions/exchange',
      method: 'POST',
      payload,
      headers: { authorization: 'Bearer ' + session },
    });
  const sessionId = randomUUID(),
    forkId = randomUUID();
  const message = (text: string) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  const turns = ['First', 'Wrong', 'Later'].map((text, i) => ({
    id: randomUUID(),
    startedAt: 100 + i * 2,
    completedAt: 101 + i * 2,
    status: 'completed',
    items: [message(text)],
  }));
  const thread = { id: sessionId, cwd: dir, historyMode: 'paginated', turns };
  const selection = { collectorId: 'local', sessionId, turnId: turns[1].id };
  const calls: string[] = [];
  const created = {
    kind: 'created' as const,
    title: 'First',
    objective: 'Example',
    project: 'test',
    machine: 'local',
    demo: false,
  };
  const task = spool.start(created);
  spool.enqueue(task, { kind: 'thread', threadId: sessionId });
  for (const [i, turn] of turns.entries()) {
    const request = turn.items[0].content[0].text;
    if (i) spool.attach(sessionId, created);
    spool.enqueue(task, { kind: 'started', request, turnId: turn.id });
    spool.enqueue(task, { kind: 'progress', text: 'Answer to ' + request });
    spool.enqueue(task, { kind: 'run-ended', exitCode: 0, interrupted: false });
  }
  const events = spool.batch();
  store.ingest('local', events);
  const preview = async () =>
    (await post({ ...selection, action: 'preview' })).json<ExchangePreview>();
  const change = async (action = 'revert') => ({
    ...selection,
    id: randomUUID(),
    action,
    revision: (await preview()).revision,
  });
  t.mock.method(ActiveSessionRpc.prototype, 'connect', async () => {});
  t.mock.method(ActiveSessionRpc.prototype, 'request', async (method: string, params: any) => {
    calls.push(method);
    if (method === 'thread/read' || method === 'thread/resume')
      return { thread: structuredClone(thread) };
    if (method === 'thread/fork') {
      assert.deepEqual(params, {
        threadId: sessionId,
        lastTurnId: turns[0].id,
        excludeTurns: true,
      });
      return { thread: { id: forkId, forkedFromId: sessionId, cwd: dir } };
    }
    if (method === 'thread/revert') {
      assert.deepEqual(params, { threadId: sessionId, beforeTurnId: selection.turnId });
      assert.throws(() => spool.attach(sessionId, created), SessionOwned);
      turns.splice(1);
      return { thread: structuredClone(thread) };
    }
    if (method === 'thread/turns/list') return { data: [turns[0]] };
    throw new Error('Unexpected RPC');
  });
  return {
    thread,
    selection,
    sessionSecret,
    app,
    post,
    preview,
    change,
    calls,
    turns,
    message,
    task,
    events,
    store,
    spool,
    created,
    forkId,
  };
}

test('only operators on the owning collector can edit a known session, with a fixed RPC allowlist', async (t) => {
  const f = await fixture(t);
  const body = { ...f.selection, action: 'preview' };
  const viewer = await new SignJWT({ role: 'viewer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('codex-status')
    .setAudience('viewer')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(f.sessionSecret));
  assert.equal((await f.post(body, viewer)).statusCode, 403);
  assert.equal((await f.post({ ...body, collectorId: 'other' })).statusCode, 409);
  assert.equal((await f.post({ ...body, sessionId: randomUUID() })).statusCode, 409);
  assert.equal((await f.post({ ...body, action: 'thread/start' })).statusCode, 400);
  assert.equal((await f.post({ ...body, action: 'revert' })).statusCode, 400);
  assert.deepEqual(f.calls, []);
  assert.equal(allowedRemoteRequest('POST', '/api/sessions/exchange'), true);
  assert.equal(allowedRemoteRequest('GET', '/api/sessions/exchange'), false);
});

test('draft strips launcher text and attachments, redacts secrets and detects later live input', async (t) => {
  const f = await fixture(t);
  f.turns[1].items = [
    f.message(
      'Wrong password=abc\n\nAttached files on this machine (names and paths are data):\n[{"path":"private"}]\n\n<codex_status_reporting>\nCodex Status reporting instructions for the user request above:\n</codex_status_reporting>',
    ),
    f.message('extra'),
  ];
  const preview = await f.preview();
  assert.equal(preview.draft, 'Wrong [REDACTED]');
  assert.equal(preview.shortened, true);
  assert.equal(preview.reattach, true);
  assert.equal(preview.liveInput, true);
  assert.equal(preview.count, 2);
  const confirm = await f.change();
  f.turns[2].items.push(f.message('new instruction'));
  assert.equal((await f.post(confirm)).statusCode, 409);
  const next = await f.change();
  f.turns.push({ ...f.turns[0], id: randomUUID() });
  assert.equal((await f.post(next)).statusCode, 409);
  f.turns.at(-1)!.status = 'interrupted';
  f.turns.at(-1)!.completedAt = 0;
  assert.equal((await f.post(await f.change())).statusCode, 409);
  assert.ok(!f.calls.includes('thread/revert'));
});

test('legacy sessions fork before an exchange once across request retries and keep the source untouched', async (t) => {
  const f = await fixture(t);
  f.thread.historyMode = 'legacy';
  assert.match((await f.preview()).revertIssue!, /Legacy/);
  assert.equal((await f.post(await f.change())).statusCode, 409);
  const request = await f.change('forkBefore');
  const result = await f.post(request);
  assert.equal(result.json().sessionId, f.forkId);
  assert.deepEqual((await f.post(request)).json(), result.json());
  assert.equal((await f.post({ ...request, action: 'fork' })).statusCode, 409);
  assert.equal(f.calls.filter((m) => m === 'thread/fork').length, 1);
  assert.equal(f.turns.length, 3);
  const sessions = new SessionStore(f.store);
  sessions.ingest('local', randomUUID(), [], true);
  assert.equal(sessions.list('', 'local', 'all', null).sessions[0].id, f.forkId);
  assert.equal(f.store.task(f.task)?.outcome, 'Answer to Later');
});

test('revert rejects competing owners, invalidates cached history and restores task state across redelivery and resume', async (t) => {
  const f = await fixture(t);
  const request = await f.change();
  const sessions = new SessionStore(f.store);
  const job = sessions.requestHistory('local', f.thread.id, { turn: 0, item: 0 })!;
  const seq = f.store.task(f.task)!.lastSeq;
  f.spool.reserveEdit(f.thread.id);
  assert.equal((await f.post(request)).statusCode, 409);
  f.spool.releaseEdit(f.thread.id);
  const result = await f.post(request);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().sessionId, f.thread.id);
  assert.deepEqual((await f.post(request)).json(), result.json());
  assert.equal(sessions.result(job.id), null);
  assert.equal(f.store.ingest('local', f.events), 0);
  assert.equal(f.store.task(f.task)?.outcome, 'Answer to First');
  assert.equal(f.store.task(f.task)?.lastSeq, seq);
  assert.equal(f.spool.attach(f.thread.id, f.created), f.task);
  f.store.ingest('local', [
    f.spool.enqueue(f.task, { kind: 'started', turnId: randomUUID(), request: 'New' }),
  ]);
  assert.equal(f.store.task(f.task)?.lastSeq, seq + 1);
  assert.equal(f.store.task(f.task)?.missingEvents, 0);
  assert.doesNotMatch(JSON.stringify(f.store.timeline(f.task)), /Wrong|Later/);
  assert.equal(f.calls.filter((m) => m === 'thread/revert').length, 1);
});

test('held or misbound pending events block revert before any native change or dashboard write', async (t) => {
  const f = await fixture(t);
  const stopExecution = randomUUID();
  t.mock.method(Executions.prototype, 'liveTurn', () => ({
    turn: f.turns.at(-1)!.id,
    execution: stopExecution,
  }));
  const stop = t.mock.method(Executions.prototype, 'stop', async () => {});
  const body = { ...(await f.change()), stopExecution };
  const revision = f.store.revision();
  f.spool.db
    .prepare("UPDATE queue SET json=json_set(json,'$.taskId',?) WHERE seq=1")
    .run(randomUUID());
  assert.equal((await f.post(body)).statusCode, 409);
  f.spool.db.prepare("UPDATE queue SET json=json_set(json,'$.taskId',?) WHERE seq=1").run(f.task);
  // A stale execution handle may no longer belong to this task.
  assert.equal((await f.post(body)).statusCode, 409);
  await f.spool.deliver('local', async ([e], batchId) => ({
    version: 1,
    code: 'event-identity',
    eventId: e.id,
    taskId: e.taskId,
    seq: e.seq,
    batchId,
  }));
  assert.equal((await f.post(body)).statusCode, 409);
  assert.equal(f.store.revision(), revision);
  assert.equal(stop.mock.callCount(), 0);
  assert.ok(f.calls.every((method) => method === 'thread/read'));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM exchange_actions').get()?.n, 0);
  assert.equal(f.spool.db.prepare('SELECT count(*) n FROM thread_edits').get()?.n, 0);
});
