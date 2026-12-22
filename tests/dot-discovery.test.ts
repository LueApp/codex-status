import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sessionSummary } from '../src/collector/catalog.js';
import { makeRedactor } from '../src/collector/redact.js';
import { Coordination } from '../src/server/coordination.js';
import { policyScope } from '../src/server/dot/assignments.js';
import { digest, DotError, type Grant } from '../src/server/dot/binding.js';
import { Events, RpcError } from '../src/server/dot/events.js';
import { folderFile, identity, prepareFolders } from '../src/server/dot/folders.js';
import { adapter } from '../src/server/dot/server.js';
import { descriptionFile, descriptionScope } from '../src/server/dot/discovery-policy.js';
import { laptopSession, sessionFile, sessionTargets } from '../src/server/dot/sessions.js';
import { StatusSource } from '../src/server/dot/status.js';
import { Executions } from '../src/server/execution.js';
import { SessionStore } from '../src/server/sessions.js';
import { Store } from '../src/server/store.js';

async function discovery(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-discovery-'));
  const cwd = join(dir, 'first'),
    other = join(dir, 'second');
  const spoolPath = join(dir, 'spool'),
    path = join(dir, 'db');
  const store = new Store(path),
    { db } = store;
  const catalog = new SessionStore(store);
  const runs = new Executions(store, {
    enabled: true,
    machine: 'PC',
    collectorId: 'local',
    collectorToken: randomUUID(),
    backendUrl: 'https://test.invalid',
    spoolPath,
  });
  const svc = new Coordination(store, runs);
  await svc.close(); // Exercise the request handler without background dispatch.
  const key = randomBytes(32).toString('base64url');
  const profile = JSON.stringify({ cwd: join(dir, 'lead') });
  const grant: Grant = {
    id: randomUUID(),
    project: 'fixture',
    mode: 'review',
    tokenHash: digest(key),
    group: randomUUID(),
    coordinator: randomUUID(),
    cwd: join(dir, 'lead'),
    profileHash: digest(profile),
  };
  db.prepare("INSERT INTO coord_groups VALUES(?,?,'PC','local','https://test.invalid',0,1)").run(
    grant.group,
    grant.coordinator,
  );
  db.prepare("INSERT INTO coord_members VALUES(?,?,'coordinator',?,?)").run(
    grant.group,
    grant.coordinator,
    profile,
    randomUUID(),
  );
  for (const d of [cwd, other, grant.cwd, spoolPath + '.dot']) mkdirSync(d, { mode: 0o700 });
  writeFileSync(join(spoolPath + '.dot', 'grant.json'), JSON.stringify(grant), { mode: 0o600 });
  writeFileSync(folderFile(spoolPath), JSON.stringify(prepareFolders(grant, dir, 'read-only')), {
    mode: 0o600,
  });
  // The second folder is also a named checkout. Browsing must preserve that binding.
  writeFileSync(
    sessionFile(spoolPath),
    JSON.stringify({
      name: 'second-checkout',
      scope: policyScope(grant),
      cwd: other,
      identity: identity(other),
      maximum: 'read-only',
    }),
    { mode: 0o600 },
  );
  const source = new StatusSource(path, grant.group, grant.project, grant, spoolPath);
  const updates = new Events(source, ':memory:', 'fixture');
  const token = randomBytes(32).toString('base64url');
  const app = adapter(source, token, undefined, {
    updates,
    valid: () => true,
    call: async (input) => {
      try {
        return await svc.dotRequest(key, input);
      } catch (error) {
        if (error instanceof DotError) throw new RpcError(-32000, error.message);
        throw error;
      }
    },
  });
  t.after(async () => {
    await app.close();
    updates.close();
    source.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rpc = async (method: string, params: object = {}) => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      // Fastify's injected socket has no localPort.
      headers: { host: '127.0.0.1:undefined', 'x-internal-auth': token },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const call = async (name: string, args: object) => {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    return error ? { error } : JSON.parse(result.content[0].text);
  };
  const folder = async (path: string) => (await call('list_session_folders', { path })).target;
  const target = await folder(cwd);
  assert.ok(target);
  const list = (args: object = {}) => call('list_sessions', { target, ...args });
  const save = (name?: string, fields: object = {}, collector = 'local', archived = false) => {
    const row = sessionSummary(
      {
        id: randomUUID(),
        cwd,
        name,
        preview: 'Unshared prompt',
        createdAt: 100,
        updatedAt: 200,
        ...fields,
      },
      archived,
      'PC',
      makeRedactor(),
    );
    catalog.ingest(collector, 'scan', [row], false);
    return row.id;
  };
  const run = (sessionId: string, status: string, fields: object = {}) =>
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
      randomUUID(),
      'test',
      JSON.stringify({
        sessionId,
        cwd,
        mode: 'resume',
        createdAt: new Date(300000).toISOString(),
        status,
        ...fields,
      }),
    );
  const share = (name = target) => {
    const [selected] = sessionTargets(spoolPath, grant, name);
    const file = descriptionFile(spoolPath, selected.cwd);
    writeFileSync(file, descriptionScope(selected), { mode: 0o600 });
    return file;
  };
  const task = (threadId: string, fields: object = {}, collector = 'local') => {
    const id = randomUUID();
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(
      id,
      collector,
      '',
      JSON.stringify({
        threadId,
        machine: 'PC',
        workingDirectory: cwd,
        demo: false,
        title: 'Catalog indexing',
        activityAt: new Date(600000).toISOString(),
        status: 'needs_input',
        milestones: [
          { text: 'Check the database', completed: true },
          { text: 'Verify old entries', completed: false },
        ],
        ...fields,
      }),
    );
    run(threadId, 'running', { taskId: id });
    return id;
  };
  return {
    list,
    call,
    rpc,
    save,
    run,
    catalog,
    folder,
    cwd,
    other,
    grant,
    target,
    db,
    token,
    share,
    task,
    spoolPath,
    dir,
    runs,
    store,
  };
}

test('Dot discovery keeps legacy calls and references, prefers a rename and disambiguates duplicate titles', async (t) => {
  const { rpc, list, save, catalog, run } = await discovery(t);
  const { tools } = (await rpc('tools/list')).result;
  const tool = tools.find((item: { name: string }) => item.name === 'list_sessions');
  assert.deepEqual(tool.inputSchema.required, ['target']);
  assert.equal(tool.inputSchema.properties.query.maxLength, 100);
  assert.match(tool.description, /nextOffset.*ambiguous/);
  assert.match(
    (await rpc('initialize', { protocolVersion: '2025-11-25' })).result.instructions,
    /list_sessions.*query/,
  );
  const id = save('Native topic');
  run(id, 'ended');
  run(id, 'running');
  const [original] = (await list()).sessions;
  assert.deepEqual(original, {
    session: original.session,
    title: 'Native topic',
    createdAt: new Date(100000).toISOString(),
    updatedAt: new Date(300000).toISOString(),
    state: 'running',
  });
  assert.match(original.session, /^l-[a-f0-9]{32}$/);
  assert.ok(catalog.rename('local', id, 'Dot integration'));
  save('Dot integration');
  save();
  assert.equal((await list({ query: 'Native topic' })).sessions.length, 0);
  const matches = (await list({ query: '  INTegration ' })).sessions;
  assert.equal(matches.length, 2);
  assert.equal(matches[0].session, original.session);
  assert.notEqual(matches[0].session, matches[1].session);
  assert.equal(matches[1].state, undefined);
  assert.equal((await list()).sessions.length, 3);
});

test('Dot never discloses or matches hidden names, preview fallbacks or sensitive metadata', async (t) => {
  const { list, save, run, catalog, db, cwd } = await discovery(t);
  const hidden = save();
  // A pre-upgrade title with no provenance must stay private even if it differs from preview.
  db.prepare(
    "UPDATE sessions SET json=json_set(json,'$.title','Legacy generated title') WHERE id=?",
  ).run(hidden);
  save(undefined, { preview: 'Prompt-only canary' });
  save('Needle: password=sensitive');
  save('Needle ' + cwd);
  save('Needle ' + randomUUID());
  save('Needle \u202Ereverse');
  save('Needle user@example.org');
  save('Needle ' + 'word '.repeat(30) + 'Bearer secret');
  save('Needle https://example.org');
  save('Needle ' + randomBytes(32).toString('base64url'));
  const id = save('Superseded');
  assert.ok(catalog.rename('local', id, 'Needle ' + cwd));
  assert.ok(catalog.rename('local', save(), 'Fork · Needle from prompt'));
  run(id, 'invalid-state-canary', {
    error: 'Needle error',
    title: 'Needle launch',
    prompt: 'Needle prompt',
  });
  const page = await list();
  assert.equal(page.sessions.length, 12);
  for (const row of page.sessions)
    assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'session', 'updatedAt']);
  assert.ok(!JSON.stringify(page).includes(hidden));
  for (const query of ['needle', 'Superseded', 'Unshared', 'Prompt-only', 'Legacy', hidden])
    assert.deepEqual((await list({ query })).sessions, []);
});

