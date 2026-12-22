import { SignJWT } from 'jose';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import type { TaskEvent } from '../src/shared/events.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';

const created = {
  kind: 'created',
  title: 'Fixture',
  objective: 'Deliver',
  machine: 'pc',
  project: 'isolated',
  demo: false,
} as const;
const config = { url: 'http://127.0.0.1:4310', id: 'local', token: 't'.repeat(32), machine: 'pc' };
async function server() {
  const { app, store } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: 'p'.repeat(32),
    sessionSecret: 's'.repeat(32),
    collectors: { local: config.token },
  });
  const transport: typeof fetch = async (url, init) => {
    const res = await app.inject({
      method: 'POST',
      url: new URL(String(url)).pathname,
      headers: init!.headers as Record<string, string>,
      payload: String(init!.body),
    });
    return new Response(res.body, {
      status: res.statusCode,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { app, store, transport };
}

test('a rejected mixed batch rolls back, then unrelated tasks pass even behind 50 conflicting events', async (t) => {
  const { app, store, transport } = await server();
  const spool = new Spool(':memory:');
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const healthy = spool.start(created);
  const bad = spool.start(created);
  const original = spool.batch()[1];
  store.ingest(config.id, [{ ...original, id: randomUUID() }]);
  for (let i = 0; i < 55; i++) spool.enqueue(bad, { kind: 'progress', text: 'Pending ' + i });
  const tail = spool.start(created);
  const delivery = new Delivery(spool, config, transport);
  const attempts = [];
  for (let i = 0; i < 2; i++) {
    attempts.push(await delivery.flush().catch((err: Error) => err.message));
    if (i === 0) {
      assert.equal(store.task(healthy), null);
      assert.equal(spool.stats().queued, 58);
    }
  }
  assert.deepEqual(attempts, [0, 2]);
  assert.equal(store.task(healthy)?.lastSeq, 1);
  assert.equal(store.task(tail)?.lastSeq, 1);
  assert.equal(spool.stats().queued, 56);
  assert.equal(spool.batch().length, 0);
});
function disk(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'spool.sqlite');
}
const identity = (e: TaskEvent, batchId: string) =>
  ({
    version: 1,
    code: 'event-identity',
    batchId,
    taskId: e.taskId,
    eventId: e.id,
    seq: e.seq,
  }) as const;
const sent = (init?: RequestInit): { batchId: string; events: TaskEvent[] } =>
  JSON.parse(String(init?.body));
const reject: typeof fetch = async (_, init) => {
  const { batchId, events } = sent(init);
  return Response.json({ rejection: identity(events[0], batchId) }, { status: 409 });
};

test('ownership, reused event ID, changed payload and second creation identify only the offending event', async (t) => {
  const { app, store, transport } = await server();
  t.after(() => app.close());
  for (const kind of ['owner', 'reuse', 'changed', 'created']) {
    const s = new Spool(':memory:');
    t.after(() => s.close());
    const bad = s.start(created);
    const [event] = s.batch();
    const baseline =
      kind === 'reuse'
        ? { ...event, taskId: randomUUID() }
        : kind === 'changed'
          ? { ...event, data: { ...created, title: 'Previous' } }
          : event;
    store.ingest(kind === 'owner' ? 'other' : config.id, [baseline]);
    if (kind === 'created') {
      s.ack([event.id]);
      s.enqueue(bad, created);
    }
    const [expected] = s.batch();
    const other = s.start(created);
    const delivery = new Delivery(s, config, transport);
    await delivery.flush();
    const [hold] = s.holds(config.id);
    assert.deepEqual(hold, {
      ...identity(expected, hold.batchId),
      code:
        kind === 'owner' ? 'task-owner' : kind === 'created' ? 'task-created' : 'event-identity',
      retrying: false,
    });
    assert.equal(store.task(other), null);
    assert.equal(await delivery.flush(), 1);
    assert.equal(store.task(other)?.lastSeq, 1);
    assert.equal(s.stats().queued, 1);
  }
});

test('legacy 409, malformed, stale or unrelated rejection, clock skew, missing creation, transient errors and partial ACK never hold or drop', async (t) => {
  const { app, store, transport } = await server();
  const spool = new Spool(':memory:');
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const first = spool.start(created);
  const second = spool.start(created);
  const batch = spool.batch();
  for (const status of [400, 401, 403, 409, 413, 429, 500, 503]) {
    const deliver = new Delivery(spool, config, async (_, init) => {
      const { batchId } = sent(init);
      return Response.json(
        status === 409
          ? { error: 'Event identity conflict' }
          : { rejection: identity(batch[0], batchId) },
        { status },
      );
    });
    await assert.rejects(deliver.flush(), /Backend HTTP/);
  }
  for (const change of [
    { code: 'other' },
    { version: 2 },
    { seq: 2 },
    { eventId: batch[1].id },
    { taskId: second },
    { batchId: randomUUID() },
    { taskId: randomUUID() },
    { seq: '1' },
  ]) {
    await assert.rejects(
      new Delivery(spool, config, async (_, init) =>
        Response.json(
          { rejection: { ...identity(batch[0], sent(init).batchId), ...change } },
          { status: 409 },
        ),
      ).flush(),
    );
  }
  for (const response of [
    new Response('not json', { status: 409 }),
    Response.json({ acknowledged: [batch[0].id, batch[0].id] }),
    Response.json({ acknowledged: [batch[1].id] }),
  ])
    await assert.rejects(new Delivery(spool, config, async () => response).flush());
  store.db.exec(
    "CREATE TRIGGER blocked BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'Event identity conflict'); END;",
  );
  const d = new Delivery(spool, config, transport);
  await assert.rejects(d.flush(), /HTTP 500/);
  store.db.exec('DROP TRIGGER blocked');
  assert.deepEqual(spool.batch(), batch);
  assert.deepEqual(spool.holds(config.id), []);
  const old: typeof fetch = async (_, init) =>
    Response.json({
      acknowledged: sent(init)
        .events.map((e) => e.id)
        .reverse(),
      accepted: 0,
    });
  assert.equal(await new Delivery(spool, config, old).flush(), 2);
  spool.enqueue(first, { kind: 'progress', text: 'No creation' });
  await assert.rejects(d.flush(), /HTTP 409/);
  store.ingest(config.id, batch);
  spool.enqueue(second, { kind: 'started' }, new Date(Date.now() + 3600000).toISOString());
  await assert.rejects(d.flush(), /HTTP 400/);
  assert.equal(spool.stats().held, 0);
  assert.equal(spool.stats().queued, 2);
});

test('durable hold and explicit retry preserve the entire task in order across retries, crashes and lost ACKs', async (t) => {
  const path = disk(t);
  const { app, store, transport } = await server();
  let spool = new Spool(path);
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const id = spool.start(created);
  for (let i = 0; i < 56; i++) spool.enqueue(id, { kind: 'progress', text: String(i) });
  const all = () =>
    spool.db
      .prepare('SELECT json FROM queue ORDER BY n')
      .all()
      .map((r) => JSON.parse(String(r.json)) as TaskEvent);
  const saved = all();
  const hold = () => spool.holds(config.id)[0];
  await new Delivery(spool, config, reject).flush();
  const incident = hold();
  spool.ack([saved[0].id]);
  spool.close();
  spool = new Spool(path);
  assert.deepEqual(hold(), incident);
  assert.equal(await new Delivery(spool, config, transport).flush(), 0);
  assert.deepEqual(all(), saved);
  assert.equal(spool.retry('other', id, incident.batchId), false);
  assert.equal(spool.retry(config.id, randomUUID(), incident.batchId), false);
  assert.equal(spool.retry(config.id, id, incident.batchId), true);
  assert.equal(spool.retry(config.id, id, incident.batchId), false);
  await new Delivery(spool, config, reject).flush();
  assert.notEqual(hold().batchId, incident.batchId);
  assert.equal(spool.retry(config.id, id, incident.batchId), false);
  assert.equal(spool.retry(config.id, id, hold().batchId), true);
  spool.close();
  spool = new Spool(path);
  assert.ok(hold().retrying);
  await assert.rejects(
    new Delivery(spool, config, async (url, init) => {
      assert.deepEqual(sent(init).events, saved.slice(0, 50));
      await transport(url, init);
      throw new Error('lost receipt');
    }).flush(),
    /lost receipt/,
  );
  assert.equal(store.task(id)?.lastSeq, 50);
  assert.deepEqual(all(), saved);
  const d = new Delivery(spool, config, transport);
  assert.equal(await d.flush(), 50);
  assert.ok(hold().retrying);
  assert.equal(spool.stats().held, 1);
  assert.deepEqual(spool.batch(), saved.slice(50));
  assert.equal(await d.flush(), 7);
  assert.equal(store.task(id)?.lastSeq, 57);
  assert.equal(store.timeline(id, 100, 100).events.length, 57);
  assert.deepEqual(spool.holds(config.id), []);
  assert.equal(spool.stats().queued, 0);
  assert.equal(spool.db.prepare('SELECT count(*) n FROM delivery_pins').get()!.n, 0);
});

test('held and in-flight rows survive concurrent pressure, including a lost response; capacity fails atomically', async (t) => {
  const file = disk(t);
  const spool = new Spool(file, 5),
    producer = new Spool(file, 5);
  t.after(() => {
    producer.close();
    spool.close();
  });
  const task = spool.start(created);
  spool.enqueue(task, { kind: 'started' });
  spool.enqueue(task, { kind: 'progress', text: 'Pinned' });
  const original = spool.batch();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const delivery = new Delivery(spool, config, async () => {
    await gate;
    throw Error('network');
  });
  const inflight = delivery.flush();
  assert.equal(await new Delivery(producer, config, reject).flush(), 0);
  producer.enqueue(task, { kind: 'progress', text: 'intermediate' });
  producer.enqueue(task, { kind: 'progress', text: 'newer' });
  producer.enqueue(task, { kind: 'progress', text: 'latest' });
  assert.equal(producer.stats().dropped, 1);
  assert.deepEqual(producer.batch().slice(0, 3), original);
  finish();
  await assert.rejects(inflight, /network/);
  producer.enqueue(task, { kind: 'progress', text: 'still protected' });
  assert.deepEqual(producer.batch().slice(0, 3), original);
  await new Delivery(spool, config, reject).flush();
  const before = producer.stats();
  const seq = producer.db.prepare('SELECT seq FROM runs WHERE id=?').get(task)?.seq;
  assert.equal(before.held, 1);
  assert.equal(before.queued, 5);
  assert.throws(
    () => producer.enqueue(task, { kind: 'run-ended', exitCode: 0, interrupted: false }),
    /capacity/,
  );
  assert.throws(() => producer.start(created), /capacity/);
  assert.deepEqual(producer.stats(), before);
  assert.equal(producer.db.prepare('SELECT seq FROM runs WHERE id=?').get(task)?.seq, seq);
  assert.ok(producer.taskBusy(task));
  assert.equal(producer.db.prepare('SELECT count(*) n FROM runs').get()?.n, 1);
  assert.equal(producer.retry(config.id, task, producer.holds(config.id)[0].batchId), true);
  assert.deepEqual(producer.batch().slice(0, 3), original);
});

test('byte pressure and the 100-task cap include held events, even for returning runs', async (t) => {
  const spool = new Spool(':memory:', 10000, 1000);
  t.after(() => spool.close());
  const id = spool.start(created);
  spool.enqueue(id, { kind: 'started' });
  await new Delivery(spool, config, reject).flush();
  const stats = spool.stats();
  assert.throws(() => spool.enqueue(id, { kind: 'progress', text: 'x'.repeat(600) }), /capacity/);
  assert.deepEqual(spool.stats(), stats);
  const many = new Spool(':memory:');
  t.after(() => many.close());
  const old = many.start(created);
  many.ack(many.batch().map((e) => e.id));
  for (let i = 0; i < 100; i++) many.start(created);
  await new Delivery(many, config, reject).flush();
  assert.throws(() => many.start(created), /100 tasks/);
  assert.throws(() => many.enqueue(old, { kind: 'started' }), /100 tasks/);
  assert.equal(many.stats().queued, 100);
});

test('superseded delivery cannot hold a later attempt or acknowledge its data', async (t) => {
  const spool = new Spool(':memory:');
  t.after(() => spool.close());
  spool.start(created);
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const delayed = new Delivery(spool, config, async (url, init) => {
    await gate;
    return reject(url, init);
  });
  const inflight = delayed.flush();
  spool.db.exec('UPDATE delivery_flight SET expires=0');
  await new Delivery(spool, config, reject).flush();
  const held = spool.holds(config.id);
  finish();
  await assert.rejects(inflight, /superseded/);
  assert.deepEqual(spool.holds(config.id), held);
  assert.equal(spool.stats().queued, 1);
});

test('legacy clients still deduplicate and inconsistent identities within one upload roll back all rows', async (t) => {
  const { app, store, transport } = await server();
  const s = new Spool(':memory:');
  t.after(async () => {
    s.close();
    await app.close();
  });
  s.start(created);
  s.start(created);
  const [a, b] = s.batch();
  const send = (events: TaskEvent[]) =>
    transport(config.url + '/api/ingest/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Collector-Id': config.id,
        Authorization: 'Bearer ' + config.token,
      },
      body: JSON.stringify({ events }),
    });
  for (const bad of [
    { ...b, id: a.id },
    { ...a, id: randomUUID() },
    { ...a, data: { ...created, project: 'changed' } },
  ]) {
    const r = await send([a, bad]);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).rejection, undefined);
    assert.equal(store.revision(), 0);
    assert.equal(store.task(a.taskId), null);
    assert.equal(store.task(b.taskId), null);
  }
  assert.deepEqual(await (await send([a, b, a])).json(), {
    accepted: 2,
    acknowledged: [a.id, b.id, a.id],
  });
  assert.equal((await (await send([b, a])).json()).accepted, 0);
});

