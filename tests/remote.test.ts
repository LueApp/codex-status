import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { RemoteManager } from '../src/server/remote.js';
import { Store } from '../src/server/store.js';
import { WebSocketServer } from 'ws';
import { randomUUID, createHash } from 'node:crypto';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { allowedRemoteRequest, REMOTE_BODY_LIMIT } from '../src/shared/remote.js';
import { UPLOAD_CHUNK } from '../src/shared/uploads.js';
import { Spool } from '../src/collector/spool.js';
import { githubFixture, localRelay, login, post, read, until } from './remote-harness.js';
const alice = { id: 101, login: 'alice' },
  bob = { id: 202, login: 'bob' };
const base = (): AppConfig => ({
  dbPath: ':memory:',
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { local: randomUUID() },
});
const control = (id: string, path = '/api/snapshot') => `/remote/machines/${id}${path}`;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
async function pair(
  pc: Awaited<ReturnType<typeof buildApp>>,
  origin: string,
  cookie: string,
  owner = 'github:101',
) {
  const start = await pc.remote.startPair(origin),
    p = start.pairing!;
  const claim = await post(origin, '/remote/enrollment/claim', { code: p.code }, cookie);
  assert.equal(claim.status, 200);
  await claim.body?.cancel();
  const result = await pc.remote.confirm(p.id, owner);
  assert.equal(result.owner?.id, owner);
  await until(() => pc.remote.status().state === 'connected', 'PC failed to connect');
  return JSON.parse(
    (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
  ).deviceId as string;
}
test('remote route allowlist excludes control administration, ingestion and arbitrary destinations', () => {
  assert.ok(
    allowedRemoteRequest('GET', '/api/tasks/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events?limit=40'),
  );
  assert.ok(allowedRemoteRequest('GET', '/api/health'));
  for (const path of [
    '/api/remote-control',
    '/api/remote-control/pair/confirm',
    '/api/ingest/events',
    '/api/login',
    '/api/pair',
    'http://evil.test/api/snapshot',
    '//evil.test/api/snapshot',
    '/api/tasks/../login',
    '/api/%73napshot',
    '/api/snapshot#x',
    '/api/snapshot\\x',
  ])
    for (const method of ['GET', 'POST'])
      assert.equal(allowedRemoteRequest(method, path), false, path);
});
test('authenticated local identity matches pairing and rejects requests for another PC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-local-identity-'));
  const g = githubFixture(),
    r = await localRelay(dir, g);
  const config = base(),
    pc = await buildApp({ ...config, allowedOrigins: [r.origin] });
  try {
    await pc.app.listen({ host: '127.0.0.1', port: 0 });
    const cookie = await login(r.origin, g, alice);
    const id = await pair(pc, r.origin, cookie);
    const anonymous = await pc.app.inject('/api/auth');
    assert.equal(anonymous.json().accountMachine, undefined);
    const loggedIn = await pc.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    const headers = { cookie: String(loggedIn.headers['set-cookie']).split(';')[0] };
    const identity = (await pc.app.inject({ url: '/api/auth', headers })).json().accountMachine;
    assert.deepEqual(identity, { id, ownerId: 'github:101', relayUrl: r.origin });
    assert.equal(
      (
        await pc.app.inject({
          url: '/api/snapshot',
          headers: { ...headers, 'x-codex-expected-machine': id },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await pc.app.inject({
          url: '/api/snapshot',
          headers: { ...headers, 'x-codex-expected-machine': 'f'.repeat(32) },
        })
      ).statusCode,
      409,
    );
    const rejected = await pc.app.inject({
      method: 'POST',
      url: '/api/remote-control/disable',
      headers: { ...headers, 'x-codex-expected-machine': 'f'.repeat(32) },
    });
    assert.equal(rejected.statusCode, 409);
    assert.equal(
      pc.remote.status().enabled,
      true,
      'An identity mismatch must reject before mutation',
    );
    const preflight = await pc.app.inject({
      method: 'OPTIONS',
      url: '/api/snapshot',
      headers: { origin: r.origin },
    });
    assert.match(
      String(preflight.headers['access-control-allow-headers']),
      /X-Codex-Expected-Machine/,
    );
    await post(r.origin, `/remote/machines/${id}/rename`, { name: 'Office PC' }, cookie);
    assert.deepEqual(
      (await pc.app.inject({ url: '/api/auth', headers })).json().accountMachine,
      identity,
      'Names must not change identity',
    );
    assert.equal(
      (await pc.app.inject({ method: 'POST', url: '/api/remote-control/disable', headers }))
        .statusCode,
      200,
    );
    assert.equal(
      (await pc.app.inject({ url: '/api/auth', headers })).json().accountMachine,
      undefined,
    );
    assert.equal(
      (
        await pc.app.inject({
          url: '/api/snapshot',
          headers: { ...headers, 'x-codex-expected-machine': id },
        })
      ).statusCode,
      409,
    );
  } finally {
    await pc.app.close();
    await r.mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
test(
  'machine names can be changed offline only by their owner with valid names and CSRF protection',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-rename-')),
      g = githubFixture(),
      r = await localRelay(dir, g),
      pc = await buildApp(base());
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        b = await login(r.origin, g, bob);
      const id = await pair(pc, r.origin, a);
      const path = `/remote/machines/${id}/rename`;
      assert.equal((await post(r.origin, path, { name: 'Other' }, b)).status, 404);
      assert.equal((await post(r.origin, path, { name: 'Anonymous' })).status, 401);
      assert.equal(
        (
          await fetch(r.origin + path, {
            method: 'POST',
            headers: { Cookie: a, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'No CSRF header' }),
          })
        ).status,
        403,
      );
      for (const name of ['', '  ', 'a'.repeat(101), 'bad\nname', 'bad\u007fname', 42, null])
        assert.equal((await post(r.origin, path, { name }, a)).status, 400);
      pc.remote.stop();
      await until(
        async () => (await read(r.origin, control(id), a)).status === 503,
        'PC did not go offline',
      );
      const saved = await post(r.origin, path, { name: '  办公室 PC  ' }, a);
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { id, name: '办公室 PC' });
      const anotherBrowser = await login(r.origin, g, alice);
      assert.equal(
        (await (await read(r.origin, '/remote/account', anotherBrowser)).json()).machines[0].name,
        '办公室 PC',
      );
      pc.remote.start();
      await until(() => pc.remote.status().state === 'connected', 'PC did not reconnect');
      assert.equal(
        (await (await read(r.origin, control(id, '/api/auth'), a)).json()).machine,
        '办公室 PC',
      );
      await post(r.origin, `/remote/machines/${id}/revoke`, {}, a);
      assert.equal((await post(r.origin, path, { name: 'Revoked' }, a)).status, 404);
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  'OAuth uses state, PKCE, one-use callbacks, private cookies and expiring account sessions',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-oauth-')),
      g = githubFixture(),
      r = await localRelay(dir, g);
    try {
      assert.equal((await read(r.origin, '/remote/status')).status, 200);
      assert.equal(
        (
          await fetch(r.origin + '/auth/github/start', {
            headers: { Origin: 'https://evil.test' },
            redirect: 'manual',
          })
        ).status,
        403,
      );
      const start = await fetch(r.origin + '/auth/github/start', { redirect: 'manual' }),
        callback = g.authorize(start.headers.get('location')!, alice),
        stateCookie = start.headers.get('set-cookie')!.split(';')[0];
      const missing = await fetch(callback, { redirect: 'manual' });
      assert.match(missing.headers.get('location')!, /signin=failed/);
      assert.equal(g.exchanges, 0);
      const accepted = await fetch(callback, {
        redirect: 'manual',
        headers: { Cookie: stateCookie },
      });
      assert.equal(
        accepted.headers.get('location'),
        '/#remote',
        JSON.stringify({
          exchanges: g.exchanges,
          requests: g.requests,
          users: await r.db.prepare('SELECT COUNT(*) AS n FROM users').first(),
          states: await r.db.prepare('SELECT COUNT(*) AS n FROM oauth_states').first(),
        }),
      );
      const set = accepted.headers.getSetCookie().find((c) => c.startsWith('dev_codex_account='))!;
      assert.match(set, /HttpOnly; SameSite=Strict/);
      assert.match(set, /Max-Age=2592000/);
      const cookie = set.split(';')[0];
      assert.equal(
        (await (await read(r.origin, '/remote/account', cookie)).json()).user.id,
        'github:101',
      );
      const replay = await fetch(callback, {
        redirect: 'manual',
        headers: { Cookie: stateCookie },
      });
      assert.match(replay.headers.get('location')!, /signin=failed/);
      assert.equal(g.exchanges, 1);
      const records = await r.db.prepare('SELECT * FROM sessions').all();
      assert.ok(!JSON.stringify(records).includes(cookie.split('=')[1]));
      assert.ok(!JSON.stringify(records).includes('fixture-provider-token'));
      await r.db.prepare('UPDATE sessions SET expires_at=0').run();
      assert.equal((await (await read(r.origin, '/remote/account', cookie)).json()).user, null);
      const next = await login(r.origin, g, alice);
      assert.equal((await post(r.origin, '/auth/logout', {}, next)).status, 200);
      assert.equal((await (await read(r.origin, '/remote/account', next)).json()).user, null);
    } finally {
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  'account sessions renew in the browser and database without reviving expired or signed-out sessions',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-account-renew-'));
    const g = githubFixture(),
      r = await localRelay(dir, g);
    try {
      const cookie = await login(r.origin, g, alice);
      const sessionHash = digest(cookie.split('=')[1]);
      const record = () =>
        r.db
          .prepare('SELECT expires_at FROM sessions WHERE hash=?')
          .bind(sessionHash)
          .first<{ expires_at: number }>();
      assert.ok((await record())!.expires_at > Date.now() + 29 * 86400000);
      const fresh = await read(r.origin, '/remote/account', cookie);
      assert.equal(fresh.headers.get('set-cookie'), null);
      await r.db
        .prepare('UPDATE sessions SET expires_at=? WHERE hash=?')
        .bind(Date.now() + 3600000, sessionHash)
        .run();
      const renewed = await read(r.origin, '/remote/account', cookie);
      assert.equal((await renewed.json()).user.id, 'github:101');
      assert.match(
        renewed.headers.get('set-cookie')!,
        /HttpOnly; SameSite=Strict; Max-Age=2592000/,
      );
      assert.equal(renewed.headers.get('set-cookie')!.split(';')[0], cookie);
      assert.ok((await record())!.expires_at > Date.now() + 29 * 86400000);
      assert.equal(
        (await read(r.origin, '/remote/account', cookie)).headers.get('set-cookie'),
        null,
      );
      await r.db.prepare('UPDATE sessions SET expires_at=0 WHERE hash=?').bind(sessionHash).run();
      const expired = await read(r.origin, '/remote/account', cookie);
      assert.equal((await expired.json()).user, null);
      assert.equal(expired.headers.get('set-cookie'), null);
      assert.equal((await record())!.expires_at, 0);
      const next = await login(r.origin, g, alice);
      const signedOut = await post(r.origin, '/auth/logout', {}, next);
      assert.equal(signedOut.status, 200);
      assert.match(signedOut.headers.get('set-cookie')!, /Max-Age=0/);
      assert.equal((await (await read(r.origin, '/remote/account', next)).json()).user, null);
    } finally {
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'remote dashboard requests renew the account session while ownership and expiry still apply',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-remote-renew-'));
    const g = githubFixture(),
      r = await localRelay(dir, g),
      pc = await buildApp(base());
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const cookie = await login(r.origin, g, alice),
        id = await pair(pc, r.origin, cookie);
      const sessionHash = digest(cookie.split('=')[1]);
      await r.db
        .prepare('UPDATE sessions SET expires_at=? WHERE hash=?')
        .bind(Date.now() + 3600000, sessionHash)
        .run();
      const response = await read(r.origin, control(id), cookie);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('set-cookie')!, /Max-Age=2592000/);
      const record = await r.db
        .prepare('SELECT expires_at FROM sessions WHERE hash=?')
        .bind(sessionHash)
        .first<{ expires_at: number }>();
      assert.ok(record!.expires_at > Date.now() + 29 * 86400000);
      await r.db.prepare('UPDATE sessions SET expires_at=0 WHERE hash=?').bind(sessionHash).run();
      const expired = await read(r.origin, control(id), cookie);
      assert.equal(expired.status, 401);
      assert.equal(expired.headers.get('set-cookie'), null);
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'pairing requires account claim and explicit local approval; wrong owners, replay and expired codes fail',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-pair-account-')),
      g = githubFixture(),
      r = await localRelay(dir, g),
      pc = await buildApp(base());
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        b = await login(r.origin, g, bob),
        start = await pc.remote.startPair(r.origin),
        p = start.pairing!;
      assert.equal(
        (
          await pc.app.inject({
            method: 'POST',
            url: '/api/remote-control/pair/confirm',
            payload: { pairId: p.id, ownerId: 'github:101' },
          })
        ).statusCode,
        401,
      );
      assert.equal(
        (await post(r.origin, '/remote/enrollment/claim', { code: p.code })).status,
        401,
      );
      assert.equal(
        (await post(r.origin, '/remote/enrollment/claim', { code: p.code }, a)).status,
        200,
      );
      assert.equal(
        (await post(r.origin, '/remote/enrollment/claim', { code: p.code }, b)).status,
        409,
      );
      assert.equal((await (await read(r.origin, '/remote/account', a)).json()).machines.length, 0);
      assert.equal(pc.remote.status().enabled, false);
      await assert.rejects(pc.remote.confirm(p.id, 'github:202'), /does not match/);
      const id = JSON.parse(
        (pc.store.db.prepare('SELECT json FROM remote_pairing').get() as { json: string }).json,
      ).deviceId;
      assert.equal((await read(r.origin, control(id), a)).status, 404);
      const result = await pc.remote.confirm(p.id, 'github:101');
      assert.equal(result.enabled, true);
      await until(() => pc.remote.status().state === 'connected', 'PC not connected');
      const publicStatus = JSON.stringify(await pc.remote.refresh());
      assert.ok(!publicStatus.includes('agentSecret'));
      assert.ok(!publicStatus.includes('pollSecret'));
      assert.equal(
        (await post(r.origin, '/remote/enrollment/claim', { code: p.code }, a)).status,
        409,
      );
      assert.equal((await post(r.origin, '/remote/register', {}, a)).status, 410);
      await pc.remote.disable();
      const pending = (await pc.remote.startPair(r.origin)).pairing!;
      await r.db.prepare('UPDATE pairings SET expires_at=0 WHERE id=?').bind(pending.id).run();
      assert.equal(
        (await post(r.origin, '/remote/enrollment/claim', { code: pending.code }, a)).status,
        409,
      );
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  'two users cannot read, execute, revoke or enroll each other’s machines; ownership survives both restarts',
  { timeout: 60000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-account-isolation-')),
      g = githubFixture();
    let r = await localRelay(join(dir, 'relay'), g);
    const ca = { ...base(), dbPath: join(dir, 'alice.sqlite') },
      cb = base();
    let one = await buildApp(ca);
    const two = await buildApp(cb);
    try {
      await one.app.listen({ host: '127.0.0.1', port: 0 });
      await two.app.listen({ host: '127.0.0.1', port: 0 });
      one.store.heartbeat('one', 'Alice PC', 0, 0);
      two.store.heartbeat('two', 'Bob PC', 0, 0);
      const a = await login(r.origin, g, alice),
        b = await login(r.origin, g, bob),
        idA = await pair(one, r.origin, a),
        idB = await pair(two, r.origin, b, 'github:202');
      const snap = async (id: string, cookie: string) =>
        await (await read(r.origin, control(id), cookie)).json();
      assert.equal((await snap(idA, a)).collectors[0].machine, 'Alice PC');
      assert.equal((await snap(idB, b)).collectors[0].machine, 'Bob PC');
      assert.equal((await (await read(r.origin, '/remote/account', a)).json()).machines.length, 1);
      for (const path of [
        '/api/snapshot',
        '/api/auth',
        '/api/health',
        '/api/service-update',
        '/api/sessions',
        '/api/executions',
      ])
        assert.equal((await read(r.origin, control(idA, path), b)).status, 404);
      const health = await (await read(r.origin, control(idA, '/api/health'), a)).json();
      assert.equal(
        (
          await post(
            r.origin,
            control(idA, '/api/service-update'),
            { deviceId: idA, version: '1.0.0' },
            b,
          )
        ).status,
        404,
      );
      assert.equal((await read(r.origin, control(idA, '/api/service-update'), a)).status, 403);
      assert.equal(health.service, 'codex-status');
      assert.equal(typeof health.version, 'string');
      assert.equal(
        (
          await post(
            r.origin,
            control(idA, '/api/executions'),
            { id: randomUUID(), mode: 'new', cwd: dir, prompt: 'Must not run' },
            b,
          )
        ).status,
        404,
      );
      assert.equal((await post(r.origin, `/remote/machines/${idA}/revoke`, {}, b)).status, 404);
      assert.equal(
        (
          await post(
            r.origin,
            control(idA, `/api/tasks/${randomUUID()}/review`),
            { id: randomUUID(), action: 'done', expectedSeq: 1 },
            b,
          )
        ).status,
        404,
      );
      assert.equal(
        (await post(r.origin, control(idA, '/api/remote-control/pair/confirm'), {}, a)).status,
        403,
      );
      assert.equal((await post(r.origin, control(idA, '/api/ingest/events'), {}, a)).status, 403);
      assert.equal((await read(r.origin, control(idA, '/api/events'), a)).status, 403);
      const forged = new WebSocket(
        r.origin.replace('http:', 'ws:') + `/remote/machines/${idA}/agent`,
      );
      const rejected = new Promise<number>((resolve) =>
        forged.addEventListener('close', (e) => resolve(e.code)),
      );
      forged.addEventListener('open', () =>
        forged.send(JSON.stringify({ type: 'hello', deviceId: idA, token: 'wrong' })),
      );
      assert.equal(await rejected, 1008);
      assert.equal((await snap(idA, a)).collectors[0].machine, 'Alice PC');
      assert.equal(
        (await post(r.origin, `/remote/machines/${idA}/rename`, { name: 'Alice office' }, a))
          .status,
        200,
      );
      await one.app.close();
      one = await buildApp(ca);
      await one.app.listen({ host: '127.0.0.1', port: 0 });
      await until(() => one.remote.status().state === 'connected', 'PC restart lost pairing');
      const port = Number(new URL(r.origin).port);
      await r.mf.dispose();
      r = await localRelay(join(dir, 'relay'), g, port);
      await until(
        async () => (await read(r.origin, control(idA), a)).status === 200,
        'Relay restart lost ownership',
      );
      await until(
        async () => (await read(r.origin, control(idB), b)).status === 200,
        'Second PC did not reconnect',
      );
      assert.equal((await snap(idA, a)).collectors[0].machine, 'Alice PC');
      assert.equal(
        (await (await read(r.origin, '/remote/account', a)).json()).machines[0].name,
        'Alice office',
      );
      assert.equal((await read(r.origin, control(idA), b)).status, 404);
      await post(r.origin, `/remote/machines/${idA}/revoke`, {}, a);
      assert.equal((await read(r.origin, control(idA), a)).status, 404);
      assert.equal((await snap(idB, b)).collectors[0].machine, 'Bob PC');
    } finally {
      await one.app.close();
      await two.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  'account relay launches a fixture once, preserves settings, and does not queue offline commands',
  { timeout: 45000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-account-exec-')),
      g = githubFixture(),
      r = await localRelay(join(dir, 'relay'), g);
    mkdirSync(join(dir, 'bin'));
    copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin/codex'));
    chmodSync(join(dir, 'bin/codex'), 0o700);
    const previous = {
      PATH: process.env.PATH,
      CODEX_STATUS_FIXTURE_CWD: process.env.CODEX_STATUS_FIXTURE_CWD,
      CODEX_STATUS_FIXTURE_RECORD: process.env.CODEX_STATUS_FIXTURE_RECORD,
    };
    process.env.PATH = join(dir, 'bin') + ':' + process.env.PATH;
    process.env.CODEX_STATUS_FIXTURE_CWD = dir;
    process.env.CODEX_STATUS_FIXTURE_RECORD = join(dir, 'calls');
    const config = base();
    config.execution = {
      enabled: true,
      collectorId: 'local',
      collectorToken: config.collectors.local,
      machine: 'Fixture PC',
      spoolPath: join(dir, 'spool.sqlite'),
      backendUrl: 'http://127.0.0.1:1',
    };
    const pc = await buildApp(config);
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        id = await pair(pc, r.origin, a);
      const uploadId = randomUUID();
      const uploadBytes = Buffer.alloc(9 * 1024 * 1024 + 11, 23);
      const uploadUrl = control(id, '/api/uploads');
      const created = await post(
        r.origin,
        uploadUrl,
        {
          id: uploadId,
          files: [
            {
              path: 'folder/large.bin',
              type: 'application/octet-stream',
              size: uploadBytes.length,
            },
          ],
        },
        a,
      );
      assert.equal(created.status, 200);
      await created.body?.cancel();
      const b = await login(r.origin, g, bob);
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xkAAAAASUVORK5CYII=',
        'base64',
      );
      writeFileSync(join(dir, 'result.png'), png);
      const imageSpool = new Spool(config.execution!.spoolPath);
      const imageTask = imageSpool.start({
        kind: 'created',
        title: 'Image',
        objective: 'Review',
        project: 'fixture',
        machine: 'fixture',
        demo: false,
        workingDirectory: dir,
      });
      imageSpool.enqueue(imageTask, { kind: 'progress', text: '![Result](result.png)' });
      pc.store.ingest('local', imageSpool.batch());
      imageSpool.close();
      const imageRequest = { source: 'result.png', scope: { taskId: imageTask } };
      const imageResponse = await post(
        r.origin,
        control(id, '/api/response-image'),
        imageRequest,
        a,
      );
      assert.equal(imageResponse.status, 200);
      assert.deepEqual(await imageResponse.json(), {
        type: 'image/png',
        data: png.toString('base64'),
      });
      assert.equal(
        (await post(r.origin, control(id, '/api/response-image'), imageRequest, b)).status,
        404,
      );
      assert.equal(
        (await post(r.origin, control(id, `/api/uploads/${uploadId}/finish`), {}, b)).status,
        404,
      );
      for (let offset = 0; offset < uploadBytes.length; offset += UPLOAD_CHUNK) {
        const result = await post(
          r.origin,
          control(id, `/api/uploads/${uploadId}/chunk`),
          {
            index: 0,
            offset,
            data: uploadBytes.subarray(offset, offset + UPLOAD_CHUNK).toString('base64'),
          },
          a,
        );
        assert.equal(result.status, 200);
        await result.body?.cancel();
      }
      const finished = await post(r.origin, control(id, `/api/uploads/${uploadId}/finish`), {}, a);
      assert.equal(finished.status, 200);
      const uploaded = await finished.json();
      assert.deepEqual(readFileSync(join(uploaded.path, 'folder/large.bin')), uploadBytes);
      const run = {
        id: randomUUID(),
        mode: 'new',
        cwd: dir,
        uploadIds: [uploadId],
        prompt: 'Private fixture prompt',
        attachments: [
          {
            name: 'sample.png',
            type: 'image/png',
            data: Buffer.alloc(300 * 1024, 7).toString('base64'),
          },
        ],
        bypass: true,
        model: 'fixture-model',
        reasoningEffort: 'high',
        skipGitRepoCheck: true,
      };
      const url = control(id, '/api/executions');
      assert.equal((await post(r.origin, url, run, a)).status, 200);
      assert.equal((await post(r.origin, url, run, a)).status, 200);
      await until(
        async () => (await (await read(r.origin, url, a)).json()).executions[0]?.status === 'ended',
        'Fixture did not finish',
      );
      const calls = () =>
        readFileSync(join(dir, 'calls'), 'utf8')
          .trim()
          .split('\n')
          .map((v) => JSON.parse(v));
      assert.equal(calls().length, 1);
      const imagePath = calls()[0].args[calls()[0].args.indexOf('--image') + 1];
      assert.deepEqual(readFileSync(imagePath), Buffer.alloc(300 * 1024, 7));
      assert.ok(calls()[0].args.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(calls()[0].args.includes('model_reasoning_effort="high"'));
      pc.remote.stop();
      await until(
        async () => (await read(r.origin, control(id), a)).status === 503,
        'PC not offline',
      );
      assert.equal((await post(r.origin, url, { ...run, id: randomUUID() }, a)).status, 503);
      pc.remote.start();
      await until(() => pc.remote.status().state === 'connected', 'PC did not reconnect');
      assert.equal(calls().length, 1);
      const stoppable = { ...run, id: randomUUID(), prompt: 'WAIT_FOR_STOP' };
      assert.equal((await post(r.origin, url, stoppable, a)).status, 200);
      await until(
        async () =>
          (await (await read(r.origin, url, a)).json()).executions[0]?.status === 'running',
        'Remote run did not start',
      );
      assert.equal(
        (await post(r.origin, control(id, `/api/executions/${stoppable.id}/stop`), {}, a)).status,
        200,
      );
      await until(
        async () =>
          (await (await read(r.origin, url, a)).json()).executions[0]?.status === 'stopped',
        'Remote run did not stop',
      );
      const huge = await post(r.origin, url, { prompt: 'x'.repeat(REMOTE_BODY_LIMIT) }, a);
      assert.equal(huge.status, 413);
      assert.equal(
        (
          await fetch(r.origin + url, {
            method: 'POST',
            headers: { Cookie: a, 'Content-Type': 'application/json' },
            body: JSON.stringify(run),
          })
        ).status,
        403,
      );
      assert.equal(
        (await read(r.origin, control(id, '/api/auth'), a)).headers.get('set-cookie'),
        null,
      );
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  'machine limits are enforced atomically and old unowned credentials remain disabled',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-pair-limits-')),
      g = githubFixture(),
      r = await localRelay(dir, g, 0, false, { MAX_MACHINES_PER_USER: '1' });
    const one = await buildApp(base()),
      two = await buildApp(base());
    try {
      await one.app.listen({ host: '127.0.0.1', port: 0 });
      await two.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice);
      await pair(one, r.origin, a);
      const p = (await two.remote.startPair(r.origin)).pairing!;
      await post(r.origin, '/remote/enrollment/claim', { code: p.code }, a);
      await assert.rejects(two.remote.confirm(p.id, 'github:101'), /machine limit/);
      assert.equal(two.remote.status().enabled, false);
      const records = await r.db.prepare('SELECT * FROM devices WHERE revoked_at IS NULL').all();
      assert.equal(records.results.length, 1);
      const legacyConfig = { ...base(), dbPath: join(dir, 'legacy.sqlite') };
      let legacy = await buildApp(legacyConfig);
      legacy.store.db.prepare('INSERT INTO remote_control VALUES (1,?)').run(
        JSON.stringify({
          relayUrl: r.origin,
          deviceId: 'a'.repeat(12),
          agentSecret: 'old-secret',
          code: 'old-code',
        }),
      );
      await legacy.app.close();
      legacy = await buildApp(legacyConfig);
      await legacy.app.listen({ host: '127.0.0.1', port: 0 });
      assert.equal(legacy.remote.status().enabled, false);
      assert.equal(legacy.remote.status().migrationRequired, true);
      await legacy.app.close();
    } finally {
      await one.app.close();
      await two.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a lost pairing acknowledgment can be recovered without changing ownership or credentials',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-pair-ack-')),
      g = githubFixture(),
      r = await localRelay(join(dir, 'relay'), g);
    const cfg = { ...base(), dbPath: join(dir, 'pc.sqlite') };
    let pc = await buildApp(cfg);
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        p = (await pc.remote.startPair(r.origin)).pairing!;
      await post(r.origin, '/remote/enrollment/claim', { code: p.code }, a);
      const privatePair = JSON.parse(
        (pc.store.db.prepare('SELECT json FROM remote_pairing').get() as { json: string }).json,
      );
      // Relay commits the approval, but the PC restarts before persisting the acknowledgment.
      const response = await fetch(r.origin + '/remote/enrollment/finish', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + privatePair.pollSecret,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: p.id, ownerId: 'github:101' }),
      });
      assert.equal(response.status, 200);
      await response.body?.cancel();
      await pc.app.close();
      pc = await buildApp(cfg);
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      assert.equal(pc.remote.status().enabled, false);
      await pc.remote.confirm(p.id, 'github:101');
      await until(
        () => pc.remote.status().state === 'connected',
        'Pairing acknowledgment not recovered',
      );
      const count = await r.db.prepare('SELECT COUNT(*) AS n FROM devices').first<{ n: number }>();
      assert.equal(count?.n, 1);
      assert.equal((await read(r.origin, control(privatePair.deviceId), a)).status, 200);
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'chunked Unicode responses survive backpressure and durable transfer quotas survive relay restarts',
  { timeout: 45000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-relay-quota-')),
      g = githubFixture(),
      overrides = { DAILY_RELAY_BYTES: '200000' };
    let r = await localRelay(join(dir, 'relay'), g, 0, false, overrides);
    const pc = await buildApp(base());
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        id = await pair(pc, r.origin, a);
      const content = '中🙂'.repeat(16000);
      pc.store.heartbeat('large', content, 0, 0);
      const first = await read(r.origin, control(id), a);
      assert.equal(first.status, 200);
      assert.equal((await first.json()).collectors[0].machine, content);
      const connectedAt = pc.remote.status().connectedAt;
      // A second response crosses the budget mid-transfer; it must not complete as valid JSON.
      await assert.rejects(async () => {
        const second = await read(r.origin, control(id), a);
        if (second.status !== 200) throw new Error('quota');
        await second.json();
      });
      // The truncated body can close the HTTP client's pooled socket. Check the next
      // relay response independently while keeping the same PC WebSocket and session.
      const quota = await r.mf.dispatchFetch(r.origin + control(id), { headers: { Cookie: a } });
      assert.equal(quota.status, 429);
      assert.ok(Number(quota.headers.get('Retry-After')) > 0);
      const limit = (await quota.json()) as { scope: string };
      assert.equal(limit.scope, 'machine');
      assert.equal(pc.remote.status().state, 'connected');
      assert.equal(pc.remote.status().connectedAt, connectedAt);
      assert.equal(pc.remote.status().lastDisconnect, undefined);
      const port = Number(new URL(r.origin).port);
      await r.mf.dispose();
      r = await localRelay(join(dir, 'relay'), g, port, false, overrides);
      await until(
        () =>
          pc.remote.status().state === 'connected' &&
          pc.remote.status().connectedAt !== connectedAt,
        'PC did not reconnect after quota interruption',
      );
      const status = await (await read(r.origin, '/remote/account', a)).json();
      assert.ok(status.machines[0].bytesUsed >= 200000);
      const limited = await read(r.origin, control(id), a);
      assert.equal(limited.status, 429);
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'concurrent confirmations cannot exceed an account machine quota',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-racing-pairs-')),
      g = githubFixture(),
      r = await localRelay(dir, g, 0, false, { MAX_MACHINES_PER_USER: '1' }),
      one = await buildApp(base()),
      two = await buildApp(base());
    try {
      await one.app.listen({ host: '127.0.0.1', port: 0 });
      await two.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice);
      const p = (await one.remote.startPair(r.origin)).pairing!,
        q = (await two.remote.startPair(r.origin)).pairing!;
      await post(r.origin, '/remote/enrollment/claim', { code: p.code }, a);
      await post(r.origin, '/remote/enrollment/claim', { code: q.code }, a);
      const result = await Promise.allSettled([
        one.remote.confirm(p.id, 'github:101'),
        two.remote.confirm(q.id, 'github:101'),
      ]);
      assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal(
        (
          await r.db
            .prepare('SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL')
            .first<{ n: number }>()
        )?.n,
        1,
      );
    } finally {
      await one.app.close();
      await two.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'sign-out during a request upload prevents forwarding the command',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-upload-revoke-')),
      g = githubFixture(),
      r = await localRelay(dir, g),
      pc = await buildApp(base());
    let forwarded = 0;
    pc.app.addHook('onRequest', async (req) => {
      if (req.url === '/api/directories') forwarded++;
    });
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const a = await login(r.origin, g, alice),
        id = await pair(pc, r.origin, a);
      let upload: ReturnType<typeof httpRequest>;
      const sent = new Promise<number>((resolve, reject) => {
        upload = httpRequest(
          r.origin + control(id, '/api/directories'),
          {
            method: 'POST',
            headers: {
              Origin: r.origin,
              Cookie: a,
              'X-Codex-Status': '1',
              'Content-Type': 'application/json',
            },
          },
          (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode!));
          },
        );
        upload.on('error', reject);
        upload.setTimeout(15000, () => upload.destroy(new Error('Upload timed out')));
        upload.write('{"path":');
      });
      void sent.catch(() => {});
      const counter = `${digest('daily-requests:github:101')}:${Math.floor(Date.now() / 86400000)}`;
      await until(
        async () =>
          !!(await r.db.prepare('SELECT key FROM rate_limits WHERE key=?').bind(counter).first()),
        'Upload did not reach the authorization gate',
      );
      await post(r.origin, '/auth/logout', {}, a);
      upload!.end('"/tmp"}');
      assert.equal(await sent, 401);
      assert.equal(forwarded, 0);
    } finally {
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a request deadline cancels that request while the same PC connection stays usable',
  { timeout: 45000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-relay-deadline-'));
    const g = githubFixture(),
      r = await localRelay(dir, g),
      pc = await buildApp(base());
    let release!: () => void, markStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    pc.app.addHook('onRequest', async (req) => {
      if (req.url === '/api/health?slow=1') {
        markStarted();
        await gate;
      }
    });
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const cookie = await login(r.origin, g, alice),
        id = await pair(pc, r.origin, cookie);
      const connectedAt = pc.remote.status().connectedAt;
      const slow = fetch(r.origin + control(id, '/api/health?slow=1'), {
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(40000),
      });
      await started;
      assert.equal((await read(r.origin, control(id, '/api/health'), cookie)).status, 200);
      assert.equal((await slow).status, 504);
      release();
      assert.equal((await read(r.origin, control(id, '/api/health'), cookie)).status, 200);
      assert.equal(pc.remote.status().connectedAt, connectedAt);
      assert.equal(pc.remote.status().lastDisconnect, undefined);
    } finally {
      release();
      await pc.app.close();
      await r.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

function pairedRemote(store: Store, ws: WebSocketServer) {
  const address = ws.address() as { port: number };
  const config = {
    version: 2,
    deviceId: 'a'.repeat(32),
    agentSecret: 'fixture',
    relayUrl: 'http://127.0.0.1:' + address.port,
    owner: alice,
  };
  const create = () => new RemoteManager(store, () => config.relayUrl, 'fixture', 'Test PC');
  create();
  store.db.prepare('INSERT INTO remote_control VALUES (1,?)').run(JSON.stringify(config));
  return create();
}

test(
  'a silent relay is replaced during upgrade, authentication and heartbeat loss',
  { timeout: 20000 },
  async (t) => {
    let upgrades = 0;
    let hellos = 0;
    let answerPings = true;
    let stalledUpgrade: Socket | undefined;
    let peerPaused = false;
    let pongs = 0;
    const ws = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient(info, accept) {
        if (++upgrades > 1) accept(true);
        else stalledUpgrade = info.req.socket;
      },
    });
    await new Promise<void>((resolve) => ws.once('listening', resolve));
    ws.on('connection', (socket) =>
      socket.on('message', (data) => {
        if (data.toString() === 'ping') {
          if (answerPings) {
            socket.send('pong');
            pongs++;
          } else {
            // The peer can no longer reply, even to a graceful close.
            socket.pause();
            peerPaused = true;
          }
        } else if (++hellos > 1) {
          socket.send(JSON.stringify({ type: 'ready' }));
        }
      }),
    );
    const store = new Store(':memory:');
    const manager = pairedRemote(store, ws);
    const warnings = t.mock.method(console, 'warn', () => {});
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
    try {
      manager.start();
      await until(() => upgrades === 1, 'first upgrade did not start');
      t.mock.timers.tick(15000);
      await until(
        () => manager.status().lastDisconnect?.reason === 'Connection timed out',
        'upgrade did not time out',
      );
      t.mock.timers.tick(1300);
      await until(() => hellos === 1, 'next socket did not send hello');
      t.mock.timers.tick(15000);
      await until(
        () => manager.status().lastDisconnect?.reason === 'Handshake timed out',
        'hello did not time out',
      );
      t.mock.timers.tick(2300);
      await until(() => pongs === 1, 'first heartbeat did not arrive on ready');
      for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(10000);
        await until(() => pongs === i + 2, 'healthy heartbeat was interrupted');
      }
      answerPings = false;
      t.mock.timers.tick(10000);
      await until(() => peerPaused, 'peer did not stop reading');
      t.mock.timers.tick(20000);
      await until(
        () => manager.status().lastDisconnect?.reason === 'Heartbeat timeout',
        'unresponsive connection was retained',
      );
      answerPings = true;
      t.mock.timers.tick(1300);
      await until(
        () => manager.status().state === 'connected',
        'did not recover after heartbeat loss',
      );
      assert.equal(upgrades, 4);
      const diagnostics = warnings.mock.calls.map(({ arguments: args }) =>
        JSON.parse(String(args[1])),
      );
      assert.deepEqual(
        diagnostics.map((d) => d.phase),
        ['connecting', 'handshake', 'connected'],
      );
      assert.equal(diagnostics[2].lastPongAgeMs, 30000);
      assert.ok(diagnostics[2].retryMs >= 1000 && diagnostics[2].retryMs < 1300);
    } finally {
      manager.stop();
      stalledUpgrade?.destroy();
      for (const socket of ws.clients) socket.terminate();
      t.mock.timers.reset();
      await new Promise<void>((resolve) => ws.close(() => resolve()));
      store.close();
    }
  },
);

test('an older relay handshake timeout reconnects with the pairing intact, and explicit revocation stops retries', async () => {
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => ws.once('listening', resolve));
  const store = new Store(':memory:');
  const manager = pairedRemote(store, ws);
  let attempts = 0;
  ws.on('connection', (socket) =>
    socket.once('message', () => {
      if (++attempts === 1) socket.close(1008, 'Authentication required');
      else socket.send(JSON.stringify({ type: 'ready' }));
    }),
  );
  try {
    manager.start();
    await until(() => manager.status().state === 'connected', 'handshake timeout did not recover');
    assert.equal(attempts, 2);
    assert.equal(manager.status().lastDisconnect?.reason, 'Authentication required');
    for (const socket of ws.clients) socket.close(1008, 'Remote access revoked');
    await until(
      () => manager.status().state === 'revoked',
      'explicit revocation did not take effect',
    );
    assert.equal(manager.identity(), undefined);
  } finally {
    manager.stop();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    store.close();
  }
});
