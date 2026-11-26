import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, SignJWT, jwtVerify } from 'jose';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';
import type { TaskEvent } from '../src/shared/events.js';

const config: AppConfig = {
  mode: 'local',
  dbPath: ':memory:',
  viewerPassword: 'p'.repeat(32),
  sessionSecret: 's'.repeat(32),
  collectors: { a: 'a'.repeat(32), b: 'b'.repeat(32) },
};
const headers = { 'x-collector-id': 'a', authorization: `Bearer ${'a'.repeat(32)}` };
const created = {
  kind: 'created',
  title: 'Test',
  objective: 'Check',
  machine: 'm',
  project: 'p',
  demo: false,
} as const;
const event = (): TaskEvent => ({
  version: 1,
  id: randomUUID(),
  taskId: randomUUID(),
  seq: 1,
  at: new Date().toISOString(),
  data: created,
});
test('viewer, collector and unauthorized clients have separate access', async () => {
  const { app } = await buildApp(config);
  try {
    for (const url of ['/api/snapshot', '/api/events', `/api/tasks/${randomUUID()}/events`])
      assert.equal((await app.inject({ url })).statusCode, 401);
    assert.equal((await app.inject('/healthz')).statusCode, 200);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          payload: { events: [event()] },
        })
      ).statusCode,
      401,
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    assert.equal((await app.inject({ url: '/api/snapshot', headers: { cookie } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/snapshot', headers })).statusCode, 401);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers: { cookie },
          payload: { events: [event()] },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          headers: { origin: 'https://evil.invalid' },
          payload: { password: config.viewerPassword },
        })
      ).statusCode,
      403,
    );
    const e = event();
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers,
          payload: { events: [e] },
        })
      ).json().accepted,
      1,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers,
          payload: { events: [e] },
        })
      ).json().accepted,
      0,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers,
          payload: { events: [{ ...e, seq: -1 }] },
        })
      ).statusCode,
      400,
    );
  } finally {
    await app.close();
  }
});
test('Cloudflare verifies issuer, audience, signature, expiry and viewer identity', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const issuer = 'https://test.cloudflareaccess.com';
  const { app } = await buildApp({
    ...config,
    mode: 'cloudflare',
    cfIssuer: issuer,
    cfViewerAudience: 'viewer',
    cfIngestAudience: 'ingest',
    accessVerifier: async (token, audience) =>
      (await jwtVerify(token, publicKey, { audience, issuer, algorithms: ['RS256'] })).payload,
  });
  const sign = (aud: string, email = '', exp = '1h', iss = issuer) =>
    new SignJWT(email ? { email } : {})
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(iss)
      .setAudience(aud)
      .setExpirationTime(exp)
      .sign(privateKey);
  try {
    const viewer = await sign('viewer', 'me@example.com'),
      service = await sign('ingest');
    assert.equal(
      (await app.inject({ url: '/api/snapshot', headers: { 'cf-access-jwt-assertion': viewer } }))
        .statusCode,
      200,
    );
    for (const token of [
      service,
      await sign('viewer'),
      await sign('viewer', 'me@example.com', '-1s'),
      await sign('viewer', 'me@example.com', '1h', 'https://evil.invalid'),
      viewer.slice(0, -10) + 'invalid',
    ]) {
      assert.equal(
        (await app.inject({ url: '/api/snapshot', headers: { 'cf-access-jwt-assertion': token } }))
          .statusCode,
        401,
      );
    }
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers: { ...headers, 'cf-access-jwt-assertion': service },
          payload: { events: [event()] },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/ingest/events',
          headers: { ...headers, 'cf-access-jwt-assertion': viewer },
          payload: { events: [event()] },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          url: '/api/snapshot',
          headers: { 'cf-access-authenticated-user-email': 'forged@example.com' },
        })
      ).statusCode,
      401,
    );
  } finally {
    await app.close();
  }
});
test('real HTTP collector reconnect, backend restart, and SSE Last-Event-ID reconciliation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-http-'));
  let running: Awaited<ReturnType<typeof buildApp>> | null = null;
  const spool = new Spool(join(dir, 'spool.sqlite'));
  try {
    running = await buildApp({ ...config, dbPath: join(dir, 'server.sqlite') });
    await running.app.listen({ host: '127.0.0.1', port: 0 });
    const address = running.app.server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}`;
    const delivery = new Delivery(spool, {
      url,
      id: 'a',
      token: config.collectors.a,
      machine: 'machine',
    });
    const task = spool.start(created);
    await delivery.heartbeat();
    await delivery.flush();
    await running.app.close();
    running = null;
    spool.enqueue(task, { kind: 'progress', text: 'Produced while server was offline' });
    await assert.rejects(() => delivery.flush());
    assert.equal(spool.stats().queued, 1);
    running = await buildApp({ ...config, dbPath: join(dir, 'server.sqlite') });
    await running.app.listen({ host: '127.0.0.1', port: address.port });
    await delivery.flush();
    assert.equal(running.store.task(task)!.latestProgress, 'Produced while server was offline');
    const login = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: config.viewerPassword }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const controller = new AbortController();
    const sse = await fetch(`${url}/api/events`, {
      headers: { cookie, 'Last-Event-ID': '0' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    assert.equal(sse.status, 200);
    const reader = sse.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(chunk, /event: snapshot/);
    assert.match(chunk, /Produced while server was offline/);
    spool.enqueue(task, { kind: 'turn-ended', failed: false });
    await delivery.flush();
    // A scheduled snapshot from the preceding flush can arrive before the new revision.
    const decoder = new TextDecoder();
    let updates = '';
    while (!updates.includes('"status":"review"')) {
      const part = await reader.read();
      assert.equal(part.done, false, 'SSE ended before the review snapshot');
      updates += decoder.decode(part.value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    if (running) await running.app.close();
    spool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conditional snapshots carry fresh collector heartbeats and invalidate changed task data', async () => {
  const { app, store } = await buildApp(config);
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const get = async (token?: string) =>
      (
        await app.inject({
          url: token ? '/api/snapshot?tasksSince=' + token : '/api/snapshot',
          headers: { cookie },
        })
      ).json();
    const initial = await get();
    store.heartbeat('a', 'PC', 0, 0);
    const update = await get(initial.taskToken);
    assert.equal(update.taskToken, initial.taskToken);
    assert.ok(!('tasks' in update));
    assert.ok(update.revision > initial.revision);
    assert.ok(update.collectors[0].lastHeartbeat);
    store.ingest('a', [event()]);
    const changed = await get(initial.taskToken);
    assert.equal(changed.tasks.length, 1);
    assert.notEqual(changed.taskToken, initial.taskToken);
    assert.deepEqual((await get()).tasks, changed.tasks);
  } finally {
    await app.close();
  }
});