test('heartbeat gives counts only; retry requires the local operator, bound spool and exact incident', async (t) => {
  const path = disk(t),
    spool = new Spool(path);
  const viewerPassword = randomUUID(),
    sessionSecret = randomUUID();
  const { app, store } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword,
    sessionSecret,
    collectors: { local: config.token },
    execution: {
      enabled: false,
      collectorId: config.id,
      collectorToken: config.token,
      spoolPath: path,
      machine: config.machine,
      backendUrl: config.url,
    },
  });
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const taskId = spool.start({ ...created, title: 'Private title' });
  await new Delivery(spool, config, reject).flush();
  const [hold] = spool.holds(config.id);
  const url = '/api/delivery-holds';
  const viewer = await new SignJWT({ role: 'viewer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('codex-status')
    .setAudience('viewer')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(sessionSecret));
  const session = (
    await app.inject({ method: 'POST', url: '/api/login', payload: { password: viewerPassword } })
  ).json().session;
  const headers = { authorization: 'Bearer ' + session };
  const payload = { taskId, batchId: hold.batchId };
  const collector = { 'x-collector-id': 'local', authorization: 'Bearer ' + config.token };
  await new Delivery(spool, config, async (url, init) => {
    const r = await app.inject({
      url: new URL(String(url)).pathname,
      method: 'POST',
      headers: init!.headers as Record<string, string>,
      payload: String(init!.body),
    });
    return new Response(r.body, { status: r.statusCode });
  }).heartbeat();
  const snapshot = (
    await app.inject({ url: '/api/snapshot', headers: { authorization: 'Bearer ' + viewer } })
  ).json();
  assert.equal(snapshot.collectors[0].held, 1);
  assert.ok(!JSON.stringify(snapshot).includes(taskId));
  for (const method of ['GET', 'POST'] as const) {
    assert.equal(allowedRemoteRequest(method, url), false);
    for (const [h, code] of [
      [collector, 401],
      [{ authorization: 'Bearer ' + viewer }, 403],
      [{ ...headers, 'x-forwarded-for': '192.0.2.1' }, 403],
    ] as const)
      assert.equal(
        (await app.inject({ method, url, headers: h, ...(method === 'POST' ? { payload } : {}) }))
          .statusCode,
        code,
      );
  }
  const list = await app.inject({ url, headers });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().holds, [hold]);
  assert.ok(!list.body.includes('Private title'));
  const post = (body: object) => app.inject({ url, method: 'POST', headers, payload: body });
  assert.equal((await post({ ...payload, collectorId: 'other' })).statusCode, 400);
  assert.equal((await post({ ...payload, batchId: randomUUID() })).statusCode, 409);
  assert.equal((await post(payload)).statusCode, 200);
  assert.equal((await post(payload)).statusCode, 409);
  assert.equal(store.task(taskId), null);
  assert.equal(spool.batch()[0].id, hold.eventId);
  assert.equal(store.db.prepare('SELECT count(*) n FROM executions').get()?.n, 0);
});

