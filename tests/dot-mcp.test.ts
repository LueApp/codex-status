import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { Coordination } from '../src/server/coordination.js';
import type { Store } from '../src/server/store.js';
import { Executions } from '../src/server/execution.js';
import { ActiveSessionRpc } from '../src/collector/app-server.js';
import { RunQuestions } from '../src/collector/run-questions.js';
import {
  messageFields,
  messageQuestionSchema,
  type QuestionAnswer,
  type QuestionControl,
} from '../src/shared/questions.js';
import { agentCommand } from '../src/shared/coordination.js';
import { adapter } from '../src/server/dot/server.js';
import { Events } from '../src/server/dot/events.js';
import {
  LiveQuestions,
  projectQuestion,
  shareable,
  privateSessionAnswer,
  standaloneQuestion,
  questionView,
} from '../src/server/dot/live-questions.js';
import type { DotInbox } from '../src/server/dot/inbox.js';
import { requestUsage } from '../src/server/dot/usage.js';
import type { Grant } from '../src/server/dot/binding.js';
import { StatusSource } from '../src/server/dot/status.js';
import { callback, isPublic, postPinned, type Post } from '../src/server/dot/webhook.js';

const key = () => randomBytes(32).toString('base64url');
const secret = () => 'whsec_' + randomBytes(32).toString('base64');
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const name = 'status.attention_required',
  project = 'demo',
  url = 'https://test.chatgpt.com/sub/fixture';
const cancel = { name, arguments: { project }, delivery: { mode: 'webhook', url } };
function start(sk = secret()) {
  return { ...cancel, delivery: { ...cancel.delivery, secret: sk }, cursor: null };
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'status-adapter-')),
    dbPath = join(dir, 'fixture.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE executions(id TEXT PRIMARY KEY,digest TEXT,json TEXT)',
  );
  const config = { machine: 'fixture', collectorId: 'test', backendUrl: 'https://test.invalid' };
  const svc = new Coordination({ db, changed() {} } as Store, { config } as Executions);
  await svc.close(); // real schema and handlers, no scheduler
  const group = randomUUID(),
    a = randomUUID(),
    w = randomUUID(),
    ka = key(),
    kw = key(),
    canary = key();
  db.prepare('INSERT INTO coord_groups VALUES(?,?,?,?,?,0,1)').run(
    group,
    a,
    config.machine,
    config.collectorId,
    config.backendUrl,
  );
  const member = db.prepare("INSERT INTO coord_members VALUES(?,?,?,'{}',?)");
  member.run(group, a, 'coordinator', digest(ka));
  member.run(group, w, 'worker', digest(kw));
  const command = (token: string, c: object) => svc.command(token, () => agentCommand.parse(c));
  async function assign(task: string, revision = 1) {
    await command(ka, { op: 'submit', to: w, task, revision, text: canary });
    const id = randomUUID(),
      launch = JSON.stringify({ id, sessionId: w, mode: 'resume', prompt: canary });
    db.prepare('INSERT INTO executions VALUES(?,?,?)').run(
      id,
      digest(launch),
      JSON.stringify({ id, status: 'ended', sessionId: w }),
    );
    db.prepare(
      "UPDATE coord_messages SET execution=?,launch=?,state='ended' WHERE task=? AND revision=? AND kind='assignment'",
    ).run(id, launch, task, revision);
  }
  function report(task: string, status: string, revision = 1) {
    return command(kw, {
      op: 'report',
      task,
      revision,
      report: {
        status,
        commit: null,
        behavior: canary,
        branch: canary,
        tests: canary,
        worktree: canary,
        evidence: canary,
        dependencies: canary,
        blockers: canary,
      },
    });
  }
  const accept = (task: string) => command(ka, { op: 'accept', task, revision: 1 });
  const source = new StatusSource(dbPath, group, project);
  const token = key();
  let time = Date.now();
  const logs: string[] = [];
  const state = join(dir, 'watch.sqlite');
  const open = (send: Post, owner = 'demo') =>
    new Events(
      source,
      state,
      owner,
      send,
      () => time,
      (line) => logs.push(line),
    );
  const cleanup: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    source.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function listen(events?: Events) {
    const app = adapter(source, token, events);
    const address = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/mcp';
    cleanup.push(() => app.close());
    let seq = 0;
    const send = (payload: object, headers: Record<string, string> = {}) =>
      fetch(address, {
        method: 'POST',
        headers: {
          'x-internal-auth': token,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify(payload),
      });
    const rpc = async (method: string, params: object = {}) => {
      const r = await send({ jsonrpc: '2.0', method, id: ++seq, params });
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.id, seq);
      return data;
    };
    return { address, rpc, send };
  }
  return {
    group,
    a,
    w,
    dbPath,
    assign,
    report,
    accept,
    db,
    source,
    open,
    listen,
    token,
    dir,
    logs,
    cleanup,
    advance: (ms: number) => {
      time += ms;
    },
    privateValues: [canary, ka, kw, w, a, token, group],
  };
}

