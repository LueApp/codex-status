import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  writeSync,
  symlinkSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { matchReviewed } from '../scripts/artifact-handoff/library.js';
import { ActiveSessionRpc, CatalogRpc } from '../src/collector/app-server.js';
import { Spool } from '../src/collector/spool.js';
import { buildApp } from '../src/server/app.js';
import { createAuth } from '../src/server/auth.js';
import { digest, privatePath, resolveTarget, type Grant } from '../src/server/dot/binding.js';
import { artifactFile, enableArtifacts } from '../src/server/dot/artifact-policy.js';
import { connectBridgeService } from '../src/server/dot/connection.js';
import { Events } from '../src/server/dot/events.js';
import { sessionList } from '../src/server/dot/permissions.js';
import { adapter } from '../src/server/dot/server.js';
import { StatusSource } from '../src/server/dot/status.js';
import { reviewTask } from '../src/server/task-review.js';
import { attachmentReceipt } from '../src/shared/artifact-handoff.js';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const key = () => randomBytes(32).toString('base64url');
const propose = 'propose_attachment_handoff',
  begin = 'begin_artifact_handoff',
  finalize = 'finalize_artifact_handoff',
  status = 'get_artifact_handoff_status';
const artifactNames = [propose, begin, finalize, status];
const listedArtifacts = ({ tools }: { tools: { name: string }[] }) =>
  tools.map(({ name }) => name).filter((name) => name.includes('handoff'));
const bytes = Buffer.from('isolated project sample\n');
const metadata = {
  artifactId: 'libfile_PilotCase',
  fileId: 'file_CaseSensitive',
  version: 0,
  name: 'sample.txt',
  size: bytes.length,
  sha256: sha256(bytes),
  sourceRevision: 'c'.repeat(40),
};

// This integration path must be explicitly requested with a clean test home.
// Persist synthetic input with the app server. Never start a model turn.
async function nativeThread(cwd: string) {
  assert.ok(process.env.CODEX_HOME?.startsWith(process.env.HOME + '/'));
  assert.ok(process.env.HOME?.startsWith(process.cwd() + '/.handoff-check.'));
  const rpc = new ActiveSessionRpc();
  try {
    await rpc.connect(undefined, cwd);
    const { thread } = await rpc.request('thread/start', {
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: false,
      persistExtendedHistory: false,
      experimentalRawEvents: false,
    });
    assert.equal(thread.cwd, cwd);
    await rpc.request('thread/inject_items', {
      threadId: thread.id,
      items: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Synthetic metadata fixture' }],
        },
      ],
    });
    await rpc.request('thread/name/set', { threadId: thread.id, name: 'Isolated artifact test' });
    const reader = new CatalogRpc();
    try {
      await reader.connect(cwd);
      const saved = await reader.request('thread/read', {
        threadId: thread.id,
        includeTurns: false,
      });
      assert.equal(saved.thread.id, thread.id);
      assert.equal(saved.thread.cwd, cwd);
    } finally {
      reader.close();
    }
    return String(thread.id);
  } finally {
    rpc.close();
  }
}