test('a mismatched persisted identity is never sent or used to hold the unrelated payload task', async (t) => {
  const { app, store, transport } = await server();
  const spool = new Spool(':memory:');
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const task = spool.start(created);
  const good = spool.start(created);
  const [original] = spool.batch();
  spool.db
    .prepare("UPDATE queue SET json=json_set(json,'$.taskId',?) WHERE task=?")
    .run(good, task);
  let requests = 0;
  const delivery = new Delivery(spool, config, async (...args) => {
    requests++;
    return transport(...args);
  });
  assert.equal(await delivery.flush(), 0);
  assert.equal(requests, 0);
  assert.equal(await delivery.flush(), 1);
  assert.equal(store.task(good)?.lastSeq, 1);
  const [hold] = spool.holds(config.id);
  assert.equal(hold.taskId, task);
  assert.equal(hold.eventId, original.id);
  spool.db.prepare('UPDATE queue SET json=? WHERE task=?').run(JSON.stringify(original), task);
  assert.ok(spool.retry(config.id, task, hold.batchId));
  assert.deepEqual(spool.batch('other'), []);
  assert.equal(await delivery.flush(), 1);
  assert.equal(store.timeline(task).events[0].id, original.id);
  assert.equal(spool.stats().queued, 0);
});

test('a database fault late in a batch rolls back writes and never creates a hold', async (t) => {
  const { app, store, transport } = await server();
  const spool = new Spool(':memory:');
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const id = spool.start(created);
  spool.enqueue(id, { kind: 'started' });
  store.db.exec(
    "CREATE TRIGGER fail_late BEFORE INSERT ON events WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'conflict'); END",
  );
  const delivery = new Delivery(spool, config, transport);
  await assert.rejects(delivery.flush(), /HTTP 500/);
  assert.equal(store.task(id), null);
  assert.equal(store.revision(), 0);
  assert.equal(spool.stats().held, 0);
  assert.equal(spool.stats().queued, 2);
  store.db.exec('DROP TRIGGER fail_late');
  assert.equal(await delivery.flush(), 2);
});