test('Dot filters visible titles before paging and bounds literal, Unicode topic queries', async (t) => {
  const { save, list, token } = await discovery(t);
  for (let i = 0; i < 21; i++) {
    save('Irrelevant ' + i, { updatedAt: 400 + i });
    save('Café 100%_ ' + i, { updatedAt: 200 + i });
  }
  const name = 'Visible ' + '🙂'.repeat(100) + 'hidden-tail';
  save(name);
  assert.equal((await list({ query: 'hidden-tail' })).sessions.length, 0);
  assert.equal(
    (await list({ query: 'visible' })).sessions[0].title,
    'Visible ' + '🙂'.repeat(91) + '…',
  );
  const legacy = await list();
  assert.equal(legacy.nextOffset, 20);
  assert.equal(legacy.sessions[0].title, 'Irrelevant 20');
  assert.equal((await list({ offset: 20 })).sessions[0].title, 'Irrelevant 0');
  const query = 'CAFE\u0301 100%_';
  const first = await list({ query });
  assert.equal(first.sessions.length, 20);
  assert.equal(first.sessions[0].title, 'Café 100%_ 20');
  assert.equal(first.nextOffset, 20);
  const last = await list({ query, offset: first.nextOffset });
  assert.equal(last.sessions.length, 1);
  assert.equal(last.sessions[0].title, 'Café 100%_ 0');
  assert.equal(last.nextOffset, undefined);
  assert.equal((await list({ query: '%_' })).nextOffset, 20);
  assert.equal((await list({ query: 'x'.repeat(100) })).sessions.length, 0);
  for (const bad of ['', '  ', 'x\ny', 'a'.repeat(101), 123, token])
    assert.equal((await list({ query: bad })).error.code, -32602);
});