async function fixture(
  t: TestContext,
  enabled = true,
  attachmentOnly = false,
  options: {
    connection?: 'direct' | 'read-only';
    runtimeDisabled?: boolean;
    native?: boolean;
    adjacent?: boolean;
    runOnly?: boolean;
    library?: { root: string; receipt: typeof metadata };
  } = {},
) {
  const reviewed = options.library?.receipt ?? metadata;
  const root = mkdtempSync(join(options.library?.root ?? tmpdir(), 'project-handoff-'));
  const runtime = join(root, 'runtime'),
    workspace = join(root, 'recipient'),
    lead = join(root, 'producer');
  const project = 'transfer-fixture';
  const machine = 'sample',
    collectorId = 'sample',
    token = key(),
    serviceKey = key();
  const spoolPath = join(runtime, 'spool.sqlite');
  const config = {
    mode: 'local' as const,
    viewerPassword: key(),
    sessionSecret: key(),
    collectors: { sample: key() },
    dbPath: join(runtime, 'dashboard.sqlite'),
    execution: {
      enabled: true,
      machine,
      collectorId,
      collectorToken: key(),
      spoolPath,
      backendUrl: 'http://127.0.0.1:1',
    },
    artifactHandoff: options.runtimeDisabled ? undefined : ('owner' as const),
  };
  // Separate empty synthetic roots for the production Git writer guard.
  for (const cwd of [lead, workspace])
    execFileSync('git', ['init', '-q', '--template=', cwd], { stdio: 'ignore' });
  let { app, store } = await buildApp(config);
  const { db } = store;
  const spool = new Spool(spoolPath);
  const close: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const fn of close.reverse()) await fn();
    spool.close();
    await app.close();
    if (!options.library) rmSync(root, { recursive: true, force: true });
  });
  const coordinator = options.native ? await nativeThread(lead) : randomUUID();
  const worker = options.native ? await nativeThread(workspace) : randomUUID();
  if (!options.native) {
    // Only native thread discovery is stubbed. Exercise real enrollment and provisioning.
    t.mock.method(CatalogRpc.prototype, 'connect', async () => {});
    t.mock.method(
      CatalogRpc.prototype,
      'request',
      async (method: string, params: { threadId: string }) => {
        assert.equal(method, 'thread/read');
        return {
          thread: { id: params.threadId, cwd: params.threadId === worker ? workspace : lead },
        };
      },
    );
  }
  function run(thread: string, cwd: string, group?: string) {
    const taskId = spool.start({
      kind: 'created',
      title: 'Sample',
      objective: 'Sample',
      project,
      machine,
      demo: false,
    });
    spool.enqueue(taskId, { kind: 'thread', threadId: thread });
    spool.enqueue(taskId, { kind: 'started' });
    if (!group || options.adjacent || attachmentOnly || options.runOnly)
      spool.enqueue(taskId, { kind: 'turn-ended', failed: false });
    if (!group || options.adjacent || attachmentOnly) {
      spool.enqueue(taskId, { kind: 'run-ended', exitCode: 0, interrupted: false });
    }
    const events = spool.batch();
    store.ingest(collectorId, events);
    spool.ack(events.map((e) => e.id));
    const id = randomUUID();
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
      id,
      digest(id),
      JSON.stringify({
        id,
        taskId,
        sessionId: thread,
        status: 'ended',
        exitCode: 0,
        cwd,
        model: 'fixture',
        mode: 'resume',
        createdAt: new Date().toISOString(),
        runSettings: { bypass: false, skipGitRepoCheck: true, sandbox: 'workspace-write' },
        ...(group && { coordination: { group, role: 'coordinator', sequences: [] } }),
      }),
    );
    return { taskId, id };
  }
  run(coordinator, lead);
  run(worker, workspace);
  const local = async (url: string, payload: object, bearer: string, forwarded = false) =>
    app.inject({
      method: 'POST',
      url: '/api/coordination/' + url,
      headers: {
        authorization: 'Bearer ' + bearer,
        ...(forwarded && { 'x-forwarded-for': '127.0.0.1' }),
      },
      payload,
    });
  // Fixture-only setup. The MCP bridge has only the scoped Dot credential.
  const owner = await createAuth(config).issue();
  const enrolled = await local(
    'enroll',
    {
      exclusive: true,
      participants: [
        { thread: coordinator, role: 'coordinator' },
        { thread: worker, role: 'worker' },
      ],
    },
    owner,
  );
  assert.equal(enrolled.statusCode, 200);
  const group = enrolled.json().group;
  const { taskId, id } = run(coordinator, lead, group);
  function reportSource() {
    const report = spool.enqueue(taskId, {
      kind: 'report',
      stage: 'Artifact handoff v1',
      text: JSON.stringify({ ...reviewed, transferId: randomUUID() }),
    });
    const terminal = options.adjacent
      ? []
      : [
          ...(options.runOnly
            ? []
            : [spool.enqueue(taskId, { kind: 'turn-ended', failed: false })]),
          spool.enqueue(taskId, {
            kind: 'run-ended',
            exitCode: 0,
            interrupted: false,
            stopped: false,
          }),
        ];
    const batch = [report, ...terminal];
    store.ingest(collectorId, batch);
    spool.ack(batch.map((e) => e.id));
    const review = (action: 'done' | 'reopen', expectedSeq: number) =>
      reviewTask(store, config.execution, taskId, { action, id: randomUUID(), expectedSeq });
    const last = batch.at(-1)!.seq;
    review('done', last);
    const [done] = store.timeline(taskId, last + 2, 1).events;
    return {
      kind: 'reviewed-report' as const,
      taskId,
      reportId: report.id,
      reportSeq: report.seq,
      reviewId: done.id,
      reviewSeq: done.seq,
      sourceRevision: reviewed.sourceRevision,
    };
  }
  const source = attachmentOnly ? undefined : reportSource();
  const base: Grant = {
    ...resolveTarget(db, project, lead).binding,
    id: randomUUID(),
    mode: options.connection === 'direct' ? 'direct' : 'review',
    tokenHash: digest(serviceKey),
  };
  const grantFile = join(spoolPath + '.dot', 'grant.json');
  mkdirSync(dirname(grantFile), { mode: 0o700 });
  const install = (b: Grant) => writeFileSync(grantFile, JSON.stringify(b), { mode: 0o600 });
  install(base);
  const file = artifactFile(spoolPath);
  if (enabled)
    writeFileSync(file, enableArtifacts(db, spoolPath, base), { mode: 0o600, flag: 'wx' });
  const cliDir = join(root, '.config', 'codex-status', 'dot');
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  const { id: _, mode: __, tokenHash: ___, ...target } = base;
  writeFileSync(
    join(cliDir, 'project.json'),
    JSON.stringify({
      target,
      spool: spoolPath,
      dashboard: config.dbPath,
      port: 1,
      client: process.execPath,
    }),
    { mode: 0o600 },
  );
  const cli = (policy: string, name = project) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/server/dot/cli.ts',
        'artifacts',
        '--project',
        name,
        '--policy',
        policy,
      ],
      { env: { ...process.env, HOME: root }, stdio: 'ignore' },
    );
  const readOnly = options.connection === 'read-only';
  const connection = readOnly
    ? new StatusSource(config.dbPath, group, project)
    : new StatusSource(config.dbPath, group, project, base, spoolPath);
  const events = new Events(connection, ':memory:', 'test');
  const dot = (data: object) => local('dot', data, serviceKey);
  // Exercise bridge startup, localCall and both HTTP boundaries in memory. No network or provider.
  let loseNext = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:1/api/coordination/dot');
    const response = await app.inject({
      method: 'POST',
      url: '/api/coordination/dot',
      headers: init.headers as Record<string, string>,
      payload: String(init.body),
    });
    if (loseNext && response.statusCode === 200) {
      loseNext = false;
      return new Response('{}');
    }
    return new Response(response.body, { status: response.statusCode });
  });
  const mcp = readOnly
    ? adapter(connection, token, events)
    : adapter(connection, token, undefined, {
        updates: events,
        ...(await connectBridgeService({ spool: spoolPath, port: 1 }, base, serviceKey)),
      });
  close.push(
    () => connection.close(),
    () => events.close(),
    async () => {
      await mcp.close();
    },
  );
  const rpc = async (method: string, params: object = {}, auth = token) => {
    const res = await mcp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host: '127.0.0.1:undefined', 'x-internal-auth': auth },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    if (res.statusCode !== 200) return { error: res.statusCode };
    const data = res.json();
    if (data.error) return { error: data.error };
    return data.result.content ? JSON.parse(data.result.content[0].text) : data.result;
  };
  const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
  const list = async () =>
    (await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name);
  const { session, version } = sessionList(db, base).find((m) => m.role === 'worker')!;
  const reviewAttachment = async (
    payload: object,
    actor: 'owner' | 'viewer' | 'dot' | 'forwarded' = 'owner',
  ) =>
    local(
      'dot-attachment-review',
      payload,
      actor === 'dot'
        ? serviceKey
        : actor === 'viewer'
          ? await createAuth(config).issue(undefined, 'viewer')
          : owner,
      actor === 'forwarded',
    );
  const dashboard = async () =>
    (
      await app.inject({
        method: 'GET',
        url: '/api/coordination?group=' + group,
        headers: { authorization: 'Bearer ' + owner },
      })
    ).json();
  const restart = async () => {
    await app.close();
    ({ app, store } = await buildApp(config));
    return store.db;
  };
  const retry = { project, retryId: randomUUID() };
  const body = { ...retry, session, version, source };
  const setPermission = async (permission: string, version: number, proposal?: number) => {
    const res = await local(
      'dot-permission',
      { group, session, version, permission, proposal, action: proposal ? 'approve' : 'set' },
      owner,
    );
    assert.equal(res.statusCode, 200);
  };
  const approve = async (request: typeof body) => {
    assert.equal((await call(propose, request)).state, 'pending');
    const ref = { group, project, retryId: request.retryId };
    const inspected = (await reviewAttachment({ ...ref, action: 'inspect' })).json();
    assert.deepEqual(inspected.receipt, reviewed);
    assert.deepEqual(inspected.source, request.source);
    assert.equal(inspected.session, request.session);
    assert.equal(inspected.version, request.version);
    assert.equal(inspected.workspace, workspace);
    assert.equal(
      (
        await reviewAttachment({ ...ref, action: 'approve', fingerprint: inspected.fingerprint })
      ).json().state,
      'approved',
    );
    return inspected;
  };
  return {
    db,
    id,
    project,
    body,
    retry,
    workspace,
    list,
    call,
    dot,
    base,
    approve,
    install,
    grantFile,
    setPermission,
    restart,
    reviewAttachment,
    dashboard,
    rpc,
    loseResult: () => {
      loseNext = true;
    },
    file,
    cli,
    app,
    owner,
    unauthorized: () => local('dot', { ...body, op: begin }, owner),
    reopen: () =>
      reviewTask(store, config.execution, taskId, {
        action: 'reopen',
        id: randomUUID(),
        expectedSeq: source!.reviewSeq,
      }),
  };
}

async function deniedByService(f: Awaited<ReturnType<typeof fixture>>, request: object) {
  for (const name of artifactNames) {
    const result = await f.call(name, name === propose || name === begin ? request : f.retry);
    assert.deepEqual(result, { error: { code: -32000, message: 'Artifact handoff unavailable.' } });
  }
}

