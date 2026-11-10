import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { githubFixture, localRelay, login, post, until } from './remote-harness.js';

test(
  'parallel page assets all load while dashboard requests remain available',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-preview-resources-'));
    const github = githubFixture();
    const relay = await localRelay(dir, github, 0, false, { PREVIEW_DOMAIN: 'preview.localhost' });
    const pc = await buildApp({
      mode: 'local',
      dbPath: ':memory:',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: randomUUID() },
    });
    const held: ServerResponse[] = [];
    let submissions = 0;
    const local = createServer((req, res) => {
      if (req.url === '/hold') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('waiting');
        held.push(res);
        return;
      }
      if (req.url === '/submit') submissions++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(`/* ${req.url} */ .panel { display: grid; gap: 16px; }`);
      }, 100);
    });
    try {
      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const owner = await login(relay.origin, github, { id: 101, login: 'alice' });
      const pair = (await pc.remote.startPair(relay.origin)).pairing!;
      assert.equal(
        (await post(relay.origin, '/remote/enrollment/claim', { code: pair.code }, owner)).status,
        200,
      );
      await pc.remote.confirm(pair.id, 'github:101');
      await until(() => pc.remote.status().state === 'connected', 'PC not connected');
      const deviceId = JSON.parse(
        (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
      ).deviceId;
      const target = `http://127.0.0.1:${(local.address() as { port: number }).port}`;
      const opened = await (
        await post(relay.origin, `/remote/machines/${deviceId}/previews`, { url: target }, owner)
      ).json();
      const preview = new URL(opened.url);
      const connected = await relay.mf.dispatchFetch(preview.origin + '/_codex_preview/connect', {
        method: 'POST',
        headers: { Origin: preview.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: preview.hash.slice(1) }),
      });
      assert.equal(connected.status, 200);
      const cookie = connected.headers.get('set-cookie')!.split(';')[0];
      // HTTP/2 browsers can fetch many modules/styles at once. dispatchFetch avoids
      // the six-connection HTTP/1 limit of the local browser fixture.
      const assets = Promise.all(
        Array.from({ length: 48 }, async (_, i) => {
          const response = await relay.mf.dispatchFetch(`${preview.origin}/assets/${i}.css`, {
            headers: { Cookie: cookie },
          });
          return { status: response.status, body: await response.text() };
        }),
      );
      const [results, dashboard] = await Promise.all([
        assets,
        fetch(`${relay.origin}/remote/machines/${deviceId}/api/health`, {
          headers: { Cookie: owner },
        }),
      ]);
      assert.equal(dashboard.status, 200);
      assert.deepEqual(
        results.map((result) => result.status),
        Array(48).fill(200),
      );
      for (const [i, result] of results.entries())
        assert.equal(result.body, `/* /assets/${i}.css */ .panel { display: grid; gap: 16px; }`);

      // Closing a preview while a form waits must prevent the submission entirely.
      const streams = await Promise.all(
        Array.from({ length: 8 }, () =>
          relay.mf.dispatchFetch(`${preview.origin}/hold`, { headers: { Cookie: cookie } }),
        ),
      );
      assert.equal(held.length, 8);
      const drained = Promise.all(
        streams.map((response) => response.arrayBuffer().catch(() => null)),
      );
      const queuedForm = relay.mf.dispatchFetch(`${preview.origin}/submit`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: preview.origin },
        body: 'save=1',
      });
      const closed = await post(relay.origin, `/remote/previews/${opened.id}/close`, {}, owner);
      assert.equal(closed.status, 200);
      const form = await queuedForm;
      assert.equal(form.status, 410);
      await form.text();
      await drained;
      assert.equal(submissions, 0);
    } finally {
      for (const response of held) response.end();
      await pc.app.close();
      await relay.mf.dispose();
      await new Promise<void>((resolve) => local.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