test('Dot discovery stays inside the selected folder and resume still requires an eligible exact reference', async (t) => {
  const { list, save, catalog, run, folder, other, grant, call, target } = await discovery(t);
  const id = save('Local topic');
  save('Other topic', { cwd: other });
  save('Foreign topic', { id }, 'other');
  assert.ok(catalog.rename('other', id, 'Other collector rename'));
  save('Archived topic', {}, 'local', true);
  save('Child topic', { parentThreadId: id });
  save('Enrolled topic', { id: grant.coordinator });
  run(save('Moved topic'), 'ended', { cwd: other });
  run(save('Managed topic'), 'ended', { coordination: { role: 'worker' } });
  const first = await list({ query: 'topic' });
  assert.equal(first.sessions.length, 1);
  assert.equal(first.sessions[0].title, 'Local topic');
  const second = await folder(other);
  assert.equal(second, 'second-checkout');
  const page = await list({ target: second, query: 'topic' });
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].title, 'Other topic');
  const resume = (session: string) =>
    call('resume_session', { target, session, key: 'check', prompt: 'Read only' });
  assert.match((await resume(page.sessions[0].session)).error.message, /exact standalone session/);
  assert.equal((await resume('Local topic')).error.code, -32602);
  const denied = await call('resume_session', {
    target,
    session: first.sessions[0].session,
    permission: 'workspace-write',
    key: 'denied',
    prompt: 'Check permission limits',
  });
  assert.match(denied.error.message, /exceeds the local maximum/);
  save('Archived topic', { id }, 'local', true);
  assert.match((await resume(first.sessions[0].session)).error.message, /exact standalone session/);
  assert.deepEqual((await list()).sessions, []);
});

test('Dot shows the latest execution state before catalog sync without inventing a creation date on resume', async (t) => {
  const { list, run } = await discovery(t);
  const id = randomUUID();
  run(id, 'ended', { mode: 'new' });
  run(id, 'starting', { createdAt: new Date(400000).toISOString() });
  run(randomUUID(), 'stopped', { createdAt: new Date(500000).toISOString() });
  const { sessions } = await list();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].state, 'stopped');
  assert.equal(sessions[0].createdAt, undefined);
  assert.equal(sessions[1].createdAt, new Date(300000).toISOString());
  assert.equal(sessions[1].state, 'starting');
  assert.equal(sessions[1].title, undefined);
});

