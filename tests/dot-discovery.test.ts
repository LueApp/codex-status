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
import { sessionFile } from '../src/server/dot/sessions.js';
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
  return { list, call, rpc, save, run, catalog, folder, cwd, other, grant, target, db, token };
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