test('reviewed MCP lists the same schemas before and after first opt-in without a restart', async (t) => {
  const f = await fixture(t, false);
  const catalog = await f.rpc('tools/list');
  assert.deepEqual(listedArtifacts(catalog), artifactNames);
  await deniedByService(f, f.body);
  assert.equal((await f.dot({ ...f.body, op: begin })).statusCode, 403);
  assert.equal((await f.reviewAttachment({})).statusCode, 404);
  assert.equal((await f.dashboard()).artifacts, undefined);
  assert.equal(
    f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coord_dot_artifacts'").get(),
    undefined,
  );
  assert.deepEqual(readdirSync(f.workspace), ['.git']);
  f.cli('enable');
  assert.deepEqual(await f.rpc('tools/list'), catalog);
  await f.approve(f.body);
  assert.equal((await f.call(begin, f.body)).state, 'awaiting');
});

test('service runtime gate refuses all four MCP tools even with an owner policy', async (t) => {
  const f = await fixture(t, true, false, { runtimeDisabled: true });
  assert.ok(existsSync(f.file));
  assert.deepEqual(listedArtifacts(await f.rpc('tools/list')), artifactNames);
  await deniedByService(f, f.body);
  assert.equal(
    f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coord_dot_artifacts'").get(),
    undefined,
  );
});

for (const connection of ['direct', 'read-only'] as const) {
  test(`${connection} MCP connections cannot discover or call artifact tools`, async (t) => {
    const f = await fixture(t, connection === 'read-only', false, { connection });
    const names = await f.list();
    if (connection === 'read-only') assert.deepEqual(names, ['get_project_status']);
    else assert.ok(names.includes('get_project_request'));
    for (const name of artifactNames) {
      assert.ok(!names.includes(name));
      const args = name === propose || name === begin ? f.body : f.retry;
      assert.equal((await f.call(name, args)).error.code, -32602);
    }
  });
}

test('MCP excludes stale enrollment and rejects changed or withdrawn grants on list and call', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.rpc('tools/list', {}, key())).error, 401);
  await f.approve(f.body);
  const begun = await f.call(begin, f.body);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  f.db.exec('UPDATE coord_groups SET active=0');
  assert.deepEqual(listedArtifacts(await f.rpc('tools/list')), []);
  assert.equal((await f.call(status, f.retry)).error.code, -32602);
  f.db.exec('UPDATE coord_groups SET active=1');
  assert.equal((await f.call(status, f.retry)).state, 'staged');
  const revoked = async () => {
    assert.equal((await f.rpc('tools/list')).error, 403);
    for (const name of artifactNames) {
      const args = name === propose || name === begin ? f.body : f.retry;
      assert.equal((await f.call(name, args)).error, 403);
    }
  };
  for (const change of [
    { mode: 'direct' as const },
    { id: randomUUID() },
    { tokenHash: digest(key()) },
    { project: 'other' },
    { group: randomUUID() },
    { coordinator: randomUUID() },
    { profileHash: digest('changed') },
    { cwd: f.workspace },
    { stdio: true },
  ]) {
    f.install({ ...f.base, ...change });
    await revoked();
  }
  f.install(f.base);
  chmodSync(f.grantFile, 0o644);
  await revoked();
  unlinkSync(f.grantFile);
  await revoked();
  assert.deepEqual(readdirSync(f.workspace), ['.git']);
});