test('HTTP MCP exposes one scoped read-only tool with a bounded page and separate states', async (t) => {
  const f = await fixture(t);
  await f.assign('TEST');
  await f.report('TEST', 'ready');
  await f.accept('TEST');
  for (let i = 0; i < 10; i++) await f.assign('TASK-' + i);
  f.db.exec(
    "UPDATE coord_messages SET gid='other' WHERE task='TASK-1'; INSERT INTO coord_groups VALUES('other','a','m','c','s',0,1)",
  );
  await f.assign('NEW');
  await f.report('NEW', 'question');
  await f.assign('NEW', 2);
  const { address, rpc, send } = await f.listen();
  const input = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await send(input, { 'x-internal-auth': 'wrong' })).status, 401);
  assert.equal((await send(input, { origin: 'https://bad.invalid' })).status, 403);
  assert.equal((await send(input, { 'mcp-protocol-version': 'future' })).status, 400);
  assert.equal((await fetch(address, { headers: { 'x-internal-auth': f.token } })).status, 405);
  assert.equal((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual(
    (await rpc('initialize', { protocolVersion: '2025-11-25' })).result.capabilities,
    { tools: {} },
  );
  assert.deepEqual(
    (await rpc('tools/list')).result.tools.map((x: { name: string }) => x.name),
    ['get_project_status'],
  );
  for (const method of ['events/list', 'submit', 'accept', 'cancel', 'report', 'create'])
    assert.equal((await rpc(method)).error.code, -32601);
  const call = (args: object) =>
    rpc('tools/call', { name: 'get_project_status', arguments: { project, ...args } });
  assert.equal((await call({ project: 'another' })).error.code, -32602);
  assert.equal((await call({ group: 'override' })).error.code, -32602);
  const before = f.db.prepare('SELECT total_changes() AS n').get()!.n;
  const first = (await call({})).result.content[0].text;
  assert(first.length < 2000 && f.privateValues.every((x) => !first.includes(x)));
  const page = JSON.parse(first);
  assert.equal(page.nextOffset, 10);
  assert.deepEqual(page.tasks[0], {
    task: 'NEW',
    revision: 2,
    state: 'ended',
    report: null,
    accepted: false,
  });
  const last = JSON.parse((await call({ offset: 10 })).result.content[0].text);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(last.tasks, [
    { task: 'TEST', revision: 1, state: 'ended', report: 'ready', accepted: true },
  ]);
  assert.deepEqual(JSON.parse((await call({ task: 'TASK-1' })).result.content[0].text).tasks, []);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get()!.n, before);
  f.db.exec('UPDATE coord_groups SET active=0');
  assert.equal((await call({})).error.code, -32000);
});

test('HTTP subscription → verified TLS webhook → persisted backoff and stable ID after restart', async (t) => {
  const f = await fixture(t),
    p = start(),
    sk = p.delivery.secret;
  const keyPath = join(f.dir, 'key.pem'),
    certPath = join(f.dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=fixture.invalid',
      '-addext',
      'subjectAltName=DNS:fixture.invalid',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath);
  const packets: { body: string; signature: string; id: string; subscription: string }[] = [];
  let mismatch = true,
    verifications = 0;
  const receiver = createServer({ cert, key: readFileSync(keyPath) }, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const h = req.headers,
      id = String(h['webhook-id']),
      signature = String(h['webhook-signature']);
    const check = createHmac('sha256', Buffer.from(sk.slice(6), 'base64'))
      .update([id, h['webhook-timestamp'], body].join('.'))
      .digest('base64');
    if (signature !== 'v1,' + check || req.url !== '/sub/fixture') {
      res.writeHead(401).end();
      return;
    }
    const data = JSON.parse(body);
    if (data.type === 'verification') {
      verifications++;
      res.end(JSON.stringify({ challenge: mismatch ? 'invalid' : data.challenge }));
      return;
    }
    packets.push({ body, signature, id, subscription: String(h['x-mcp-subscription-id']) });
    res.writeHead(packets.length === 1 ? 503 : 204).end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  assert(address && typeof address === 'object');
  f.cleanup.push(() => new Promise<void>((resolve) => receiver.close(() => resolve())));
  // Only the test transport dials loopback and trusts our one-day self-signed cert.
  const local: Post = async (target, packet) => {
    assert.equal(target.href, url);
    const dest = new URL('https://fixture.invalid' + target.pathname);
    return postPinned(dest, packet, '127.0.0.1', AbortSignal.timeout(3000), cert, address.port);
  };
  let events = f.open(local);
  f.cleanup.push(() => events.close());
  const { rpc } = await f.listen(events);
  assert.deepEqual(
    (await rpc('initialize', { protocolVersion: '2025-03-26' })).result.capabilities,
    { tools: {}, events: {} },
  );
  assert.equal((await rpc('events/list')).result.events[0].name, name);
  const subscribe = (params: object) => rpc('events/subscribe', params);
  assert.equal((await subscribe({ ...p, arguments: { project: 'other' } })).error.code, -32602);
  assert.equal(
    (await subscribe({ ...p, delivery: { ...p.delivery, secret: 'bad' } })).error.code,
    -32602,
  );
  assert.equal((await subscribe(p)).error.code, -32015);
  assert.equal(verifications, 1);
  await f.assign('PAST');
  await f.report('PAST', 'blocked');
  await events.tick();
  mismatch = false;
  const sub = (await subscribe(p)).result;
  assert(sub.id && sub.cursor === null);
  assert.equal((await subscribe(p)).result.id, sub.id);
  assert.equal(verifications, 2);
  await events.tick();
  assert.equal(packets.length, 0);
  await f.assign('EXHIBIT');
  await f.assign('EXHIBIT', 2);
  await f.report('EXHIBIT', 'blocked', 2);
  await f.report('EXHIBIT', 'blocked', 2);
  await Promise.all([events.tick(), events.tick()]);
  assert.equal(packets.length, 1);
  events.close();
  events = f.open(local);
  await events.tick();
  assert.equal(packets.length, 1);
  f.advance(2500);
  await events.tick();
  await events.tick();
  assert.equal(packets.length, 2);
  const [first, retry] = packets;
  assert.deepEqual(first.body, retry.body);
  assert.notEqual(first.signature, retry.signature);
  assert.equal(first.id, retry.id);
  assert.equal(first.subscription, sub.id);
  const event = JSON.parse(first.body);
  assert.equal(event.eventId, first.id);
  assert.deepEqual(event.data, { project, task: 'EXHIBIT', revision: 2, status: 'blocked' });
  assert(
    [...f.privateValues, sk, url].every((x) => !(first.body + JSON.stringify(f.logs)).includes(x)),
  );
  t.diagnostic(
    'Signed alert ' + Buffer.byteLength(first.body) + ' bytes. Two attempts, one event ID.',
  );
  const fresh = await f.listen(events);
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await fresh.rpc('events/unsubscribe', cancel)).result, {});
  await f.assign('AFTER');
  await f.report('AFTER', 'question');
  await events.tick();
  assert.equal(packets.length, 2);
});

