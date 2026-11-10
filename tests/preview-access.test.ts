import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { githubFixture, localRelay, login, post, until } from './remote-harness.js';

test('the dashboard wildcard can host previews without capturing dashboard routes or accepting account cookies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-preview-child-host-'));
  const origin = 'https://codex-status.lue-app.com';
  const github = githubFixture();
  const relay = await localRelay(dir, github, 0, false, {
    APP_ORIGIN: origin,
    PREVIEW_DOMAIN: 'codex-status.lue-app.com',
  });
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  try {
    const status = await relay.mf.dispatchFetch(origin + '/remote/status');
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      configured: true,
      accountPairing: true,
      previews: true,
    });
    const start = await relay.mf.dispatchFetch(origin + '/auth/github/start', {
      redirect: 'manual',
    });
    assert.equal(start.status, 302);
    const callback = github.authorize(start.headers.get('location')!, { id: 101, login: 'alice' });
    const signedIn = await relay.mf.dispatchFetch(callback, {
      redirect: 'manual',
      headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] },
    });
    const accountCookie = signedIn.headers
      .getSetCookie()
      .find((value) => value.startsWith('__Host-codex_account='))!;
    assert.ok(accountCookie);
    assert.ok(!/;\s*Domain=/i.test(accountCookie));
    const cookie = accountCookie.split(';')[0];
    const account = await relay.mf.dispatchFetch(origin + '/remote/account', {
      headers: { Cookie: cookie },
    });
    assert.equal(((await account.json()) as { user: { login: string } }).user.login, 'alice');
    const id = 'a'.repeat(32),
      device = 'b'.repeat(32),
      token = 'c'.repeat(64),
      now = Date.now();
    await relay.db
      .prepare('INSERT INTO devices VALUES (?,?,?,?,?,?,NULL)')
      .bind(device, 'github:101', 'PC', digest('agent'), 'pairing', now)
      .run();
    await relay.db
      .prepare('INSERT INTO previews VALUES (?,?,?,?,?,?,NULL,?,?,?)')
      .bind(
        id,
        device,
        digest(cookie.split('=')[1]),
        'github:101',
        'http://127.0.0.1:1234',
        '/page1/page2',
        now + 90000,
        digest(token),
        now + 60000,
      )
      .run();
    const preview = `https://${id}.codex-status.lue-app.com`;
    const denied = await relay.mf.dispatchFetch(preview + '/page1/page2', {
      headers: { Cookie: cookie },
    });
    assert.equal(denied.status, 401);
    const ownSession = await relay.mf.dispatchFetch(preview + '/_codex_preview/session', {
      headers: { Cookie: `__Host-codex_preview=${token}` },
    });
    assert.equal(ownSession.status, 200);
    assert.deepEqual(await ownSession.json(), { path: '/page1/page2' });
    const crossOrigin = await relay.mf.dispatchFetch(preview + '/_codex_preview/session', {
      headers: { Cookie: `__Host-codex_preview=${token}`, Origin: origin },
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await relay.mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broader preview suffix cannot capture the dashboard hostname', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-preview-parent-host-'));
  const relay = await localRelay(dir, githubFixture(), 0, false, {
    APP_ORIGIN: 'https://codex-status.lue-app.com',
    PREVIEW_DOMAIN: 'lue-app.com',
  });
  try {
    const result = await relay.mf.dispatchFetch('https://codex-status.lue-app.com/remote/status');
    assert.equal(result.status, 503);
  } finally {
    await relay.mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'preview access binds the owner, PC, one-use bootstrap and isolated cookie; sign-out and revocation win',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-preview-access-'));
    const github = githubFixture(),
      relay = await localRelay(dir, github, 0, false, { PREVIEW_DOMAIN: 'preview.localhost' });
    const pc = await buildApp({
      mode: 'local',
      dbPath: ':memory:',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: randomUUID() },
    });
    let hits = 0;
    const local = createServer((_req, res) => {
      hits++;
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': 'dev_codex_preview=forged; Path=/',
      });
      res.end('private app');
    });
    try {
      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
      const target = `http://127.0.0.1:${(local.address() as { port: number }).port}/private`;
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const owner = await login(relay.origin, github, { id: 101, login: 'alice' });
      const other = await login(relay.origin, github, { id: 202, login: 'bob' });
      const pairing = (await pc.remote.startPair(relay.origin)).pairing!;
      await post(relay.origin, '/remote/enrollment/claim', { code: pairing.code }, owner);
      await pc.remote.confirm(pairing.id, 'github:101');
      await until(() => pc.remote.status().state === 'connected', 'PC not connected');
      const deviceId = JSON.parse(
        (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
      ).deviceId;
      const route = `/remote/machines/${deviceId}/previews`;
      assert.equal((await post(relay.origin, route, { url: target }, other)).status, 404);
      assert.equal((await post(relay.origin, route, { url: target })).status, 401);
      assert.equal(
        (await post(relay.origin, route, { url: 'http://10.0.0.1/' }, owner)).status,
        400,
      );
      assert.equal(
        (
          await post(
            relay.origin,
            route,
            { url: `http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}` },
            owner,
          )
        ).status,
        403,
      );
      const opened = await (await post(relay.origin, route, { url: target }, owner)).json();
      const url = new URL(opened.url),
        token = url.hash.slice(1);
      const request = (
        path: string,
        options: { method?: string; headers?: Record<string, string>; body?: string } = {},
      ) => relay.mf.dispatchFetch(url.origin + path, options);
      assert.equal((await request('/private')).status, 401);
      assert.equal((await request('/private', { headers: { Cookie: owner } })).status, 401);
      assert.equal(hits, 0);
      const connect = (origin: string) =>
        request('/_codex_preview/connect', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
      assert.equal((await connect(relay.origin)).status, 403);
      const connected = await connect(url.origin);
      assert.equal(connected.status, 200);
      assert.match(connected.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
      const cookie = connected.headers.get('set-cookie')!.split(';')[0];
      assert.equal((await connect(url.origin)).status, 401);
      const result = await request('/private', { headers: { Cookie: cookie } });
      assert.equal(result.status, 200);
      assert.equal(await result.text(), 'private app');
      assert.equal(
        result.headers.get('set-cookie'),
        null,
        'App cannot replace the preview auth cookie',
      );
      assert.equal(
        (
          await request('/private', {
            method: 'POST',
            headers: { Cookie: cookie, Origin: relay.origin },
            body: 'x',
          })
        ).status,
        403,
      );
      assert.equal(
        (await request('/private', { method: 'POST', headers: { Cookie: cookie }, body: 'x' }))
          .status,
        403,
      );
      assert.equal(
        (await request('/private', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' } }))
          .status,
        403,
      );
      assert.equal(
        (await request('/sw.js', { headers: { Cookie: cookie, 'Service-Worker': 'script' } }))
          .status,
        403,
      );
      assert.equal(
        (await post(relay.origin, `/remote/previews/${opened.id}/close`, {}, other)).status,
        404,
      );
      const second = await (await post(relay.origin, route, { url: target }, owner)).json();
      assert.equal(
        (
          await relay.mf.dispatchFetch(new URL(second.url).origin + '/private', {
            headers: { Cookie: cookie },
          })
        ).status,
        401,
      );
      await relay.db.prepare('UPDATE previews SET expires_at=0 WHERE id=?').bind(second.id).run();
      assert.equal(
        (
          await relay.mf.dispatchFetch(new URL(second.url).origin + '/private', {
            headers: { Cookie: cookie },
          })
        ).status,
        410,
      );
      await relay.db
        .prepare('UPDATE devices SET revoked_at=? WHERE id=?')
        .bind(Date.now(), deviceId)
        .run();
      assert.equal((await request('/private', { headers: { Cookie: cookie } })).status, 410);
      await relay.db.prepare('UPDATE devices SET revoked_at=NULL WHERE id=?').bind(deviceId).run();
      await post(relay.origin, '/auth/logout', {}, owner);
      assert.equal((await request('/private', { headers: { Cookie: cookie } })).status, 410);
      assert.equal(await relay.db.prepare('SELECT count(*) AS n FROM previews').first('n'), 0);
    } finally {
      await pc.app.close();
      await relay.mf.dispose();
      await new Promise<void>((resolve) => local.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