test('new events for held tasks stay protected, and a second hold does not stop the remaining upload', async (t) => {
  const { app, store, transport } = await server();
  const spool = new Spool(':memory:', 6);
  t.after(async () => {
    spool.close();
    await app.close();
  });
  const one = spool.start(created);
  const two = spool.start(created);
  const good = spool.start(created);
  store.ingest('other', spool.batch().slice(0, 2));
  const send = new Delivery(spool, config, transport);
  assert.equal(await send.flush(), 0);
  assert.equal(await send.flush(), 0);
  assert.equal(spool.stats().held, 2);
  const later = spool.enqueue(one, { kind: 'progress', text: 'still held' });
  spool.enqueue(one, { kind: 'started' });
  spool.enqueue(two, { kind: 'started' });
  assert.throws(() => spool.enqueue(two, { kind: 'progress', text: 'would evict' }), /capacity/);
  assert.equal(spool.stats().dropped, 0);
  assert.equal(await send.flush(), 1);
  assert.equal(store.task(good)?.lastSeq, 1);
  assert.deepEqual(spool.batch(), []);
  const hold = spool.holds(config.id).find((h) => h.taskId === one)!;
  assert.ok(spool.retry(config.id, one, hold.batchId));
  assert.equal(spool.batch()[1].id, later.id);
  assert.deepEqual(
    spool.batch().map((e) => e.seq),
    [1, 2, 3],
  );
});