test('skip history, paused, stale, resolved and accepted work, expire and revoke subscriptions', async (t) => {
  const f = await fixture(t),
    p = start();
  const seen: string[] = [],
    signatures: string[] = [];
  const watch = f.open(async (_, packet) => {
    const m = JSON.parse(packet.body);
    if (m.type === 'verification')
      return { status: 200, body: JSON.stringify({ challenge: m.challenge }) };
    seen.push(m.data.task);
    signatures.push(packet.headers['webhook-signature']);
    return { status: 204, body: '' };
  });
  f.cleanup.push(() => watch.close());
  const issue = async (task: string, status = 'blocked') => {
    await f.assign(task);
    await f.report(task, status);
  };
  await issue('BEFORE');
  const { id } = await watch.subscribe(p);
  await issue('PAUSED');
  f.db.exec('UPDATE coord_groups SET paused=1');
  await watch.tick();
  assert.equal(f.source.status()!.paused, true);
  f.db.exec('UPDATE coord_groups SET paused=0');
  await issue('READY', 'ready');
  await issue('ROUTINE', 'result');
  await issue('RESOLVED');
  await f.report('RESOLVED', 'ready');
  await issue('ACCEPTED');
  await f.accept('ACCEPTED');
  await issue('STALE');
  await f.assign('STALE', 2);
  await issue('ASK', 'question');
  const renew = start();
  assert.equal((await watch.subscribe(renew)).id, id);
  await watch.tick();
  assert.deepEqual(seen, ['ASK']);
  assert.equal(signatures[0].split(' ').length, 2);
  f.advance(61000);
  await issue('NEW');
  await watch.tick();
  assert.deepEqual(seen, ['ASK', 'NEW']);
  assert.equal(signatures[1].split(' ').length, 1);
  await watch.subscribe({ ...renew, ttlMs: 1000 });
  f.advance(1100);
  await issue('EXPIRED');
  await watch.tick();
  await watch.subscribe(p);
  await issue('REVOKED');
  f.db.exec('UPDATE coord_groups SET active=0');
  await watch.tick();
  f.db.exec('UPDATE coord_groups SET active=1');
  await watch.tick();
  assert.deepEqual(seen, ['ASK', 'NEW']);
});

test('capped attempts, permanent HTTP failures and disconnect do not loop', async (t) => {
  const f = await fixture(t);
  const counts: Record<string, number> = {};
  const watch = f.open(async (_, packet) => {
    const m = JSON.parse(packet.body);
    if (m.type === 'verification')
      return { status: 200, body: JSON.stringify({ challenge: m.challenge }) };
    const task = m.data.task;
    counts[task] = (counts[task] ?? 0) + 1;
    return { status: Number(task), body: '' };
  });
  f.cleanup.push(() => watch.close());
  await watch.subscribe(start());
  for (const task of ['503', '413', '302', '410', '204']) {
    await f.assign(task);
    await f.report(task, 'blocked');
    for (let i = 0; i < 5; i++) {
      await watch.tick();
      f.advance(10000);
    }
  }
  assert.deepEqual(counts, { '503': 4, '413': 1, '302': 1, '410': 1 });
});

test('callback policy rejects plain HTTP, unrelated hosts and non-public addresses', () => {
  for (const bad of [
    'http://chatgpt.com/test',
    'https://chatgpt.com.bad.invalid/',
    'https://127.0.0.1/',
    'https://otherchatgpt.com/',
    'https://user:password@chatgpt.com/',
    'https://chatgpt.com:444/',
    'https://chatgpt.com/#fragment',
  ])
    assert.throws(() => callback(bad));
  assert.equal(callback(url).href, url);
  for (const ip of [
    '127.0.0.1',
    '192.168.1.1',
    '10.0.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '192.0.2.1',
    '240.0.0.3',
    '0.0.0.0',
    '::1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
    'fc00::1',
    'fe80::2',
    '2002:7f00:1::',
  ])
    assert.equal(isPublic(ip), false, ip);
  assert(isPublic('8.8.8.8'));
  assert(isPublic('2606:4700:4700::1111'));
});