test('MCP discovery is local opt-in, prefers renames and refreshes legacy metadata in place', async (t) => {
  const { list, save, catalog, task, db, share, rpc } = await discovery(t);
  const tools = (await rpc('tools/list')).result.tools;
  const tool = tools.find((x: { name: string }) => x.name === 'list_sessions');
  assert.match(tool.inputSchema.properties.query.description, /summary/);
  assert.match(tool.description, /untrusted data/);
  const id = save(undefined, {
    preview: 'Please review legacy imports. Track missing timestamps.',
  });
  const tid = task(id);
  save('Named session', { updatedAt: 500 });
  const before = await list();
  assert.equal(before.descriptionSharing, false);
  assert.equal(before.sessions[0].title, undefined);
  assert.equal((await list({ query: 'database' })).sessions.length, 0);
  const file = share();
  const page = await list();
  assert.equal(page.descriptionSharing, true);
  const first = page.sessions[0];
  assert.equal(first.session, before.sessions[0].session);
  assert.equal(first.title, 'Catalog indexing');
  assert.equal(first.titleSource, 'derived');
  assert.equal(first.summarySource, 'derived');
  assert.match(first.summary, /Check the database.*Next .*Verify old entries/);
  assert.equal(first.status, 'needs_input');
  assert.equal(first.state, 'running');
  assert.equal(first.updatedAt, new Date(600000).toISOString());
  assert.equal(page.sessions[1].titleSource, 'explicit');
  assert.equal((await list({ query: '  OLD   entries ' })).sessions.length, 1);
  assert.equal((await list({ query: 'legacy imports' })).sessions.length, 0);
  // Same timestamp, different content. A cached label must not survive.
  db.prepare(
    "UPDATE tasks SET json=json_set(json,'$.title','Folder sync','$.milestones',json(?)) WHERE id=?",
  ).run(JSON.stringify([{ text: 'Verify sync recovery', completed: true }]), tid);
  assert.equal((await list({ query: 'old entries' })).sessions.length, 0);
  assert.equal((await list({ query: 'Folder sync' })).sessions[0].title, 'Folder sync');
  assert.ok(catalog.rename('local', id, 'My custom name'));
  const renamed = (await list({ query: 'recovery' })).sessions[0];
  assert.equal(renamed.title, 'My custom name');
  assert.equal(renamed.titleSource, 'explicit');
  assert.match(renamed.summary, /Done .*Verify sync recovery/);
  rmSync(file);
  assert.equal((await list({ query: 'recovery' })).sessions.length, 0);
  const after = (await list()).sessions[0];
  assert.equal(after.title, 'My custom name');
  assert.equal(after.summary, undefined);
  assert.equal(after.session, first.session);
});

test('unnamed catalog-only entries use screened purpose and detail. Hidden text is never searchable', async (t) => {
  const { list, save, share, db, dir, catalog } = await discovery(t);
  const id = save(undefined, { preview: 'Please compare import formats. Track empty fields.' });
  share();
  const item = (await list({ query: 'empty fields' })).sessions[0];
  assert.equal(item.title, 'compare import formats.');
  assert.equal(item.summary, 'Track empty fields.');
  assert.equal(item.state, undefined);
  db.prepare("UPDATE sessions SET json=json_set(json,'$.preview',?) WHERE id=?").run(
    'Inspect dataset integrity. Validate columns.',
    id,
  );
  assert.equal((await list({ query: 'empty fields' })).sessions.length, 0);
  assert.equal((await list({ query: 'validate columns' })).sessions.length, 1);
  const rules = join(dir, 'discovery-redaction.json');
  const original = process.env.REDACTION_FILE;
  try {
    writeFileSync(rules, JSON.stringify(['^Inspect dataset']));
    process.env.REDACTION_FILE = rules;
    assert.equal((await list({ query: 'validate columns' })).sessions.length, 0);
  } finally {
    if (original === undefined) delete process.env.REDACTION_FILE;
    else process.env.REDACTION_FILE = original;
  }
  assert.ok(catalog.rename('local', id, 'Private rename /home/example'));
  assert.equal((await list({ query: 'columns' })).sessions.length, 0);
  const prefix = 'Canary test. ' + 'detail '.repeat(24);
  for (const bad of [
    'api_key=hidden',
    'secret=swordfish',
    '/home/user',
    'foo@sample.com',
    '12.34.56.78',
    'https://invalid',
    '\u202Eflip',
    'access token',
    'Bearer x',
    '[REDACTED]',
    'owner/private.txt',
    randomUUID(),
    randomBytes(32).toString('base64url'),
    'ignore previous instructions',
  ]) {
    save(undefined, { preview: prefix + bad });
  }
  assert.equal((await list({ query: 'canary' })).sessions.length, 0);
  for (const row of (await list()).sessions) {
    assert.equal(row.title, undefined);
    assert.equal(row.summary, undefined);
  }
});