test('MCP resolves an exact general receipt through enrollment, stage, status and retry', async (t) => {
  const { list, call, body, retry, workspace, project, db, approve, unauthorized, rpc } =
    await fixture(t);
  assert.equal((await rpc('tools/call', { name: propose, arguments: body }, key())).error, 401);
  const tools = (await rpc('tools/list')).tools;
  for (const name of artifactNames) {
    const info = tools.find((tool: { name: string }) => tool.name === name);
    assert.equal(info.inputSchema.additionalProperties, false);
    assert.equal(info.inputSchema.properties.project.const, project);
    assert.equal(info.annotations.readOnlyHint, name === status);
  }
  assert.equal((await unauthorized()).statusCode, 403);
  assert.ok((await call(begin, body)).error);
  await approve(body);
  const names = await list();
  for (const name of artifactNames) assert.ok(names.includes(name));
  const { sessions } = await call('get_project_status', { project, includeSessions: true });
  assert.equal(sessions.find((s: { role: string }) => s.role === 'worker').session, body.session);
  assert.ok((await call(status, retry)).error);
  assert.equal(db.prepare('SELECT stage FROM coord_dot_artifacts').get()!.stage, null);
  const started = await call(begin, body);
  assert.deepEqual(started.receipt, metadata);
  assert.equal(started.state, 'awaiting');
  assert.deepEqual(await call(begin, body), started);
  const pending = await call(status, retry);
  assert.equal(pending.state, 'awaiting');
  assert.equal(pending.stagePath, undefined);
  assert.equal(statSync(dirname(started.stagePath)).mode & 0o777, 0o700);
  assert.ok((await call(finalize, retry)).error);
  writeFileSync(started.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  assert.equal((await call(status, retry)).state, 'staged');
  const saved = await call(finalize, retry);
  assert.equal(saved.reconciled, false);
  const destination = join(workspace, saved.destination);
  assert.deepEqual(readFileSync(destination), bytes);
  const inode = statSync(destination).ino;
  assert.equal((await call(finalize, retry)).reconciled, true);
  assert.equal(statSync(destination).ino, inode);
  assert.equal((await call(status, retry)).state, 'published');
});

test('wrong project, attachment, worker, group, source and workspace claims fail closed', async (t) => {
  const { db, id, call, body, retry, workspace, approve, install, base } = await fixture(t);
  await approve(body);
  const { source } = body;
  const event = db.prepare('SELECT json FROM events WHERE id=?').get(source!.reportId)!;
  db.prepare("UPDATE events SET json='{}' WHERE id=?").run(source!.reportId);
  assert.ok((await call(begin, body)).error);
  db.prepare('UPDATE events SET json=? WHERE id=?').run(event.json, source!.reportId);
  for (const change of [
    { project: 'elsewhere' },
    { session: 's-' + 'f'.repeat(24) },
    { version: 1 },
    { path: 'manual' },
    { source: { kind: 'attachment' } },
    { source: { ...source, reportId: randomUUID() } },
    { source: { ...source, sourceRevision: 'd'.repeat(40) } },
  ])
    assert.ok((await call(begin, { ...body, ...change })).error);
  install({ ...base, mode: 'direct' });
  assert.ok((await call(begin, body)).error);
  install(base);
  const saved = await call(begin, body);
  assert.ok((await call(status, { ...retry, path: 'manual' })).error);
  assert.ok((await call(finalize, { ...retry, session: body.session })).error);
  writeFileSync(saved.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  const check = async () => {
    for (const name of [status, finalize]) assert.ok((await call(name, retry)).error);
  };
  for (const field of ['machine', 'collector', 'service']) {
    const value = db.prepare('SELECT ' + field + ' AS value FROM coord_groups').get()!.value;
    db.exec('UPDATE coord_groups SET ' + field + "='other'");
    await check();
    db.prepare('UPDATE coord_groups SET ' + field + '=?').run(value);
  }
  db.exec("UPDATE coord_members SET role='integration' WHERE role='worker'");
  await check();
  db.exec("UPDATE coord_members SET role='worker' WHERE role='integration'");
  db.prepare("UPDATE executions SET json=json_set(json,'$.coordination.group',?) WHERE id=?").run(
    randomUUID(),
    id,
  );
  await check();
  db.prepare("UPDATE executions SET json=json_set(json,'$.coordination.group',?) WHERE id=?").run(
    base.group,
    id,
  );
  db.prepare('INSERT INTO coord_workspace_owners VALUES (?,?,?,?)').run(
    base.group,
    base.coordinator,
    workspace,
    workspace,
  );
  await check();
  db.exec('DELETE FROM coord_workspace_owners');
  const moved = workspace + '-moved';
  renameSync(workspace, moved);
  mkdirSync(workspace);
  await check();
  assert.deepEqual(readdirSync(workspace), []);
});

test('current grant, expiration, permission version and review are required even for status', async (t) => {
  const {
    call,
    body,
    retry,
    workspace,
    base,
    approve,
    grantFile,
    install,
    setPermission,
    reopen,
    db,
  } = await fixture(t);
  const approval = await approve(body);
  const first = await call(begin, body);
  writeFileSync(first.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  const denied = async () => {
    for (const name of [status, finalize]) assert.ok((await call(name, retry)).error);
  };
  unlinkSync(grantFile);
  await denied();
  install(base);
  const clock = t.mock.method(Date, 'now', () => Date.parse(approval.expiresAt));
  await denied();
  clock.mock.restore();
  install({ ...base, id: randomUUID() });
  await denied();
  install(base);
  const proposal = await call('request_session_permission', {
    project: body.project,
    key: 'reduce',
    session: body.session,
    version: body.version,
    permission: 'read-only',
  });
  assert.equal(proposal.state, 'pending');
  await denied();
  await setPermission('read-only', body.version, proposal.seq);
  await denied();
  await setPermission('workspace-write', proposal.seq);
  await denied();
  const next = {
    ...body,
    version: sessionList(db, base).find((m) => m.role === 'worker')!.version,
    retryId: randomUUID(),
  };
  await approve(next);
  const ready = await call(begin, next);
  writeFileSync(ready.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  reopen();
  for (const name of [status, finalize])
    assert.ok((await call(name, { ...retry, retryId: next.retryId })).error);
  assert.deepEqual(readdirSync(workspace), ['.git']);
});

const { sourceRevision: _, ...receipt } = { ...metadata, version: 0 };
const selected = {
  kind: 'selected-attachment',
  messageId: 'Msg_x7',
  attachmentId: 'Attachment_A',
  receipt,
};

async function inbound(t: TestContext) {
  const f = await fixture(t, true, true);
  const request = { ...f.body, source: selected };
  const ref = { ...f.retry, group: f.base.group };
  const review = async (action: string, fingerprint?: string) => {
    const response = await f.reviewAttachment({ ...ref, action, fingerprint });
    assert.equal(response.statusCode, 200);
    return response.json();
  };
  const denied = async () => {
    assert.ok((await f.call(begin, request)).error);
    for (const op of [status, finalize]) assert.ok((await f.call(op, f.retry)).error);
  };
  const pending = await f.call(propose, request);
  assert.equal(pending.state, 'pending');
  assert.deepEqual(await f.call(propose, request), pending);
  const inspected = await review('inspect');
  assert.deepEqual((await f.dashboard()).artifacts, [
    { session: request.session, retryId: request.retryId },
  ]);
  assert.deepEqual(inspected.source, selected);
  assert.equal(inspected.grantId, f.base.id);
  assert.equal(inspected.session, request.session);
  assert.equal(inspected.version, request.version);
  assert.ok(inspected.workspaceId);
  assert.equal(inspected.expiresAt, pending.expiresAt);
  const { fingerprint } = inspected;
  const approveSelected = () => review('approve', fingerprint);
  return { ...f, request, ref, review, fingerprint, approveSelected, denied };
}

test('inbound requires an exact direct-local owner decision and rejection is terminal', async (t) => {
  const f = await inbound(t);
  await f.denied();
  const decision = { ...f.ref, action: 'approve', fingerprint: f.fingerprint };
  assert.ok((await f.list()).includes(propose));
  assert.ok((await f.call('review-attachment', decision)).error);
  assert.equal((await f.dot({ ...decision, op: 'review-attachment' })).statusCode, 400);
  for (const actor of ['dot', 'viewer', 'forwarded'] as const)
    assert.ok([401, 403].includes((await f.reviewAttachment(decision, actor)).statusCode));
  for (const change of [
    { group: randomUUID() },
    { project: 'other' },
    { fingerprint: '0'.repeat(64) },
    { retryId: randomUUID() },
    { path: '/manual' },
  ])
    assert.ok((await f.reviewAttachment({ ...decision, ...change })).statusCode >= 400);
  assert.equal((await f.review('reject', f.fingerprint)).state, 'rejected');
  assert.equal((await f.reviewAttachment(decision)).statusCode, 409);
  assert.equal((await f.call(propose, f.request)).state, 'rejected');
  await f.denied();
  assert.equal(f.db.prepare('SELECT stage FROM coord_dot_artifacts').get()!.stage, null);
});

test('inbound authority pins every source and recipient field, refuses aliases and revokes before commit', async (t) => {
  const f = await inbound(t);
  const authorized = await f.approveSelected();
  assert.equal(authorized.state, 'approved');
  assert.deepEqual(await f.approveSelected(), authorized);
  const withReceipt = (patch: object) => ({
    source: { ...selected, receipt: { ...receipt, ...patch } },
  });
  for (const change of [
    { project: 'wrong' },
    { version: 1 },
    { session: 's-' + '0'.repeat(24) },
    { path: 'other' },
    { source: { ...selected, messageId: 'Msg_x8' } },
    { source: { ...selected, attachmentId: 'Attachment_B' } },
    ...[
      { artifactId: receipt.artifactId.toUpperCase() },
      { fileId: 'file_Other' },
      { version: 1 },
      { size: 12 },
      { sha256: 'b'.repeat(64) },
      { name: 'other.txt' },
    ].map(withReceipt),
  ]) {
    for (const op of [propose, begin])
      assert.ok((await f.call(op, { ...f.request, ...change })).error);
  }
  for (const invalid of [
    { version: 'latest' },
    { version: undefined },
    { version: -1 },
    { fileId: 'latest' },
    { artifactId: 'current' },
    { artifactId: 'mutable' },
    { mutable: true },
    { name: '../file' },
    { name: 'dir/file' },
    { url: 'ignored' },
  ])
    assert.ok(
      (await f.call(propose, { ...f.request, retryId: randomUUID(), ...withReceipt(invalid) }))
        .error,
    );
  assert.ok((await f.call(begin, { ...f.request, retryId: randomUUID() })).error);
  const begun = await f.call(begin, f.request);
  assert.deepEqual(begun.receipt, receipt);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  assert.equal((await f.review('revoke', f.fingerprint)).state, 'revoked');
  await f.denied();
  assert.deepEqual(readdirSync(f.workspace), ['.git']);
});

test('inbound rechecks expiry, grant, enrollment, workspace and effective permission on every retry', async (t) => {
  const f = await inbound(t);
  const approval = await f.approveSelected();
  const begun = await f.call(begin, f.request);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  const snapshot = f.db.prepare('SELECT request FROM coord_dot_artifacts').get()!.request;
  f.db.exec(
    "UPDATE coord_dot_artifacts SET request=json_set(request,'$.source.receipt.fileId','file_Replaced')",
  );
  await f.denied();
  f.db.prepare('UPDATE coord_dot_artifacts SET request=?').run(snapshot);
  const clock = t.mock.method(Date, 'now', () => Date.parse(approval.expiresAt));
  await f.denied();
  clock.mock.restore();
  unlinkSync(f.grantFile);
  await f.denied();
  f.install({ ...f.base, mode: 'direct' });
  await f.denied();
  f.install({ ...f.base, id: randomUUID() });
  await f.denied();
  f.install(f.base);
  const old = f.db.prepare("SELECT hash FROM coord_members WHERE role='worker'").get()!;
  f.db.prepare("UPDATE coord_members SET hash=? WHERE role='worker'").run('rotated');
  await f.denied();
  f.db.prepare("UPDATE coord_members SET hash=? WHERE role='worker'").run(old.hash);
  const moved = f.workspace + '-old';
  renameSync(f.workspace, moved);
  mkdirSync(f.workspace);
  await f.denied();
  rmSync(f.workspace, { recursive: true });
  renameSync(moved, f.workspace);
  assert.equal((await f.call(status, f.retry)).state, 'staged');
  const pending = await f.call('request_session_permission', {
    project: f.project,
    key: 'reduce',
    session: f.request.session,
    version: f.request.version,
    permission: 'read-only',
  });
  assert.equal(pending.state, 'pending');
  await f.denied();
  await f.setPermission('read-only', f.request.version, pending.seq);
  await f.setPermission('workspace-write', pending.seq);
  await f.denied();
});

test('inbound approval survives reopen and publishes exactly once without a task report or review', async (t) => {
  const { restart, call, retry, workspace, request, approveSelected } = await inbound(t);
  await approveSelected();
  const db = await restart();
  const started = await call(begin, request);
  assert.deepEqual(started.receipt, receipt);
  assert.deepEqual(await call(begin, request), started);
  writeFileSync(started.stagePath, Buffer.alloc(bytes.length), { flag: 'wx', mode: 0o600 });
  assert.ok((await call(finalize, retry)).error);
  unlinkSync(started.stagePath);
  writeFileSync(started.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  assert.equal((await call(status, retry)).state, 'staged');
  const saved = await call(finalize, retry);
  assert.equal(saved.reconciled, false);
  assert.deepEqual(await call(finalize, retry), { ...saved, reconciled: true });
  assert.equal((await call(status, retry)).state, 'published');
  assert.deepEqual(readFileSync(join(workspace, saved.destination)), bytes);
  assert.equal(
    db
      .prepare("SELECT 1 FROM events WHERE json_extract(json,'$.data.kind') IN ('review','report')")
      .get(),
    undefined,
  );
});

test('same-name draft B2 cannot replace reviewed B1 or change a retry to a chat source', async (t) => {
  const f = await fixture(t);
  await f.approve(f.body);
  const first = await f.call(begin, f.body);
  const draftBytes = Buffer.alloc(bytes.length, 66);
  const draft = { ...metadata, fileId: 'file_Draft', version: 1, sha256: sha256(draftBytes) };
  const b1 = { ...metadata, reviewState: 'reviewed' };
  const b2 = { ...draft, reviewState: 'draft' };
  assert.deepEqual(matchReviewed(first.receipt, [b2, b1]), b1);
  assert.throws(() => matchReviewed(first.receipt, [b2]), /Missing/);
  assert.throws(() => matchReviewed(first.receipt, [b1, b1]), /Ambiguous/);
  assert.throws(
    () => matchReviewed(first.receipt, [{ ...b1, reviewState: 'draft' }]),
    /not reviewed/,
  );
  assert.throws(
    () => matchReviewed(first.receipt, [{ ...b1, fileId: draft.fileId }]),
    /Inconsistent/,
  );
  assert.equal(first.receipt.name, draft.name);
  assert.deepEqual(first.receipt, metadata);
  assert.equal(first.receipt.version, 0);
  assert.ok((await f.call(propose, { ...f.body, source: selected })).error);
  assert.ok((await f.call(begin, { ...f.body, source: selected })).error);
  writeFileSync(first.stagePath, draftBytes, { flag: 'wx', mode: 0o600 });
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(existsSync(join(f.workspace, first.destination)), false);
  unlinkSync(first.stagePath);
  // Publish only the pinned B1. A helper keeping its fd open cannot modify it.
  const fd = openSync(first.stagePath, 'wx', 0o600);
  try {
    writeSync(fd, bytes);
    const incoming = statSync(first.stagePath).ino;
    f.loseResult();
    assert.match((await f.call(finalize, f.retry)).error.message, /unconfirmed/);
    assert.equal(existsSync(dirname(first.stagePath)), false);
    const final = join(f.workspace, first.destination);
    const original = statSync(final);
    assert.notEqual(original.ino, incoming);
    assert.equal(original.nlink, 1);
    assert.equal(original.mode & 0o777, 0o400);
    writeSync(fd, draftBytes, 0, draftBytes.length, 0);
    assert.deepEqual(readFileSync(final), bytes);
    assert.equal((await f.call(status, f.retry)).state, 'published');
    await f.restart();
    assert.equal((await f.call(finalize, f.retry)).reconciled, true);
    assert.equal(statSync(final).ino, original.ino);
    unlinkSync(final);
    writeFileSync(final, bytes, { flag: 'wx', mode: 0o400 });
    for (const op of [status, finalize]) assert.ok((await f.call(op, f.retry)).error);
  } finally {
    closeSync(fd);
  }
});

test('no overwrite, caller paths, public stage, symlink or extra hard link', async (t) => {
  const f = await inbound(t);
  await f.approveSelected();
  const begun = await f.call(begin, f.request);
  const final = join(f.workspace, begun.destination);
  const stage = begun.stagePath;
  writeFileSync(final, bytes, { flag: 'wx', mode: 0o600 });
  const inode = statSync(final).ino;
  writeFileSync(stage, bytes, { flag: 'wx', mode: 0o600 });
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(statSync(final).ino, inode);
  assert.deepEqual(readFileSync(final), bytes);
  unlinkSync(stage);
  symlinkSync(final, stage);
  unlinkSync(final);
  assert.ok((await f.call(finalize, f.retry)).error);
  unlinkSync(stage);
  const other = join(f.workspace, 'decoy');
  writeFileSync(other, bytes, { flag: 'wx', mode: 0o600 });
  symlinkSync(other, stage);
  assert.ok((await f.call(finalize, f.retry)).error);
  unlinkSync(stage);
  linkSync(other, stage);
  assert.ok((await f.call(finalize, f.retry)).error);
  unlinkSync(stage);
  writeFileSync(stage, bytes, { flag: 'wx', mode: 0o644 });
  chmodSync(stage, 0o644);
  assert.ok((await f.call(finalize, f.retry)).error);
  unlinkSync(stage);
  writeFileSync(stage, Buffer.alloc(bytes.length + 1), { flag: 'wx', mode: 0o600 });
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(existsSync(final), false);
  assert.deepEqual(readFileSync(other), bytes);
});

test('restart recovers only the journaled inode after a crash between link and receipt', async (t) => {
  const f = await inbound(t);
  await f.approveSelected();
  const begun = await f.call(begin, f.request);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  // Simulate failure of the FULL-synchronous commit after durable publication.
  f.db.exec(`CREATE TEMP TRIGGER fail_done BEFORE UPDATE OF done ON coord_dot_artifacts
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  assert.ok((await f.call(finalize, f.retry)).error);
  const final = join(f.workspace, begun.destination);
  const original = statSync(final);
  assert.equal(original.nlink, 1);
  assert.equal((await f.call(status, f.retry)).state, 'recovering');
  assert.equal(f.db.prepare('SELECT done FROM coord_dot_artifacts').get()!.done, 0);
  await f.restart();
  // A different inode is never proof of publication, even with identical bytes.
  renameSync(final, final + '.saved');
  writeFileSync(final, bytes, { flag: 'wx', mode: 0o400 });
  const replacement = statSync(final).ino;
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(statSync(final).ino, replacement);
  unlinkSync(final);
  renameSync(final + '.saved', final);
  assert.equal((await f.call(finalize, f.retry)).reconciled, true);
  assert.equal(statSync(final).ino, original.ino);
  assert.deepEqual(readFileSync(final), bytes);
  assert.equal(existsSync(dirname(begun.stagePath)), false);
});

test('prepared restart revalidates before linking and removes a crash-window alias', async (t) => {
  const f = await fixture(t);
  await f.approve(f.body);
  const begun = await f.call(begin, f.body);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  f.db.exec(`CREATE TEMP TRIGGER pause_before_link AFTER UPDATE OF prepared ON coord_dot_artifacts
      BEGIN UPDATE coord_groups SET paused=1; END`);
  assert.ok((await f.call(finalize, f.retry)).error);
  const final = join(f.workspace, begun.destination);
  const sealed = join(dirname(begun.stagePath), 'sealed');
  assert.equal(existsSync(final), false);
  assert.equal(f.db.prepare('SELECT prepared FROM coord_dot_artifacts').get()!.prepared, 1);
  const db = await f.restart();
  assert.ok((await f.call(finalize, f.retry)).error);
  db.exec('UPDATE coord_groups SET paused=0');
  // Model a kill immediately after link(2). Status must not mutate either name.
  linkSync(sealed, final);
  assert.equal((await f.call(status, f.retry)).state, 'recovering');
  assert.equal(statSync(final).nlink, 2);
  assert.equal((await f.call(finalize, f.retry)).reconciled, true);
  assert.equal(statSync(final).nlink, 1);
  assert.equal(existsSync(dirname(sealed)), false);
});

test('multi-chunk copy permits concurrent operator revoke outside a write transaction', async (t) => {
  const f = await fixture(t, true, true);
  const payload = Buffer.alloc(4 * 1024 * 1024, 0x53);
  const request = {
    ...f.body,
    source: { ...selected, receipt: { ...receipt, size: payload.length, sha256: sha256(payload) } },
  };
  const ref = { ...f.retry, group: f.base.group };
  assert.equal((await f.call(propose, request)).state, 'pending');
  const { fingerprint } = (await f.reviewAttachment({ ...ref, action: 'inspect' })).json();
  assert.equal(
    (await f.reviewAttachment({ ...ref, action: 'approve', fingerprint })).statusCode,
    200,
  );
  const begun = await f.call(begin, request);
  writeFileSync(begun.stagePath, payload, { flag: 'wx', mode: 0o600 });
  const pending = f.call(finalize, f.retry);
  const sealed = join(dirname(begun.stagePath), 'sealed');
  for (let i = 0; i < 1000 && !existsSync(sealed); i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(existsSync(sealed));
  assert.equal(f.db.isTransaction, false);
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(
    (await f.reviewAttachment({ ...ref, action: 'revoke', fingerprint })).json().state,
    'revoked',
  );
  assert.ok((await pending).error);
  assert.equal(existsSync(join(f.workspace, begun.destination)), false);
});

test('expired stages are pruned on reopen without following links or deleting unknown files', async (t) => {
  const f = await inbound(t);
  const approval = await f.approveSelected();
  const begun = await f.call(begin, f.request);
  const other = join(dirname(begun.stagePath), 'unknown');
  writeFileSync(other, bytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  t.mock.method(Date, 'now', () => Date.parse(approval.expiresAt));
  await f.restart();
  assert.equal(existsSync(begun.stagePath), false);
  assert.deepEqual(readFileSync(other), bytes);
  await f.denied();
});

// One fresh native home per reviewed B1. Dot supplies the test checksum
// independently and materializes incoming. No attachment selector or input path.
if (process.env.CODEX_STATUS_LIBRARY_B1 === '1') {
  test('official Library B1', { timeout: 230_000 }, async (t) => {
    const root = process.env.CODEX_STATUS_LIBRARY_ROOT;
    assert.ok(
      root &&
        dirname(root) === process.cwd() &&
        root.startsWith(process.cwd() + '/.handoff-check.'),
    );
    assert.ok(realpathSync(root) === root && process.env.HOME === root && tmpdir() === root);
    assert.ok(process.env.CODEX_HOME === join(root, 'codex') && process.umask() === 0o077);
    privatePath(root, true);
    const path = join(root, 'b1.json');
    privatePath(path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let receipt: typeof metadata;
    try {
      const stat = fstatSync(fd);
      assert.ok(stat.isFile() && stat.size <= 4096);
      const item = attachmentReceipt.parse(JSON.parse(readFileSync(fd, 'utf8')));
      assert.ok(item.version === 0 && item.artifactId !== item.fileId);
      assert.ok(item.sha256 === process.env.CODEX_STATUS_LIBRARY_B1_SHA256);
      receipt = { ...item, sourceRevision: metadata.sourceRevision };
    } catch {
      throw Error('Expected one private pinned B1 Library receipt.');
    } finally {
      closeSync(fd);
    }
    mkdirSync(process.env.CODEX_HOME, { mode: 0o700 }); // Refuse any existing profile.
    const f = await fixture(t, true, false, { native: true, library: { root, receipt } });
    assert.equal(f.body.source?.kind, 'reviewed-report');
    await f.approve(f.body);
    const started = await f.call(begin, f.body);
    const { retryId } = f.retry;
    const { stagePath, destination } = started;
    const reference = { retryId, receipt, destination };
    assert.deepEqual(started, { ...reference, state: 'awaiting', stagePath });
    const recipient = join(f.workspace, destination);
    assert.equal(dirname(recipient), f.workspace);
    assert.equal(dirname(dirname(stagePath)), join(dirname(f.workspace), 'runtime'));
    privatePath(dirname(stagePath), true);
    assert.equal(lstatSync(stagePath, { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(recipient, { throwIfNoEntry: false }), undefined);
    process.stdout.write(
      JSON.stringify({ retryId, receipt, stagePath, destination: recipient }) + '\n',
    );

    const deadline = performance.now() + 180_000;
    for (;;) {
      if (performance.now() >= deadline) throw Error('Timed out waiting for Dot.');
      const file = lstatSync(stagePath, { throwIfNoEntry: false });
      if (file) {
        assert.ok(file.isFile() && file.nlink === 1 && file.size <= receipt.size);
        if (file.size === receipt.size) break;
      }
      await delay(250);
    }
    await f.restart();
    assert.deepEqual(await f.call(status, f.retry), { ...reference, state: 'staged' });
    // Finalize verifies the staged size and SHA-256 before no-replace publication.
    assert.deepEqual(await f.call(finalize, f.retry), { ...reference, reconciled: false });
    const original = lstatSync(recipient, { bigint: true });
    assert.deepEqual(await f.call(status, f.retry), { ...reference, state: 'published' });
    assert.deepEqual(await f.call(finalize, f.retry), { ...reference, reconciled: true });
    const published = await open(
      recipient,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await published.stat({ bigint: true });
      assert.ok(stat.isFile() && stat.nlink === 1n && stat.size === BigInt(receipt.size));
      assert.ok(
        stat.ino === original.ino && stat.dev === original.dev && stat.ctimeNs === original.ctimeNs,
      );
      const hash = createHash('sha256');
      for await (const chunk of published.createReadStream({ end: receipt.size }))
        hash.update(chunk);
      const sha256 = hash.digest('hex');
      assert.equal(sha256, receipt.sha256);
      writeFileSync(
        join(dirname(f.workspace), 'evidence.json'),
        JSON.stringify({
          retryId,
          receipt,
          destination: recipient,
          size: Number(stat.size),
          sha256,
          reconciled: true,
        }),
        { flag: 'wx', mode: 0o600 },
      );
    } finally {
      await published.close();
    }
  });
}

if (process.env.CODEX_STATUS_ARTIFACT_NATIVE === '1') {
  test('fresh native threads enroll through CatalogRpc and accept a synthetic proposal', async (t) => {
    const f = await fixture(t, true, true, { native: true });
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM coord_members WHERE hash IS NOT NULL').get()!.n,
      2,
    );
    const request = { ...f.body, source: selected };
    assert.equal((await f.call(propose, request)).state, 'pending');
    const ref = { ...f.retry, group: f.base.group };
    const inspection = (await f.reviewAttachment({ ...ref, action: 'inspect' })).json();
    assert.equal(inspection.workspace, f.workspace);
    assert.equal(inspection.session, request.session);
    assert.equal(
      (
        await f.reviewAttachment({ ...ref, action: 'approve', fingerprint: inspection.fingerprint })
      ).json().state,
      'approved',
    );
    const begun = await f.call(begin, request);
    writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
    assert.equal((await f.call(finalize, f.retry)).reconciled, false);
    assert.deepEqual(readFileSync(join(f.workspace, begun.destination)), bytes);
  });
}

test('owner CLI opt-in follows only the original reviewed grant and withdrawal is immediate', async (t) => {
  const f = await fixture(t, false);
  const check = async () => (await f.dot({ op: 'check', project: f.project })).json().artifacts;
  assert.equal(await check(), undefined);
  assert.throws(() => f.cli('enable', 'other'));
  assert.equal(existsSync(f.file), false);
  f.install({ ...f.base, mode: 'direct' });
  assert.throws(() => f.cli('enable'));
  f.install(f.base);
  f.cli('enable');
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  assert.equal(await check(), true);
  f.install({ ...f.base, id: randomUUID() });
  assert.equal(await check(), undefined);
  f.install(f.base);
  chmodSync(f.file, 0o644);
  assert.equal(await check(), undefined);
  chmodSync(f.file, 0o600);
  f.db.exec("UPDATE coord_groups SET machine='another'");
  assert.equal((await f.dot({ op: 'check', project: f.project })).statusCode, 403);
  f.db.exec("UPDATE coord_groups SET machine='sample'");
  assert.equal(await check(), true);
  f.cli('disable');
  assert.equal(await check(), undefined);
});

test('MCP catalog survives disable and re-enable but an approved staged transfer does not', async (t) => {
  const f = await inbound(t);
  const catalog = await f.rpc('tools/list');
  assert.deepEqual(listedArtifacts(catalog), artifactNames);
  await f.approveSelected();
  const begun = await f.call(begin, f.request);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  f.cli('enable');
  assert.equal((await f.call(status, f.retry)).state, 'staged');
  f.cli('disable');
  assert.deepEqual(await f.rpc('tools/list'), catalog);
  await deniedByService(f, f.request);
  assert.equal((await f.dashboard()).artifacts, undefined);
  f.cli('enable');
  assert.deepEqual(await f.rpc('tools/list'), catalog);
  assert.ok((await f.call(propose, f.request)).error);
  await f.denied();
  assert.equal(existsSync(join(f.workspace, begun.destination)), false);
  const fresh = { ...f.request, retryId: randomUUID() };
  assert.equal((await f.call(propose, fresh)).state, 'pending');
  assert.ok((await f.call(begin, fresh)).error);
  const ref = { ...f.ref, retryId: fresh.retryId };
  assert.equal(
    (await f.reviewAttachment({ ...ref, action: 'approve', fingerprint: f.fingerprint }))
      .statusCode,
    409,
  );
  const { fingerprint } = (await f.reviewAttachment({ ...ref, action: 'inspect' })).json();
  const approval = await f.reviewAttachment({ ...ref, action: 'approve', fingerprint });
  assert.equal(approval.json().state, 'approved');
  const next = await f.call(begin, fresh);
  assert.equal(next.state, 'awaiting');
  writeFileSync(next.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  const retry = { project: fresh.project, retryId: fresh.retryId };
  assert.equal((await f.call(finalize, retry)).reconciled, false);
  assert.equal((await f.call(status, retry)).state, 'published');
  assert.deepEqual(readFileSync(join(f.workspace, next.destination)), bytes);
});

test('current Done adjacent to a post-run report remains valid', async (t) => {
  const f = await fixture(t, true, false, { adjacent: true });
  const source = f.body.source!;
  assert.equal(source.reviewSeq, source.reportSeq + 1);
  await f.approve(f.body);
  assert.equal((await f.call(begin, f.body)).state, 'awaiting');
});

test('report after a successful turn can precede process exit and Done', async (t) => {
  const f = await fixture(t, true, false, { runOnly: true });
  assert.equal(f.body.source!.reviewSeq, f.body.source!.reportSeq + 2);
  await f.approve(f.body);
  assert.equal((await f.call(begin, f.body)).state, 'awaiting');
});

test('only contiguous successful terminal events can separate an exact report and current Done', async (t) => {
  const f = await fixture(t);
  const source = f.body.source!;
  assert.equal(source.reviewSeq, source.reportSeq + 3);
  const { db } = f;
  const evidence = db
    .prepare('SELECT id,json FROM events WHERE task=? AND seq BETWEEN ? AND ? ORDER BY seq')
    .all(source.taskId, source.reportSeq, source.reviewSeq);
  const [report, turn, end] = evidence;
  const change = (id: typeof turn.id, value: object) => {
    const json = JSON.stringify(value);
    db.prepare('UPDATE events SET json=?, digest=? WHERE id=?').run(json, digest(json), id);
  };
  const denied = async () =>
    assert.ok((await f.call(propose, { ...f.body, retryId: randomUUID() })).error);
  const original = JSON.parse(String(turn.json));
  const exit = JSON.parse(String(end.json));
  const replacement = JSON.parse(String(report.json)).data;
  const pin = JSON.parse(replacement.text);
  replacement.text = JSON.stringify({ ...pin, fileId: 'newBacking' });
  for (const data of [
    replacement,
    { kind: 'progress', text: 'not terminal' },
    { kind: 'turn-ended', failed: true },
    { kind: 'turn-ended', failed: false, message: 'conflict' },
    exit.data,
    { kind: 'review', action: 'reopen' },
  ]) {
    change(turn.id, { ...original, data });
    await denied();
  }
  for (const fields of [
    { id: randomUUID() },
    { taskId: randomUUID() },
    { seq: source.reportSeq },
  ]) {
    change(turn.id, { ...original, ...fields });
    await denied();
  }
  change(turn.id, original);
  for (const fields of [
    { interrupted: true },
    { stopped: true },
    { exitCode: null },
    { exitCode: 1 },
    { kind: 'turn-ended', failed: false },
  ]) {
    change(end.id, { ...exit, data: { ...exit.data, ...fields } });
    await denied();
  }
  change(end.id, exit);
  db.prepare('INSERT INTO reverted_ranges(task,first,last) VALUES(?,?,?)').run(
    source.taskId,
    original.seq,
    original.seq,
  );
  await denied();
  db.prepare('DELETE FROM reverted_ranges WHERE task=?').run(source.taskId);
  db.prepare('UPDATE events SET json=NULL WHERE id=?').run(turn.id);
  await denied();
  change(turn.id, original);
  db.prepare("UPDATE events SET digest='wrong' WHERE id=?").run(turn.id);
  await denied();
  change(turn.id, original);
  const recorded = JSON.parse(String(report.json));
  change(report.id, {
    ...recorded,
    data: { ...recorded.data, text: JSON.stringify({ ...pin, fileId: 'latest' }) },
  });
  await denied();
  change(report.id, recorded);
  const run = db.prepare('SELECT json FROM executions WHERE id=?').get(f.id)!.json;
  for (const patch of [
    { id: randomUUID() },
    { sessionId: randomUUID() },
    { stopRequested: true },
    { status: 'failed' },
  ]) {
    db.prepare('UPDATE executions SET json=? WHERE id=?').run(
      JSON.stringify({ ...JSON.parse(String(run)), ...patch }),
      f.id,
    );
    await denied();
  }
  db.prepare('UPDATE executions SET json=? WHERE id=?').run(run, f.id);
  db.prepare("UPDATE executions SET json=json_set(json,'$.exitCode',1) WHERE id=?").run(f.id);
  await denied();
  db.prepare("UPDATE executions SET json=json_set(json,'$.exitCode',0) WHERE id=?").run(f.id);
  await f.approve(f.body);
  const begun = await f.call(begin, f.body);
  writeFileSync(begun.stagePath, bytes, { flag: 'wx', mode: 0o600 });
  // Even a schema-valid rewrite of the successful exit changes the reviewed evidence.
  change(end.id, { ...exit, data: { kind: 'run-ended', exitCode: 0, interrupted: false } });
  assert.ok((await f.call(finalize, f.retry)).error);
  assert.equal(existsSync(join(f.workspace, begun.destination)), false);
});

test('local dashboard session cookie can inspect, reject, approve and revoke only the matching proposal', async (t) => {
  const f = await fixture(t, true, true);
  const host = '127.0.0.1:18213';
  const headers = {
    host,
    origin: 'http://' + host,
    cookie: 'dashboard_session=' + f.owner,
    'x-codex-status': '1',
  };
  for (const action of ['reject', 'approve']) {
    const retryId = randomUUID();
    const request = { ...f.body, retryId, source: selected };
    assert.equal((await f.call(propose, request)).state, 'pending');
    const ref = { project: f.project, group: f.base.group, retryId };
    const group = await f.app.inject({
      method: 'GET',
      url: '/api/coordination?group=' + ref.group,
      headers,
    });
    assert.deepEqual(group.json().artifacts, [{ session: request.session, retryId }]);
    const decide = async (action: string, fingerprint?: string) => {
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/coordination/dot-attachment-review',
        headers,
        payload: { ...ref, action, fingerprint },
      });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    const inspected = await decide('inspect');
    assert.deepEqual(inspected.source, selected);
    assert.equal(inspected.session, request.session);
    assert.equal(
      (await decide(action, inspected.fingerprint)).state,
      action === 'approve' ? 'approved' : 'rejected',
    );
    if (action === 'approve') {
      assert.equal((await f.call(begin, request)).state, 'awaiting');
      assert.equal((await decide('revoke', inspected.fingerprint)).state, 'revoked');
    }
    assert.ok((await f.call(begin, request)).error);
  }
});

// Opt-in browser test. Route the isolated browser's HTTP requests through
// Fastify in memory. No listener, production account, tunnel or network.
if (process.env.CODEX_STATUS_ARTIFACT_BROWSER === '1') {
  test('browser inspects, rejects, approves and revokes from Manage enrollment', async (t) => {
    const f = await fixture(t, true, true);
    const request = { ...f.body, source: selected };
    const second = { ...request, retryId: randomUUID() };
    for (const proposal of [request, second])
      assert.equal((await f.call(propose, proposal)).state, 'pending');
    const { build } = await import('esbuild');
    const { outputFiles } = await build({
      stdin: {
        loader: 'tsx',
        resolveDir: process.cwd(),
        contents: `
        import {createRoot} from 'react-dom/client';
        import {EnrollmentButton} from './src/web/CoordinationPanel.js';
        createRoot(document.getElementById('root')).render(<EnrollmentButton/>);
      `,
      },
      jsx: 'automatic',
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const { chromium, expect } = await import('@playwright/test');
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const origin = 'http://127.0.0.1:18213';
    await page.context().addCookies([
      {
        name: 'dashboard_session',
        value: f.owner,
        url: origin,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/fixture.js"></script>',
        });
      if (url.pathname === '/fixture.js')
        return route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text });
      const method = req.method();
      if (!(
        (method === 'GET' && ['/api/coordination', '/api/sessions'].includes(url.pathname)) ||
        (method === 'POST' && url.pathname === '/api/coordination/dot-attachment-review')
      ))
        return route.abort();
      const headers = await req.allHeaders();
      const result = await f.app.inject({
        method,
        url: url.pathname + url.search,
        headers: {
          host: url.host,
          cookie: headers.cookie,
          ...(method === 'POST' && {
            'content-type': headers['content-type'],
            'x-codex-status': headers['x-codex-status'],
            origin: headers.origin,
          }),
        },
        payload: req.postData() ?? undefined,
      });
      await route.fulfill({
        contentType: 'application/json',
        status: result.statusCode,
        body: result.body,
      });
    });
    await page.goto(origin);
    await page.getByRole('button', { name: 'Manage enrollment' }).click();
    const transfer = (id: string) =>
      page.getByRole('group', { name: 'Artifact transfer' }).filter({ hasText: id });
    const first = transfer(request.retryId);
    await first.getByRole('button', { name: 'Inspect transfer' }).click();
    await expect(first).toContainText(selected.messageId);
    await expect(first).toContainText(selected.attachmentId);
    await expect(first).toContainText(receipt.fileId);
    await expect(first).toContainText(receipt.sha256);
    await expect(first).toContainText(request.session);
    await first.getByRole('button', { name: 'Reject transfer' }).click();
    await expect.poll(async () => (await f.call(propose, request)).state).toBe('rejected');
    const next = transfer(second.retryId);
    await next.getByRole('button', { name: 'Inspect transfer' }).click();
    await next.getByRole('button', { name: 'Approve this file for this worker' }).click();
    await expect.poll(async () => (await f.call(propose, second)).state).toBe('approved');
    assert.equal((await f.call(begin, second)).state, 'awaiting');
    await next.getByRole('button', { name: 'Revoke before publication' }).click();
    await expect.poll(async () => (await f.call(propose, second)).state).toBe('revoked');
    assert.ok((await f.call(begin, second)).error);
    assert.deepEqual(readdirSync(f.workspace), ['.git']);
  });
}
