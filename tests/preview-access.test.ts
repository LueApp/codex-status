import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { githubFixture, localRelay, login, post, until } from './remote-harness.js';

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