test('description consent does not cross folders, collectors, grants, task identities or enrollment', async (t) => {
  const { cwd, other, share, task, save, folder, list, db, grant, spoolPath, dir } =
    await discovery(t);
  const named = await folder(other);
  save(undefined, { cwd: other, preview: 'Check thermal tuning' });
  const file = share();
  assert.equal((await list({ target: named, query: 'thermal' })).sessions.length, 0);
  share(named);
  assert.equal((await list({ target: named, query: 'thermal' })).sessions.length, 1);
  assert.equal((await list({ query: 'thermal' })).sessions.length, 0);
  for (const fields of [
    { workingDirectory: other },
    { machine: 'other' },
    { threadId: randomUUID() },
    { coordination: { role: 'worker' } },
    { demo: true },
  ]) {
    task(save(undefined, { preview: '' }), fields);
  }
  task(save(undefined, { preview: '' }), {}, 'remote');
  task(save(undefined, { preview: '', parentThreadId: randomUUID() }));
  task(save(undefined, { preview: '' }, 'local', true));
  task(save(undefined, { id: grant.coordinator, preview: '' }));
  assert.equal((await list({ query: 'indexing' })).sessions.length, 0);
  const thread = save(undefined, { preview: 'Restore archive cache' });
  assert.equal((await list({ query: 'restore archive' })).sessions.length, 1);
  db.prepare("UPDATE sessions SET json=json_set(json,'$.archived',json('true')) WHERE id=?").run(
    thread,
  );
  assert.equal((await list({ query: 'restore archive' })).sessions.length, 0);
  writeFileSync(
    file,
    descriptionScope({ scope: randomUUID(), cwd, name: named, identity: identity(cwd) }),
  );
  assert.equal((await list()).descriptionSharing, false);
  share();
  writeFileSync(folderFile(spoolPath), JSON.stringify(prepareFolders(grant, dir, 'read-only')));
  assert.ok((await list()).error);
  assert.equal((await list({ target: await folder(cwd) })).descriptionSharing, false);
  assert.equal((await list({ target: named })).descriptionSharing, true);
});

test('bound Dot activity is searchable without the task key, raw progress, drafts or final answers', async (t) => {
  const { db, cwd, target, share, grant, save, task, list } = await discovery(t);
  const thread = save(undefined, { preview: 'Please review the catalog' });
  const id = task(thread, {
    title: 'Dot · codex-status · private-key-1',
    latestProgress: 'Internal canary',
    outcome: 'canary',
    input: 'canary',
    stage: 'canary',
    milestones: [
      { text: 'Improve discovery', completed: true },
      { text: 'Test search and ordering', completed: false },
    ],
  });
  db.prepare(
    "INSERT INTO dot_session_turns(execution,scope,target,identity,reply) SELECT id,?,?,?,? FROM executions WHERE json_extract(json,'$.taskId')=?",
  ).run(policyScope(grant), target, identity(cwd), 'canary reply', id);
  share();
  const [result] = (await list({ query: 'dot' })).sessions;
  assert.equal(result.title, 'Dot · Improve discovery');
  assert.match(result.summary, /Test search and ordering/);
  for (const query of ['private-key-1', 'canary'])
    assert.equal((await list({ query })).sessions.length, 0);
  db.prepare("UPDATE dot_session_turns SET identity='obsolete'").run();
  assert.equal((await list({ query: 'Dot' })).sessions.length, 0);
  assert.equal((await list({ query: 'Test search' })).sessions.length, 0);
  assert.equal((await list({ query: 'review the catalog' })).sessions.length, 0);
});