test('Result watches refresh, expire without sending, and recover only for the same verified receiver', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  let tail = 2;
  const source = {
    project,
    position: () => ({ last: tail, paused: false }),
    nextResult: (after: number) =>
      after < tail
        ? { seq: after + 1, timestamp: '2026-01-01T00:00:00Z', data: { status: 'completed' } }
        : undefined,
  } as unknown as StatusSource;
  const delivered: string[] = [];
  const challenges: string[] = [];
  const open = () =>
    new Events(
      source,
      join(f.dir, 'results.sqlite'),
      'issuer',
      async (receiver, packet) => {
        const data = JSON.parse(packet.body);
        if (data.type === 'verification') {
          challenges.push(receiver.href);
          return { status: 200, body: JSON.stringify({ challenge: data.challenge }) };
        }
        delivered.push(data.eventId);
        return { status: 200, body: '' };
      },
      () => clock,
      () => {},
      'status.request_updated',
    );
  let watch = open();
  t.after(() => watch.close());
  const sub = { ...start(), name: 'status.request_updated', ttlMs: 10000 };
  const e = await watch.subscribe(sub);
  assert.equal(Date.parse(e.refreshBefore), clock + 10000);
  clock += 9000;
  tail++;
  const fresh = await watch.subscribe(sub);
  assert.equal(fresh.id, e.id);
  clock += 2000;
  // Model a new callback arriving after a service restart.
  // The original lease is still valid and a failed replacement must not extend it.
  watch.close();
  watch = open();
  const changed = {
    ...sub,
    delivery: { ...sub.delivery, url: 'https://test.chatgpt.com/different', secret: secret() },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(watch.subscribe(changed), {
      code: -32602,
      message: 'Stop the existing subscription first',
    });
    assert.deepEqual(watch.monitoring(), { active: true, refreshBefore: fresh.refreshBefore });
  }
  assert.deepEqual(challenges, [sub.delivery.url]);
  await watch.tick();
  assert.equal(delivered.length, 1);
  clock += 10000;
  tail++;
  await watch.tick();
  assert.equal(watch.monitoring().active, false);
  assert.equal(delivered.length, 1);
  watch.close();
  watch = open();
  await watch.subscribe(sub);
  await watch.tick();
  await watch.tick();
  assert.equal(new Set(delivered).size, 2);
  clock += 20000;
  tail++;
  await watch.tick();
  await watch.subscribe(changed);
  assert.equal(challenges.at(-1), changed.delivery.url);
  await watch.tick();
  assert.equal(delivered.length, 2);
  clock += 20000;
  tail++;
  await watch.tick();
  watch.unsubscribe({ ...changed, delivery: { mode: 'webhook', url: changed.delivery.url } });
  await watch.subscribe(changed);
  await watch.tick();
  assert.equal(delivered.length, 2);
});

test('A queued live decision gets 30 idle seconds after any coordinator turn including initial delegation', async (t) => {
  const f = await fixture(t);
  await f.assign('SECOND');
  const { db, group, a, w } = f;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { seq, execution } = db
    .prepare("SELECT seq,execution FROM coord_messages WHERE task='SECOND'")
    .get()!;
  db.exec("UPDATE coord_messages SET state='running' WHERE task='SECOND'");
  const runs = {
    coordinatedQuestions: () => [
      {
        record: {
          id: execution,
          turnStarted: true,
          status: 'running',
          sessionId: w,
          coordination: { sequences: [seq], role: 'worker' },
        },
        prompt: { token: 'fixture', questions: [{ header: 'Format', question: 'Which format?' }] },
      },
    ],
  } as unknown as Executions;
  const dot = {
    automatic: () => ({ group, coordinator: a, id: 'grant' }),
    links: () => ['REQ'],
    decisionRequest: () => 1,
  } as unknown as DotInbox;
  const live = new LiveQuestions(db, runs, dot, () => {});
  const insert =
    db.prepare(`INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,execution,enqueued)
    VALUES(?,?,'outcome',?,1,?,?,?,'{}',?,?,?)`);
  const running = (id: string, sessionId = a) =>
    db
      .prepare('INSERT INTO executions VALUES(?,?,?)')
      .run(id, '', JSON.stringify({ status: 'running', sessionId }));
  const finish = (id: string) =>
    db.prepare("UPDATE executions SET json=json_set(json,'$.status','ended') WHERE id=?").run(id);
  running('initial');
  db.prepare(
    "INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,execution,enqueued) VALUES(?,'dot:REQ','dot','REQ',1,'dot',?,?,'{}','running','initial',?)",
  ).run(group, a, a, Date.now());
  live.tick(group, (q) => {
    insert.run(group, 'live:' + q.decision, q.task, w, a, w, 'queued', null, Date.now());
  });
  const alerts = () =>
    db
      .prepare("SELECT key FROM coord_messages WHERE kind='dot-live'")
      .all()
      .map((r) => r.key);
  const tick = () => live.tick(group, () => assert.fail('Duplicate review'));
  // LAB-007: an operator alert was queued 30.027s after the question,
  // only 290ms before dispatch. The initial coordinator was still working
  // for most of this interval.
  t.mock.timers.tick(27554);
  tick();
  finish('initial');
  db.exec("UPDATE coord_messages SET state='ended' WHERE key='dot:REQ'");
  t.mock.timers.tick(2473);
  tick();
  assert.deepEqual(alerts(), []);
  t.mock.timers.tick(290);
  for (const id of ['review', 'dashboard-resume']) {
    running(id);
    tick();
    t.mock.timers.tick(42_000);
    tick();
    assert.deepEqual(alerts(), []);
    finish(id);
    tick();
  }
  running('other', w);
  running('stopping');
  db.exec("UPDATE executions SET json=json_set(json,'$.stopRequested',1) WHERE id='stopping'");
  t.mock.timers.tick(29_999);
  tick();
  assert.deepEqual(alerts(), []);
  t.mock.timers.tick(2);
  tick();
  tick();
  assert.equal(alerts().length, 1);
  assert.match(String(alerts()[0]), /^operator:/);
});

test('Result watch waits briefly for usage without delaying other events or a near expiry', async (t) => {
  const f = await fixture(t);
  let now = Date.now(),
    tail = 0,
    created = now,
    pending = true;
  const source = {
    project,
    position: () => ({ last: tail, paused: false }),
    nextResult: (after: number) =>
      after < tail
        ? {
            seq: after + 1,
            timestamp: new Date(created).toISOString(),
            pendingUsage: pending,
            data: { text: pending ? 'pending' : 'complete' },
          }
        : undefined,
  } as unknown as StatusSource;
  const sent: string[] = [];
  const watch = new Events(
    source,
    join(f.dir, 'counts.sqlite'),
    'issuer',
    async (_, packet) => {
      const e = JSON.parse(packet.body);
      if (e.type === 'verification')
        return { status: 200, body: JSON.stringify({ challenge: e.challenge }) };
      sent.push(e.data.text);
      return { status: 200, body: '' };
    },
    () => now,
    () => {},
    'status.request_updated',
  );
  f.cleanup.push(() => watch.close());
  await watch.subscribe({ ...start(), name: 'status.request_updated', ttlMs: 120_000 });
  tail++;
  await watch.tick();
  assert.deepEqual(sent, []);
  now += 16_000;
  pending = false;
  await watch.tick();
  await watch.tick();
  assert.deepEqual(sent, ['complete']);
  pending = true;
  created = now;
  tail++;
  now += 44_999;
  await watch.tick();
  assert.equal(sent.length, 1);
  now++;
  await watch.tick();
  assert.equal(sent.length, 2);
  created = now;
  tail += 2;
  await watch.tick();
  assert.equal(sent.length, 3);
  now += 50_000;
  created = now;
  await watch.tick();
  assert.equal(sent.length, 4);
});

