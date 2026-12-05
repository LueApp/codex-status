import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/server/store.js';
import { SessionStore } from '../src/server/sessions.js';
import { Spool } from '../src/collector/spool.js';
import { execArguments } from '../src/collector/exec-runner.js';
import { ExecAdapter } from '../src/collector/adapter.js';
import { CatalogRpc } from '../src/collector/app-server.js';
import { SessionCatalog, historyPage, sessionSummary } from '../src/collector/catalog.js';
import { createAuth } from '../src/server/auth.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import { buildApp } from '../src/server/app.js';
import type { SavedSession } from '../src/shared/sessions.js';

const summary = (id = randomUUID(), archived = false): SavedSession => ({
  id,
  title: 'Saved session',
  preview: 'Preview',
  project: 'project',
  machine: 'machine',
  source: 'cli',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archived,
});
test('exec new/resume preserve bypass and keep resume JSON/options in the supported position', () => {
  const flag = '--dangerously-bypass-approvals-and-sandbox';
  assert.deepEqual(execArguments('/tmp/project', [flag]), [
    'exec',
    '--color',
    'never',
    '-C',
    '/tmp/project',
    '--json',
    flag,
    '-',
  ]);
  const session = randomUUID();
  assert.deepEqual(execArguments('/tmp/project', ['--sandbox', 'read-only', flag], session), [
    'exec',
    '--color',
    'never',
    '-C',
    '/tmp/project',
    '--sandbox',
    'read-only',
    'resume',
    '--json',
    flag,
    session,
    '-',
  ]);
  assert.throws(() => execArguments('/tmp/project', ['--json']));
  assert.throws(() => execArguments('/tmp/project', [], 'not-a-session-id'));
});
test('catalog reader rejects control methods', async () => {
  const reader = new CatalogRpc();
  await assert.rejects(() => reader.request('thread/resume' as never, {}), /Read-only/);
  await assert.rejects(() => reader.request('turn/start' as never, {}), /Read-only/);
});
test('a monitored thread can load history before catalog sync without crossing collectors', () => {
  const store = new Store(':memory:'),
    catalog = new SessionStore(store);
  const taskId = randomUUID(),
    sessionId = randomUUID();
  try {
    store.ingest('one', [
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 1,
        at: new Date().toISOString(),
        data: {
          kind: 'created',
          title: 'Resumed task',
          objective: 'Continue',
          project: 'project',
          machine: 'PC',
          demo: false,
        },
      },
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 2,
        at: new Date().toISOString(),
        data: { kind: 'thread', threadId: sessionId },
      },
    ]);
    assert.equal(catalog.rename('two', sessionId, 'Other PC'), false);
    const revision = store.taskRevision();
    assert.equal(catalog.rename('one', sessionId, 'Named before sync'), true);
    assert.ok(store.taskRevision() > revision);
    assert.equal(catalog.displayTask(store.task(taskId)!).title, 'Named before sync');
    assert.equal(catalog.list('', '', 'all', null).total, 0);
    assert.equal(catalog.requestHistory('two', sessionId, { turn: 0, item: 0 }), null);
    assert.equal(catalog.requestHistory('one', randomUUID(), { turn: 0, item: 0 }), null);
    const job = catalog.requestHistory('one', sessionId, { turn: 0, item: 0 });
    assert.ok(job);
    assert.equal(catalog.poll('two').length, 0);
    assert.equal(catalog.poll('one')[0].sessionId, sessionId);
    assert.equal(
      store.snapshot(35000).tasks.length,
      1,
      'History reads must not create or resume tasks',
    );
    catalog.ingest('one', randomUUID(), [], true);
    catalog.ingest('one', randomUUID(), [summary(sessionId)], true);
    assert.equal(catalog.list('', 'one', 'all', null).sessions[0].title, 'Named before sync');
  } finally {
    store.close();
  }
});
test('catalog pagination includes more than 500 sessions, all sources and archived rows without inventing live status', () => {
  const store = new Store(':memory:'),
    catalog = new SessionStore(store),
    scan = randomUUID();
  const rows = Array.from({ length: 527 }, (_, i) => ({
    ...summary(undefined, i % 2 === 0),
    source: i % 2 ? 'exec' : 'cli',
  }));
  for (let i = 0; i < rows.length; i += 100)
    catalog.ingest('one', scan, rows.slice(i, i + 100), false);
  catalog.ingest('one', scan, [], true);
  let cursor = null,
    found: string[] = [];
  do {
    const page = catalog.list('', '', 'all', cursor);
    assert.equal(page.total, 527);
    found.push(...page.sessions.map((s) => s.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(new Set(found).size, 527);
  assert.equal(catalog.list('', 'one', 'yes', null).total, 264);
  assert.equal(catalog.list('', 'two', 'all', null).total, 0);
  assert.equal(catalog.list('', '', 'all', null).sessions[0].monitoredTaskId, null);
  const newer = randomUUID();
  catalog.ingest('one', newer, rows.slice(0, 1), false);
  assert.equal(
    catalog.list('', '', 'all', null).total,
    527,
    'incomplete sync must not delete previously known sessions',
  );
  catalog.ingest('one', newer, [], true);
  assert.equal(catalog.list('', '', 'all', null).total, 1);
  store.close();
});
test('session names survive catalog refreshes and are scoped to the collector', () => {
  const store = new Store(':memory:');
  try {
    const catalog = new SessionStore(store);
    const session = summary();
    catalog.ingest('one', randomUUID(), [session], true);
    catalog.ingest('two', randomUUID(), [session], true);
    assert.equal(catalog.rename('one', session.id, 'Sprint notes'), true);
    assert.equal(catalog.rename('missing', session.id, 'Other'), false);
    catalog.ingest('one', randomUUID(), [{ ...session, archived: true }], true);
    const renamed = catalog.list('sprint', '', 'yes', null);
    assert.equal(renamed.total, 1);
    assert.equal(renamed.sessions[0].title, 'Sprint notes');
    assert.equal(catalog.list('', 'two', 'all', null).sessions[0].title, session.title);
  } finally {
    store.close();
  }
});
test('upgrading the catalog preserves existing dashboard names', () => {
  const store = new Store(':memory:');
  try {
    store.db.exec(`CREATE TABLE session_names (collector TEXT, id TEXT, name TEXT,
      PRIMARY KEY(collector,id), FOREIGN KEY(collector,id) REFERENCES sessions(collector,id) ON DELETE CASCADE);
      CREATE TABLE sessions (collector TEXT, id TEXT, created TEXT, json TEXT, scan TEXT, synced TEXT, PRIMARY KEY(collector,id));`);
    const session = summary();
    store.db
      .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
      .run(
        'one',
        session.id,
        session.createdAt,
        JSON.stringify(session),
        randomUUID(),
        session.updatedAt,
      );
    store.db
      .prepare('INSERT INTO session_names VALUES (?,?,?)')
      .run('one', session.id, 'Existing name');
    const catalog = new SessionStore(store);
    assert.equal(catalog.list('', 'one', 'all', null).sessions[0].title, 'Existing name');
    assert.equal(store.db.prepare('PRAGMA foreign_key_list(session_names)').get(), undefined);
  } finally {
    store.close();
  }
});
test('renaming through the dashboard requires an operator and a valid name', async () => {
  const config = {
    mode: 'local' as const,
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: randomUUID() },
    dbPath: ':memory:',
  };
  const { app, store } = await buildApp(config);
  try {
    const session = summary();
    new SessionStore(store).ingest('local', randomUUID(), [session], true);
    const auth = createAuth(config);
    const viewer = await auth.issue(undefined, 'viewer');
    const operator = await auth.issue(undefined, 'operator');
    const url = '/api/sessions/rename';
    const rename = (token: string, name: string, sessionId = session.id) =>
      app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer ' + token },
        payload: { collectorId: 'local', sessionId, name },
      });
    assert.equal(allowedRemoteRequest('POST', url), true);
    assert.equal((await rename(viewer, 'Private draft')).statusCode, 403);
    assert.equal((await rename(operator, '   ')).statusCode, 400);
    assert.equal((await rename(operator, 'x'.repeat(501))).statusCode, 400);
    assert.equal((await rename(operator, 'Missing', randomUUID())).statusCode, 404);
    assert.deepEqual((await rename(operator, '  New name  ')).json(), { name: 'New name' });
    const page = (
      await app.inject({
        url: '/api/sessions?search=New',
        headers: { authorization: 'Bearer ' + viewer },
      })
    ).json();
    assert.equal(page.canRename, false);
    assert.equal(page.sessions[0].title, 'New name');
  } finally {
    await app.close();
  }
});
test('history pages remain anchored as new turns arrive and render only selected bounded content', () => {
  const items = Array.from({ length: 90 }, (_, i) => ({
    id: `item-${i}`,
    type: 'agentMessage',
    text: `message-${i}`,
  }));
  const raw = {
    thread: { turns: [{ id: 'turn-one', items, status: 'completed', completedAt: 1700000000 }] },
  };
  const first = historyPage(raw, { turn: 0, item: 0 }, (s) => s, false);
  assert.equal(first.entries.length, 40);
  assert.equal(first.entries[0].text, 'message-89');
  const growing = {
    thread: {
      turns: [
        ...raw.thread.turns,
        {
          id: 'turn-two',
          items: [{ id: 'new', type: 'agentMessage', text: 'new message' }],
          status: 'completed',
          completedAt: 1700000001,
        },
      ],
    },
  };
  const second = historyPage(growing, first.nextCursor!, (s) => s, false);
  assert.equal(second.entries[0].text, 'message-49');
  const third = historyPage(growing, second.nextCursor!, (s) => s, false);
  assert.equal(third.entries.length, 10);
  assert.equal(third.nextCursor, null);
  const filtered = historyPage(
    {
      thread: {
        turns: [
          {
            id: 't',
            items: [
              { id: 'reason', type: 'reasoning', text: 'SECRET' },
              {
                id: 'cmd',
                type: 'commandExecution',
                command: 'echo secret',
                aggregatedOutput: 'not uploaded',
                status: 'completed',
              },
            ],
          },
        ],
      },
    },
    { turn: 0, item: 0 },
    (s) => s.replaceAll('secret', '[redacted]'),
    false,
  );
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].output, '');
  assert.ok(filtered.entries[0].truncated);
  assert.equal(filtered.entries[0].text, 'echo [redacted]');
  const info = sessionSummary(
    {
      id: randomUUID(),
      name: 'private-name',
      preview: 'private-preview',
      cwd: '/home/private-project',
      createdAt: 1700000000,
      updatedAt: 1700000001,
      source: 'cli',
      status: { type: 'notLoaded' },
    },
    false,
    'machine',
    (s) => s.replaceAll('private', 'redacted'),
  );
  assert.ok(!JSON.stringify(info).includes('private'));
  assert.ok(!('status' in info));
});
test('session folder and literal text filters apply across pages and machine/archive scopes', () => {
  const store = new Store(':memory:');
  const catalog = new SessionStore(store);
  try {
    const rows = Array.from({ length: 45 }, (_, i) => ({
      ...summary(),
      cwd: '/work/old project',
      title: `Migration ${i}`,
      preview: 'Database upgrade',
    }));
    catalog.ingest(
      'one',
      randomUUID(),
      [
        ...rows,
        { ...summary(), cwd: '/other/old project', title: '100%_done\\backup' },
        { ...summary(undefined, true), cwd: '/archive/project' },
        { ...summary(), project: 'legacy-project' },
      ],
      true,
    );
    catalog.ingest('two', randomUUID(), [{ ...summary(), cwd: '/machine-two/project' }], true);
    const first = catalog.list('  MIGRATION  ', 'one', 'no', null, '/work/old project');
    assert.equal(first.total, 45);
    assert.equal(first.sessions.length, 40);
    const second = catalog.list('migration', 'one', 'no', first.nextCursor, '/work/old project');
    assert.equal(second.sessions.length, 5);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.sessions, ...second.sessions].map((s) => s.id)).size, 45);
    assert.equal(catalog.list('/work/', '', 'all', null).total, 45);
    assert.equal(catalog.list('upgrade', '', 'all', null, '/work/old project').total, 45);
    assert.equal(catalog.list(rows[0].id, '', 'all', null).total, 1);
    assert.equal(catalog.list('%_done\\', '', 'all', null).total, 1);
    assert.equal(catalog.list('missing', '', 'all', null).total, 0);
    assert.equal(catalog.list('', '', 'all', null, 'legacy-project').total, 1);
    assert.equal(catalog.list('', '', 'all', null, '/work').total, 0);
    assert.deepEqual(
      first.folders.map((f) => f.path),
      ['/other/old project', '/work/old project', 'legacy-project'],
    );
    assert.equal(first.folders.find((f) => f.path === '/work/old project')!.count, 45);
    assert.deepEqual(catalog.list('missing', 'one', 'no', null).folders, first.folders);
    assert.equal(catalog.list('', '', 'yes', null).folders.length, 1);
  } finally {
    store.close();
  }
});
test('exec resume reuses a task, rejects active ownership, and preserves turn-versus-task status', () => {
  const spool = new Spool(':memory:'),
    store = new Store(':memory:'),
    adapter = new ExecAdapter();
  const metadata = {
    kind: 'created' as const,
    title: 'Task',
    objective: 'Goal',
    machine: 'm',
    project: 'p',
    demo: false,
  };
  const id = spool.start(metadata),
    thread = randomUUID();
  for (const raw of [
    { type: 'thread.started', thread_id: thread },
    { type: 'turn.started' },
    { type: 'turn.completed' },
  ])
    for (const data of adapter.parse(raw)) spool.enqueue(id, data);
  assert.throws(() => spool.attach(thread, metadata), /already monitored/);
  spool.enqueue(id, { kind: 'run-ended', exitCode: 0, interrupted: false });
  store.ingest('a', spool.batch());
  spool.ack(spool.batch().map((e) => e.id));
  const resumed = spool.attach(thread, metadata);
  assert.equal(resumed, id);
  for (const raw of [{ type: 'thread.started', thread_id: thread }, { type: 'turn.started' }])
    for (const data of adapter.parse(raw)) spool.enqueue(resumed, data);
  store.ingest('a', spool.batch());
  assert.equal(store.task(id)!.status, 'running');
  assert.equal(store.task(id)!.endedAt, null);
  spool.enqueue(id, { kind: 'turn-ended', failed: false });
  store.ingest('a', spool.batch());
  assert.equal(store.task(id)!.status, 'review');
  assert.equal(store.task(id)!.validation, null);
  store.close();
  spool.close();
});
test('session catalog and read-only history jobs enforce viewer/collector authentication and ownership', async () => {
  const { app, store } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: 'p'.repeat(32),
    sessionSecret: 's'.repeat(32),
    collectors: { a: 'a'.repeat(32), b: 'b'.repeat(32) },
  });
  const a = { 'x-collector-id': 'a', authorization: `Bearer ${'a'.repeat(32)}` },
    b = { 'x-collector-id': 'b', authorization: `Bearer ${'b'.repeat(32)}` };
  try {
    assert.equal((await app.inject('/api/sessions')).statusCode, 401);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/sessions/history', payload: {} })).statusCode,
      401,
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'p'.repeat(32) },
    });
    const viewer = { cookie: String(login.headers['set-cookie']).split(';')[0] };
    const metrics = {
      usage: {
        totalTokens: 1100,
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 100,
        reasoningOutputTokens: 25,
      },
      contextWindowTokens: 200000,
      fileSizeBytes: 1234,
      recordedAt: new Date().toISOString(),
    };
    const session = { ...summary(), metrics };
    const upload = { scanId: randomUUID(), sessions: [session], final: true };
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/sessions',
          headers: viewer,
          payload: upload,
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/sessions',
          headers: a,
          payload: upload,
        })
      ).statusCode,
      200,
    );
    assert.equal((await app.inject({ url: '/api/sessions', headers: a })).statusCode, 401);
    const listed = await app.inject({ url: '/api/sessions', headers: viewer });
    assert.equal(listed.json().total, 1);
    assert.deepEqual(listed.json().sessions[0].metrics, metrics);
    const requested = await app.inject({
      method: 'POST',
      url: '/api/sessions/history',
      headers: viewer,
      payload: { collectorId: 'a', sessionId: session.id },
    });
    assert.equal(requested.statusCode, 200);
    const id = requested.json().id;
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/history/poll',
          headers: b,
          payload: {},
        })
      ).json().jobs.length,
      0,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/history/poll',
          headers: a,
          payload: {},
        })
      ).json().jobs[0].id,
      id,
    );
    const payload = {
      id,
      page: { entries: [], nextCursor: null, readAt: new Date().toISOString(), metrics },
      error: null,
    };
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/ingest/history/result', headers: b, payload }))
        .statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/ingest/history/result', headers: a, payload }))
        .statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ url: `/api/sessions/history/${id}`, headers: viewer })).json().status,
      'ready',
    );
    assert.deepEqual(
      (await app.inject({ url: `/api/sessions/history/${id}`, headers: viewer })).json().page
        .metrics,
      metrics,
    );
    assert.equal(
      store.snapshot(35000).tasks.length,
      0,
      'browsing stored sessions must not create or resume a task',
    );
  } finally {
    await app.close();
  }
});