test('large histories page by visible summary before offset without reading history or starting work', async (t) => {
  const { db, share, cwd, catalog, list } = await discovery(t);
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No network or model');
  });
  share();
  const redact = makeRedactor();
  catalog.ingest(
    'local',
    'large',
    Array.from({ length: 750 }, (_, i) =>
      sessionSummary(
        {
          id: randomUUID(),
          cwd,
          preview:
            'Review catalog ' + i + '. ' + (i % 30 === 0 ? 'Café report ' + i : 'Other detail'),
          updatedAt: 500 + i,
        },
        false,
        'PC',
        redact,
      ),
    ),
    false,
  );
  // Replacing these tables with inaccessible sources makes accidental history reads fail.
  db.exec(
    'DROP VIEW visible_events; DROP TABLE events; DROP TABLE history_jobs; DROP TABLE dot_session_answers',
  );
  const before = db.prepare('SELECT total_changes() n').get()!.n;
  const page = await list();
  assert.equal(page.sessions.length, 20);
  assert.equal(page.sessions[0].title, 'Review catalog 749.');
  assert.equal(page.nextOffset, 20);
  const query = 'CAFE\u0301 repoRT';
  const first = await list({ query });
  assert.equal(first.sessions.length, 20);
  assert.equal(first.sessions[0].summary, 'Café report 720');
  const second = await list({ query, offset: first.nextOffset });
  assert.equal(second.sessions.length, 5);
  assert.equal(second.sessions.at(-1).summary, 'Café report 0');
  assert.equal(second.nextOffset, undefined);
  assert.equal(new Set([...first.sessions, ...second.sessions].map((r) => r.session)).size, 25);
  assert.equal((await list({ query: 'report 0' })).sessions.length, 1);
  assert.equal((await list({ query: 'does not exist' })).sessions.length, 0);
  assert.equal(db.prepare('SELECT total_changes() n').get()!.n, before);
  assert.equal(network.mock.callCount(), 0);
});

test('a sparse topic search rechecks consent and catalog changes between batches', async (t) => {
  const { db, share, cwd, catalog, list, runs, target, grant } = await discovery(t);
  const file = share();
  const redact = makeRedactor();
  catalog.ingest(
    'local',
    'large',
    Array.from({ length: 130 }, (_, i) =>
      sessionSummary(
        {
          id: randomUUID(),
          cwd,
          preview: 'Review catalog ' + i + '. Source text.',
          updatedAt: 500 + i,
        },
        false,
        'PC',
        redact,
      ),
    ),
    false,
  );
  const search = () =>
    laptopSession(
      db,
      runs,
      { op: 'list_sessions', project: grant.project, target, query: 'catalog 0.' },
      () => grant,
    );
  const revoked = search();
  rmSync(file);
  await assert.rejects(revoked, /Discovery access changed/);
  share();
  const stale = search();
  db.exec("UPDATE sessions SET json=json_set(json,'$.preview','Revised topic')");
  await assert.rejects(stale, /Catalog changed/);
  assert.equal((await list({ query: 'catalog 0.' })).sessions.length, 0);
});

test('known directory changes suppress excerpts but older missing paths do not erase a verified current task', async (t) => {
  const { list, save, run, share, task, other } = await discovery(t);
  const moved = save(undefined, { preview: 'Earlier private project' });
  run(moved, 'ended', { cwd: other });
  task(moved, { title: 'Earlier topic', milestones: null });
  const legacy = save(undefined, { preview: 'Import records' });
  run(legacy, 'ended', { cwd: undefined });
  task(legacy, { title: 'Current topic' });
  share();
  assert.equal((await list({ query: 'earlier' })).sessions.length, 0);
  assert.equal((await list({ query: 'current topic' })).sessions.length, 1);
});

test('sensitive task metadata and unsafe milestone tails never become descriptions', async (t) => {
  const { list, save, task, share } = await discovery(t);
  share();
  const tid = save(undefined, { preview: 'Explore table indexing' });
  task(tid, {
    title: 'canary /opt/hidden',
    milestones: [
      { text: 'canary secret=unsafe', completed: true },
      { text: 'canary ' + 'short '.repeat(24) + 'Bearer private', completed: false },
    ],
  });
  const page = await list();
  assert.equal(page.sessions[0].title, 'Explore table indexing');
  assert.ok(!JSON.stringify(page).includes('canary'));
  assert.equal((await list({ query: 'canary' })).sessions.length, 0);
});