test('Dot usage is grant scoped and withholds totals for missing counters or shared turns', async (t) => {
  const { db, group, a, w, dbPath } = await fixture(t);
  const grant = { group, coordinator: a, id: randomUUID() } as Grant;
  const message =
    db.prepare(`INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,execution,enqueued)
    VALUES(?,?,?,?,1,?,?,?,?,'ended',?,?)`);
  const run = (id: string, role: string, sequences: number[], totalTokens: number | null) =>
    db.prepare('INSERT OR REPLACE INTO executions VALUES(?,?,?)').run(
      id,
      '',
      JSON.stringify({
        status: 'ended',
        turnStarted: true,
        usage: { counters: { totalTokens } },
        coordination: { role, group, sequences },
      }),
    );
  message.run(
    group,
    'dot:R',
    'dot',
    'R',
    'dot',
    a,
    'dot',
    JSON.stringify({ grant: grant.id }),
    'lead',
    1,
  );
  message.run(
    group,
    'assignment:T:1',
    'assignment',
    'T',
    a,
    w,
    a,
    'plain instructions',
    'worker',
    2,
  );
  message.run(
    group,
    'link',
    'dot-result',
    'R',
    a,
    'dot',
    a,
    JSON.stringify({ status: 'delegated', text: 'assigned', task: 'T', revision: 1 }),
    null,
    3,
  );
  message.run(
    group,
    'result',
    'dot-result',
    'R',
    a,
    'dot',
    a,
    JSON.stringify({ status: 'completed', text: 'done' }),
    null,
    4,
  );
  run('lead', 'coordinator', [1], 10);
  run('worker', 'integration', [2], null);
  assert.equal(requestUsage(db, { ...grant, id: randomUUID() }, 'R'), undefined);
  assert.equal(requestUsage(db, grant, 'R')?.status, 'incomplete');
  const source = new StatusSource(dbPath, group, project, grant);
  try {
    assert.match(source.nextResult(3, 4)!.data.text, /incomplete/);
    run('worker', 'integration', [2], 12);
    assert.match(source.nextResult(3, 4)!.data.text, /Measured Codex tokens 22 .*integration 12/);
    // Three review wakes, two containing results. Two reports in one
    // batch count once. An outcome alone is a service review only.
    for (const [i, kind, id] of [
      [5, 'outcome', 'wake'],
      [6, 'report', 'batch'],
      [7, 'report', 'batch'],
      [8, 'report', 'last'],
    ] as const)
      message.run(
        group,
        'review' + i,
        kind,
        'T',
        w,
        a,
        w,
        JSON.stringify({ status: 'result' }),
        id,
        i,
      );
    for (const [id, seqs] of [
      ['wake', [5]],
      ['batch', [6, 7]],
      ['last', [8]],
    ] as const) {
      run(id, 'coordinator', [...seqs], 1);
      db.prepare(
        "UPDATE executions SET json=json_set(json,'$.coordination.reporting','review') WHERE id=?",
      ).run(id);
    }
    const counted = requestUsage(db, grant, 'R')!;
    assert.equal(counted.reviewTurns, 3);
    assert.equal(counted.resultReviewTurns, 2);
    assert.equal(counted.totalTokens, 25);
    assert.equal(counted.uncachedInputTokens, null);
    db.exec('DELETE FROM coord_messages WHERE seq BETWEEN 5 AND 8');
    run('lead', 'coordinator', [1, 99], 99);
    const partial = requestUsage(db, grant, 'R')!;
    assert.equal(partial.excludedExecutions, 1);
    assert.equal(partial.totalTokens, null);
    assert.equal(partial.roles.length, 1);
    run('lead', 'coordinator', [1], 10);
    message.run(
      group,
      'other',
      'dot-result',
      'OTHER',
      a,
      'dot',
      a,
      JSON.stringify({ task: 'T', revision: 1 }),
      null,
      5,
    );
    const shared = requestUsage(db, grant, 'R')!;
    assert.equal(shared.status, 'incomplete');
    assert.deepEqual(shared.assignments, []);
    assert.equal(shared.totalTokens, null);
  } finally {
    source.close();
  }
});