test('saved subagents hidden from the global list are paged by ancestry and searchable in Sessions', async () => {
  const parent = randomUUID(),
    child = randomUUID(),
    nested = randomUUID();
  const root = { id: parent, parentThreadId: null, name: 'Coordinator', source: 'vscode' };
  const worker = {
    id: child,
    parentThreadId: parent,
    agentNickname: 'Tesla',
    source: { subAgent: { thread_spawn: { agent_path: '/root/private-testing' } } },
  };
  const grandchild = {
    id: nested,
    name: 'Explicit name',
    source: {
      subAgent: { thread_spawn: { parent_thread_id: child, agent_nickname: 'Locke' } },
    },
  };
  const reader = new SessionCatalog('fixture', (text) => text.replaceAll('private', 'redacted'));
  const store = new Store(':memory:'),
    catalog = new SessionStore(store);
  const calls: object[] = [];
  reader.rpc.connect = async () => {};
  reader.rpc.request = async (method, params: any) => {
    if (method === 'thread/turns/list')
      return { data: [{ id: 'turn', status: 'completed', completedAt: 1750000000 }] };
    assert.equal(method, 'thread/list');
    calls.push(params);
    if (!params.ancestorThreadId) return { data: params.archived ? [root] : [], nextCursor: null };
    assert.equal(params.ancestorThreadId, parent);
    if (params.archived) return { data: [grandchild], nextCursor: null };
    return params.cursor
      ? { data: [worker], nextCursor: null }
      : { data: [worker], nextCursor: 'more' };
  };
  try {
    let imported = 0;
    for await (const batch of reader.scan()) {
      catalog.ingest('local', batch.scanId, batch.sessions, batch.final);
      imported += batch.sessions.length;
    }
    assert.equal(imported, 3);
    assert.equal(calls.length, 5);
    const search = (query: string, archived: 'all' | 'yes' | 'no' = 'all') =>
      catalog.list(query, 'local', archived, null).sessions;
    assert.equal(search('subagent').length, 2);
    assert.equal(search('/root/redacted-testing', 'no')[0]?.id, child);
    assert.equal(search('private-testing').length, 0);
    assert.equal(search('Tesla')[0]?.subagent?.parentThreadId, parent);
    assert.equal(search('Locke', 'yes')[0]?.title, 'Explicit name');
    assert.equal(search('Locke', 'yes')[0]?.subagent?.parentThreadId, child);
    assert.ok(search(parent).some((s) => s.id === child));
    assert.equal(search('Tesla')[0]?.monitoredTaskId, null);
    assert.equal(search('Tesla')[0]?.subagent?.activity?.state, 'completed');
  } finally {
    reader.close();
    store.close();
  }
});