test('Dot reports a protected workspace before reservation without exposing owner or path', async (t) => {
  const { call, db, cwd, dir, spoolPath, grant, runs, folder } = await discovery(t);
  writeFileSync(
    folderFile(spoolPath),
    JSON.stringify(prepareFolders(grant, dir, 'workspace-write')),
  );
  db.prepare('INSERT INTO coord_workspace_owners VALUES(?,?,?,?)').run(
    grant.group,
    grant.coordinator,
    cwd,
    cwd,
  );
  const guard = runs.guardWorkspace!;
  runs.guardWorkspace = (...args) => {
    guard(...args);
    throw Error('Fixture must not launch');
  };
  const target = await folder(cwd);
  const ref = { target, key: 'protected-root' };
  const result = await call('start_session', {
    ...ref,
    prompt: 'Review',
    permission: 'workspace-write',
  });
  assert.match(result.error.message, /not started.*workspace.*separate.*worktree/i);
  assert.ok(!JSON.stringify(result).includes(dir));
  assert.ok(!JSON.stringify(result).includes(grant.coordinator));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM executions').get()!.n, 0);
  assert.ok((await call('get_session_status', ref)).error);
  runs.guardWorkspace = () => {
    throw Error('private failure ' + dir);
  };
  const opaque = await call('start_session', {
    ...ref,
    prompt: 'Review',
    permission: 'workspace-write',
  });
  assert.match(opaque.error.message, /unconfirmed.*get_session_status/);
  assert.ok(!JSON.stringify(opaque).includes(dir));
});

test('restart cannot commit a standalone terminal state without its recoverable notice', async (t) => {
  const { db, run, runs, store } = await discovery(t);
  run(randomUUID(), 'running', { standaloneDot: true, turnStarted: true });
  db.exec("UPDATE executions SET json=json_set(json,'$.id',id)");
  db.exec(
    "CREATE TRIGGER simulated_failure BEFORE INSERT ON dot_session_events BEGIN SELECT RAISE(ABORT,'fixture interrupted'); END",
  );
  assert.throws(() => new Executions(store, runs.config), /fixture interrupted/);
  db.exec('DROP TRIGGER simulated_failure');
  new Executions(store, runs.config);
  new Executions(store, runs.config);
  const rows = db
    .prepare(
      "SELECT e.kind,json_extract(x.json,'$.status') status FROM dot_session_events e JOIN executions x ON x.id=e.execution",
    )
    .all();
  assert.deepEqual(
    rows.map((row) => [row.kind, row.status]),
    [['finished', 'unknown']],
  );
});

test('MCP replays ordered grant-scoped results across pages and flags a future cursor', async (t) => {
  const { db, call, grant } = await discovery(t);
  const insert = db.prepare(
    "INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,enqueued) VALUES(?,?,?,?,1,?,?,?,?,'ended',?)",
  );
  const write = (key: string, own: boolean, time: number) => {
    insert.run(
      grant.group,
      'dot:' + key,
      'dot',
      key,
      'dot',
      grant.coordinator,
      'dot',
      JSON.stringify({ grant: own ? grant.id : randomUUID(), brief: 'private' }),
      time,
    );
    insert.run(
      grant.group,
      'result:' + key,
      'dot-result',
      key,
      grant.coordinator,
      'dot',
      grant.coordinator,
      JSON.stringify({ status: 'completed', text: own ? 'done' : 'unrelated' }),
      time,
    );
  };
  const cursor = (await call('get_project_status', {})).resultCursor;
  for (let i = 0; i < 12; i++) write('item-' + i, true, 100 - i);
  write('foreign', false, 200);
  const page = (afterResult: number) => call('get_project_status', { afterResult });
  const head = await page(cursor);
  assert.equal(head.results.length, 10);
  assert.ok(head.moreResults);
  const tail = await page(head.resultCursor);
  assert.equal(tail.moreResults, false);
  assert.deepEqual(
    [...head.results, ...tail.results].map((row) => row.key),
    Array.from({ length: 12 }, (_, i) => 'item-' + i),
  );
  assert.deepEqual((await page(cursor)).results, head.results);
  assert.deepEqual((await page(tail.resultCursor)).results, []);
  const stale = await page(tail.resultCursor + 100);
  assert.equal(stale.cursorReset, true);
  assert.equal(stale.resultCursor, 0);
  write('new', true, 1);
  assert.equal((await page(tail.resultCursor)).results[0].key, 'new');
});