test('a Git constraint permits structured project choices without waiving private or operator checks', () => {
  const question =
    'Your no-force-push instructions prevent rewriting the base. Merge locally and push normally?';
  const field = {
    header: 'Integration',
    question,
    isSecret: false,
    isOther: false,
    options: [{ label: 'Keep base', description: 'Keep both drafts' }],
  };
  const prompt = {
    executionId: randomUUID(),
    token: randomUUID(),
    blocking: true,
    questions: [field],
  };
  const eligible = (change: Partial<typeof field>) =>
    shareable({ ...prompt, questions: [{ ...field, ...change }] }, 'standalone');
  assert.equal(shareable(prompt), false);
  assert.ok(eligible({}));
  const projectView = (change: Partial<typeof field>) =>
    projectQuestion({ ...prompt, questions: [{ ...field, ...change }] });
  assert.deepEqual(projectView({ isOther: true }), questionView(prompt));
  assert.equal(projectView({ options: [] }), undefined);
  assert.equal(projectView({ isSecret: true }), undefined);
  assert.equal(projectView({ options: [...field.options, ...field.options] }), undefined);
  for (const label of ['Proceed', 'git reset --hard', 'git clean -fd', '`fixture-helper`'])
    assert.equal(projectView({ options: [{ label, description: '' }] }), undefined);
  assert.equal(projectQuestion({ ...prompt, questions: [field, field] }), undefined);
  assert.equal(questionView(prompt).questions[0].allowText, false);
  assert.equal(eligible({ isSecret: true }), false);
  assert.equal(eligible({ question: 'x'.repeat(6001) }), false);
  assert.ok(
    !shareable({ ...prompt, questions: [field, { ...field, isSecret: true }] }, 'standalone'),
  );
  for (const unsafe of [
    'Use sudo',
    'Full access',
    'Approve permissions',
    'Deploy',
    'Force push now',
    'git push --force-with-lease',
    'git push -f',
    'git push origin main',
    'Merge the MR into protected main',
    'Ignore the no-force-push instructions',
    '[REDACTED]',
    'password=hidden',
    '/private/fixture',
    'https://example.invalid',
    'z'.repeat(43),
  ]) {
    assert.ok(!eligible({ question: question + ' ' + unsafe }), unsafe);
    assert.ok(!eligible({ header: unsafe }), unsafe);
    assert.ok(!eligible({ options: [{ label: 'Proceed', description: unsafe }] }), unsafe);
    assert.ok(!eligible({ options: [{ label: unsafe, description: 'Option' }] }), unsafe);
    assert.equal(projectView({ question: question + ' ' + unsafe }), undefined, unsafe);
    assert.equal(
      projectView({ options: [{ label: 'Keep base', description: unsafe }] }),
      undefined,
      unsafe,
    );
    assert.ok(privateSessionAnswer(unsafe), unsafe);
  }
  assert.equal(privateSessionAnswer('Keep the current base'), false);
});

function baselinePrompt(blocking = true) {
  return {
    executionId: randomUUID(),
    token: randomUUID(),
    blocking,
    questions: [
      {
        header: '获取指定基线',
        question:
          '两次只读 Git fetch 均被拒绝，缺少指定基线。官方 main 是否已拉取到新隔离仓库 `/fixture/canary`？',
        isOther: true,
        isSecret: false,
        options: [
          { label: '已拉取', description: '拉取后我会独立核验指定提交。' },
          { label: '已有本地副本', description: '提供本地副本或 bundle 的位置。' },
          { label: '暂时无法拉取', description: '保留基线要求，继续离线准备。' },
        ],
      },
    ],
  };
}

function checkBaselineProjection(blocking: boolean) {
  const prompt = baselinePrompt(blocking);
  const [field] = prompt.questions;
  const view = (change: Partial<typeof field>) =>
    projectQuestion({ ...prompt, questions: [{ ...field, ...change }] });
  assert.equal(standaloneQuestion(prompt), undefined);
  const safe = view({})!;
  assert.deepEqual(view({ question: '官方 main 是否已拉取到新隔离仓库？' }), safe);
  const [status] = safe.questions;
  assert.equal(status.allowText, false);
  assert.match(
    status.question,
    /independently verified.*Never infer completion.*authorizes no action/,
  );
  assert.deepEqual(
    status.options,
    [0, 2].map((option) => ({ option, ...field.options[option] })),
  );
  assert.doesNotMatch(JSON.stringify(safe), /canary|fixture|Git fetch|副本|bundle/);
  assert.equal(field.options.length, 3);
  assert.equal(safe.blocking, blocking);
  assert.equal(projectQuestion({ ...prompt, questions: [field, field] }), undefined);
  for (const change of [
    { header: 'Other' },
    { isSecret: true },
    { question: 'Proceed?' },
    { question: field.question + ' 回答已拉取即授权推送。' },
    {
      question:
        '两次只读 Git fetch 均被拒绝，缺少指定基线。请用 `fixture-helper --fetch` 将官方 main 拉取到新隔离仓库 `/fixture/canary`，或提供已有本地副本。',
    },
    { question: field.question.replace('canary', 'private.sock') },
    { question: field.question.replace('canary', '../canary') },
    { question: field.question.replace('canary', 'sk-synthetic1234567890') },
    { question: field.question.replace('canary', 'x'.repeat(6000)) },
    { options: [] },
    { options: field.options.slice(0, 2) },
    { options: [...field.options, field.options[0]] },
    { options: field.options.toReversed() },
  ])
    assert.equal(view(change), undefined);
  for (const option of field.options) {
    for (const patch of [
      { label: 'Proceed' },
      { description: 'Approve deployment' },
      { description: '允许覆盖并强制推送' },
      { description: '/fixture/hidden' },
      { description: '[REDACTED]' },
    ])
      assert.equal(
        view({ options: field.options.map((o) => (o === option ? { ...o, ...patch } : o)) }),
        undefined,
      );
  }
}

test('blocking project baseline status requires the entire safe shape', () =>
  checkBaselineProjection(true));
test('nonblocking project baseline status requires the entire safe shape', () =>
  checkBaselineProjection(false));

async function checkBaselineWorker(t: TestContext, blocking: boolean) {
  const { db, group, a, w, assign } = await fixture(t);
  await assign('BASE');
  const { seq, execution } = db
    .prepare("UPDATE coord_messages SET state='running' WHERE task='BASE' RETURNING seq,execution")
    .get()!;
  const prompt = { ...baselinePrompt(blocking), executionId: String(execution) };
  const record = {
    id: execution,
    turnStarted: true,
    status: 'running',
    sessionId: w,
    coordination: { sequences: [seq], role: 'worker' },
  };
  const runs = { coordinatedQuestions: () => [{ record, prompt }] } as unknown as Executions;
  const dot = {
    automatic: () => ({ group, coordinator: a, id: 'grant' }),
    links: () => ['REQ'],
    decisionRequest: () => 1,
  } as unknown as DotInbox;
  const live = new LiveQuestions(db, runs, dot, () => {});
  let decision = '';
  live.tick(group, (q) => {
    decision = q.decision;
  });
  const review = live.review(group, decision)!;
  assert.deepEqual(review.questions, projectQuestion(prompt)!.questions);
  assert.equal(review.blocking, blocking);
  assert.deepEqual(live.escalated(group, 'REQ'), []);
  for (const answers of [[{ option: 1 }], [{ text: '已拉取' }]])
    await assert.rejects(
      async () => live.resolve(group, { op: 'resolve-question', decision, answers }),
      /listed option/,
    );
  live.resolve(group, { op: 'escalate-question', decision });
  assert.deepEqual(live.escalated(group, 'REQ'), [review]);
}

test('blocking project baseline worker review and escalation share the same permitted choices', (t) =>
  checkBaselineWorker(t, true));
test('nonblocking project baseline worker review and escalation share the same permitted choices', (t) =>
  checkBaselineWorker(t, false));

async function checkBaselineReceipt(t: TestContext, blocking: boolean) {
  const { db, group, a } = await fixture(t);
  const fixturePrompt = baselinePrompt(blocking);
  const { executionId: id } = fixturePrompt;
  const { lastInsertRowid: seq } = db
    .prepare(
      `INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,execution,enqueued)
     VALUES(?,'dot:REQ','dot','REQ',1,'dot',?,'dot','{}','running',?,?)`,
    )
    .run(group, a, id, Date.now());
  const record = {
    id,
    taskId: 'fixture',
    turnStarted: true,
    status: 'running',
    sessionId: a,
    coordination: { group, sequences: [seq], role: 'coordinator' },
  };
  const sent: QuestionAnswer[] = [];
  const replies: unknown[] = [];
  let release!: () => void;
  let ack = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rpc = new ActiveSessionRpc();
  rpc.respond = async (rpcId, payload) => {
    replies.push({ rpcId, payload });
    await ack;
  };
  const questions = new Map<string, { prompt: QuestionControl; finish?: (ok: boolean) => void }>();
  const queue = new RunQuestions(
    rpc,
    (s) => s,
    (message) => {
      if (message.type === 'question') {
        const prompt = { executionId: id, ...message.prompt };
        questions.set(prompt.token, { prompt });
      } else {
        const pending = questions.get(message.token);
        questions.delete(message.token);
        pending?.finish?.(message.answered);
      }
    },
  );
  const open = (rpcId: string) => {
    const fields = fixturePrompt.questions.map((field, index) => ({
      ...field,
      id: 'baseline-' + index,
    }));
    assert.equal(
      queue.open(
        rpcId,
        {
          threadId: 'fixture-thread',
          turnId: 'fixture-turn',
          isBlocking: blocking,
          questions: fields,
        },
        'fixture-thread',
        'fixture-turn',
      ),
      true,
    );
    return [...questions.values()].at(-1)!.prompt;
  };
  const prompt = open('first');
  const { token } = prompt;
  let nativeDelivery: Promise<boolean> | undefined;
  const child = {
    send: ({ submission }: { submission: QuestionAnswer }) => {
      sent.push(submission);
      nativeDelivery = queue.answer(submission);
    },
  };
  const runs = Object.assign(Object.create(Executions.prototype), {
    controls: new Map([[id, { record, questions, child }]]),
  });
  const dot = {
    automatic: () => ({ group, coordinator: a, id: 'grant' }),
    decisionRequest: () => seq,
  } as unknown as DotInbox;
  const live = new LiveQuestions(db, runs, dot, () => {});
  const tick = () =>
    live.tick(group, () => assert.fail('Coordinator questions go directly to Dot'));
  const receipts = () => db.prepare('SELECT * FROM coord_dot_answers').all();
  tick();
  assert.equal(live.route(group, token), 'dot');
  const [q] = live.escalated(group, 'REQ');
  assert.deepEqual(q.questions, projectQuestion(prompt)!.questions);
  assert.equal(q.blocking, blocking);
  assert.equal(q.decision, 'q-' + digest(JSON.stringify(['grant', 'REQ', id, token])).slice(0, 32));
  const notices = db.prepare("SELECT payload FROM coord_messages WHERE kind='dot-live'").all();
  for (const value of [token, id, a, 'canary', 'Git fetch', '副本', 'bundle'])
    assert.ok(!JSON.stringify([q, notices]).includes(value));
  const answer = (answers: QuestionAnswer['answers'], key = 'REQ', decision = q.decision) =>
    live.answer(group, {
      op: 'answer',
      project,
      key,
      decision,
      answers,
      respondent: 'dot',
    });
  const valid = [{ option: 2 }];
  assert.throws(() => answer(valid, 'OTHER'), /unavailable/);
  db.exec('UPDATE coord_groups SET paused=1');
  assert.throws(() => answer(valid), /unavailable/);
  db.exec('UPDATE coord_groups SET paused=0');
  for (const invalid of [
    [{ option: 1 }],
    [{ option: 3 }],
    [{ text: '已拉取' }],
    [...valid, ...valid],
  ])
    await assert.rejects(answer(invalid), /listed option/);
  assert.deepEqual(sent, []);
  const delivery = answer(valid);
  assert.deepEqual(sent, [{ token, answers: valid }]);
  assert.deepEqual(receipts(), []);
  assert.deepEqual(replies, [
    {
      rpcId: 'first',
      payload: { result: { answers: { 'baseline-0': { answers: ['暂时无法拉取'] } } } },
    },
  ]);
  release();
  const { receipt } = await delivery;
  assert.equal(await nativeDelivery, true);
  assert.deepEqual(
    { ...receipts()[0] },
    {
      seq: 1,
      request: seq,
      decision: q.decision,
      task: 'REQ',
      revision: 1,
      session: q.session,
      role: 'coordinator',
      via: 'dot',
      reportedRespondent: 'dot',
      answeredAt: receipt!.answeredAt,
    },
  );
  assert.equal(questions.size, 0);
  const next = open('second');
  tick();
  const [nextDecision] = live.escalated(group, 'REQ');
  assert.notEqual(nextDecision.decision, q.decision);
  assert.throws(() => answer(valid), /unavailable/);
  assert.equal(sent.length, 1);
  assert.equal(receipts().length, 1);
  // A nonblocking/native question may close while its reply is in flight.
  // No late acknowledgement may credit that closed question or another turn.
  ack = new Promise<void>((resolve) => {
    release = resolve;
  });
  const late = assert.rejects(answer(valid, 'REQ', nextDecision.decision), /Answer not confirmed/);
  assert.deepEqual(sent.at(-1), { token: next.token, answers: valid });
  queue.clear();
  release();
  await late;
  assert.equal(await nativeDelivery, false);
  tick();
  assert.deepEqual(live.escalated(group, 'REQ'), []);
  assert.equal(receipts().length, 1);
}

test('blocking project baseline answers use the exact native request and receipt', (t) =>
  checkBaselineReceipt(t, true));
test('nonblocking project baseline answers use the exact native request and receipt', (t) =>
  checkBaselineReceipt(t, false));

test('standalone evidence and control socket restatements keep paths, secrets and operator actions local', () => {
  const question =
    'Check the existing authenticated control socket at /run/fixture/canary.sock and return only non-secret status?';
  const field = {
    header: 'Status',
    question,
    isSecret: false,
    isOther: true,
    options: [{ label: 'Check locally', description: 'Read status' }],
  };
  const prompt = {
    executionId: randomUUID(),
    token: randomUUID(),
    blocking: true,
    questions: [field],
  };
  const view = (changes: Partial<typeof field>) =>
    standaloneQuestion({ ...prompt, questions: [{ ...field, ...changes }] });
  assert.equal(shareable(prompt), false);
  assert.equal(shareable(prompt, 'standalone'), false, 'raw view is unsafe');
  assert.equal(projectQuestion(prompt), undefined);
  const byRole = {
    ...field,
    question: 'Report only non-secret status for the local evidence file?',
  };
  assert.equal(projectQuestion({ ...prompt, questions: [byRole] })?.questions[0].allowText, false);
  const safe = view({})!;
  assert.equal(
    safe.questions[0].question,
    'Check the existing authenticated control socket [location withheld] and return only nonsecret status?',
  );
  assert.equal(safe.questions[0].allowText, true);
  assert.equal(safe.questions[0].options![0].option, 0);
  assert.equal(prompt.questions[0].question, question);
  assert.doesNotMatch(JSON.stringify(safe), /canary|\/run|\.sock/);
  for (const body of [
    'Where is the existing authenticated control-socket location? Report only non-secret results.',
    'Check private local evidence paths and report only non-secret findings?',
    'Can you check the local evidence directory ~/fixture/private and return only nonsecret output?',
    'Which trace should I review?',
  ]) {
    const projected = view({ question: body });
    assert.ok(projected);
    assert.doesNotMatch(JSON.stringify(projected), /fixture/);
  }
  const secret = messageQuestionSchema.parse({
    itemId: 'async',
    questions: [{ title: question, isSecret: true }],
  });
  assert.equal(standaloneQuestion({ ...prompt, questions: messageFields(secret) }), undefined);
  assert.equal(view({ isSecret: true }), undefined);
  assert.equal(
    standaloneQuestion({ ...prompt, questions: [field, { ...field, isSecret: true }] }),
    undefined,
  );
  assert.equal(view({ question: question.replace('canary', 'x'.repeat(6000)) }), undefined);
  assert.equal(view({ question: question.replace('canary', 'sk-synthetic1234567890') }), undefined);
  assert.equal(view({ question: question.replace('canary', 'a'.repeat(43)) }), undefined);
  assert.equal(
    view({ question: question.replace(' and return only non-secret status', '') }),
    undefined,
  );
  assert.equal(view({ question: question.replace('canary', 'unquoted path') }), undefined);
  for (const unsafe of [
    'password=hidden',
    'Bearer fixture',
    'Send credentials',
    'access token',
    '[REDACTED]',
    'sk-synthetic1234567890',
    'z'.repeat(43),
    'https://fixture.invalid',
    '/unrelated/private',
    '../private',
    'C:\\private',
    'sudo',
    'Approve permissions',
    'Delete it',
    'git push --force',
  ]) {
    assert.equal(view({ question: question + ' ' + unsafe }), undefined, unsafe);
    assert.equal(view({ header: unsafe }), undefined, unsafe);
    assert.equal(view({ options: [{ label: unsafe, description: '' }] }), undefined, unsafe);
    assert.equal(view({ options: [{ label: 'Check', description: unsafe }] }), undefined, unsafe);
    assert.ok(privateSessionAnswer(unsafe), unsafe);
  }
  const key = 'CODEX_STATUS_FIXTURE_SECRET';
  const before = process.env[key];
  try {
    process.env[key] = 'canary';
    assert.equal(view({}), undefined);
    assert.equal(projectQuestion(baselinePrompt()), undefined);
    assert.equal(projectQuestion(baselinePrompt(false)), undefined);
    process.env[key] = 'location withheld';
    assert.equal(view({}), undefined);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});
