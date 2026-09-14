import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import { localRelay, until, post } from './remote-harness.js';

test('remote transport exposes only the dashboard operations', () => {
  assert.ok(
    allowedRemoteRequest('GET', '/api/tasks/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events?limit=40'),
  );
  for (const path of [
    '/api/remote-control',
    '/api/remote-control/enable',
    '/api/ingest/events',
    '/api/login',
    '/api/pair',
    'http://evil.test/api/snapshot',
    '//evil.test/api/snapshot',
    '/api/tasks/../login',
    '/api/%73napshot',
    '/api/snapshot#x',
    '/api/snapshot\\x',
  ]) {
    assert.equal(allowedRemoteRequest('GET', path), false, path);
    assert.equal(allowedRemoteRequest('POST', path), false, path);
  }
  assert.equal(allowedRemoteRequest('DELETE', '/api/snapshot'), false);
});

test(
  'real local Worker and outbound agent: auth, SSE, launches, reconnect, restart and revoke',
  { timeout: 90000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-remote-')),
      enrollment = randomUUID();
    const previous = {
      PATH: process.env.PATH,
      CODEX_STATUS_FIXTURE_CWD: process.env.CODEX_STATUS_FIXTURE_CWD,
      CODEX_STATUS_FIXTURE_RECORD: process.env.CODEX_STATUS_FIXTURE_RECORD,
    };
    mkdirSync(join(dir, 'bin'));
    copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin/codex'));
    chmodSync(join(dir, 'bin/codex'), 0o700);
    process.env.PATH = join(dir, 'bin') + ':' + process.env.PATH;
    process.env.CODEX_STATUS_FIXTURE_CWD = dir;
    process.env.CODEX_STATUS_FIXTURE_RECORD = join(dir, 'calls');
    let relay = await localRelay(join(dir, 'relay'), enrollment);
    const config: AppConfig = {
      dbPath: join(dir, 'pc.sqlite'),
      mode: 'local',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: randomUUID() },
    };
    config.execution = {
      enabled: true,
      collectorId: 'local',
      collectorToken: config.collectors.local,
      machine: 'Fixture PC',
      spoolPath: join(dir, 'spool.sqlite'),
      backendUrl: 'http://127.0.0.1:1',
    };
    let pc = await buildApp(config);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      const origin = relay.origin;
      assert.equal((await fetch(origin + '/api/snapshot')).status, 401);
      assert.equal((await post(origin, '/remote/register', {})).status, 401);
      assert.equal((await pc.app.inject({ url: '/api/remote-control' })).statusCode, 401);
      assert.equal(
        (
          await pc.app.inject({
            url: '/api/snapshot',
            headers: { 'x-codex-remote-internal': 'guessed' },
          })
        ).statusCode,
        401,
      );
      await assert.rejects(pc.remote.enable(origin, 'x'.repeat(32)), /incorrect/);
      const status = await pc.remote.enable(origin, enrollment);
      const code = status.code!;
      await until(() => pc.remote.status().state === 'connected', 'PC failed to connect');
      assert.equal(
        (
          await post(origin, '/remote/pair', {
            code: code.slice(0, -1) + (code.endsWith('a') ? 'b' : 'a'),
          })
        ).status,
        401,
      );
      const wrongOrigin = await fetch(origin + '/remote/pair', {
        method: 'POST',
        headers: {
          Origin: 'https://evil.test',
          'Content-Type': 'application/json',
          'X-Codex-Status': '1',
        },
        body: JSON.stringify({ code }),
      });
      assert.equal(wrongOrigin.status, 403);
      const pair = await post(origin, '/remote/pair', { code });
      assert.equal(pair.status, 200);
      assert.match(pair.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
      const cookie = pair.headers.get('set-cookie')!.split(';')[0];
      const get = async (path: string) => {
        const response = await fetch(origin + path, {
          headers: { Cookie: cookie },
          signal: AbortSignal.timeout(10000),
        });
        return path === '/api/events'
          ? response
          : new Response(await response.arrayBuffer(), response);
      };
      const auth = await (await get('/api/auth')).json();
      assert.equal(auth.remote, true);
      assert.equal(auth.canExecute, true);
      assert.equal(auth.canManageRemote, false);
      for (const path of ['/api/remote-control', '/api/ingest/events', '/api/login'])
        assert.equal((await get(path)).status, 403);
      assert.equal(
        (
          await fetch(origin + '/api/executions', {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
        403,
      );
      const snapshot = await get('/api/snapshot');
      assert.equal(snapshot.status, 200);
      assert.equal(snapshot.headers.get('set-cookie'), null);
      assert.ok(!JSON.stringify(await snapshot.json()).includes(config.viewerPassword));
      reader = (await get('/api/events')).body!.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot/);
      await reader.cancel();
      reader = undefined;
      const run = {
        id: randomUUID(),
        mode: 'new',
        cwd: dir,
        prompt: 'fixture remote prompt',
        bypass: true,
      };
      const first = await post(origin, '/api/executions', run, cookie);
      assert.equal(first.status, 200);
      assert.equal((await first.json()).id, run.id);
      assert.equal((await (await post(origin, '/api/executions', run, cookie)).json()).id, run.id);
      await until(
        async () => (await (await get('/api/executions')).json()).executions[0]?.status === 'ended',
        'Fixture execution did not finish',
      );
      assert.equal(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length, 1);
      assert.ok(
        JSON.parse(readFileSync(join(dir, 'calls'), 'utf8').trim()).args.includes(
          '--dangerously-bypass-approvals-and-sandbox',
        ),
      );
      // Disconnect transports, not tasks. No commands are queued during the outage.
      pc.remote.stop();
      await until(
        async () => (await get('/api/snapshot')).status === 503,
        'Offline PC still reachable',
      );
      assert.equal(
        (await post(origin, '/api/executions', { ...run, id: randomUUID() }, cookie)).status,
        503,
      );
      pc.remote.start();
      await until(() => pc.remote.status().state === 'connected', 'PC did not reconnect');
      assert.equal((await get('/api/snapshot')).status, 200);
      assert.equal(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length, 1);
      // Both halves restart with their own persistent state; the same code/grant survives.
      await pc.app.close();
      pc = await buildApp(config);
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      await until(
        () => pc.remote.status().state === 'connected',
        'PC restart lost its configuration',
      );
      assert.equal(pc.remote.status().code, code);
      const port = Number(new URL(origin).port);
      await relay.mf.dispose();
      relay = await localRelay(join(dir, 'relay'), enrollment, port);
      await until(
        async () => (await get('/api/auth')).status === 200,
        'Relay restart lost its registration or grant',
      );
      assert.equal((await (await post(origin, '/api/executions', run, cookie)).json()).id, run.id);
      assert.equal(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length, 1);
      await post(origin, '/api/logout', {}, cookie);
      assert.equal((await get('/api/snapshot')).status, 401);
      const next = await post(origin, '/remote/pair', { code });
      assert.equal(next.status, 200);
      await pc.remote.disable();
      assert.equal((await post(origin, '/remote/pair', { code })).status, 401);
      assert.equal(
        (
          await fetch(origin + '/api/snapshot', {
            headers: { Cookie: next.headers.get('set-cookie')!.split(';')[0] },
          })
        ).status,
        401,
      );
    } finally {
      await reader?.cancel().catch(() => {});
      await pc.app.close();
      await relay.mf.dispose();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'remote grants isolate machines; invalid agents cannot replace a connection and logout closes SSE',
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-relay-auth-')),
      key = randomUUID();
    const relay = await localRelay(dir, key);
    const config: AppConfig = {
      dbPath: ':memory:',
      mode: 'local',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: randomUUID() },
    };
    const one = await buildApp(config),
      two = await buildApp(config);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await one.app.listen({ host: '127.0.0.1', port: 0 });
      await two.app.listen({ host: '127.0.0.1', port: 0 });
      one.store.heartbeat('one', 'First PC', 0, 0);
      two.store.heartbeat('two', 'Second PC', 0, 0);
      const first = await one.remote.enable(relay.origin, key),
        second = await two.remote.enable(relay.origin, key);
      await until(
        () =>
          one.remote.status().state === 'connected' && two.remote.status().state === 'connected',
        'PCs did not connect',
      );
      const pair = async (code: string) =>
        (await post(relay.origin, '/remote/pair', { code })).headers
          .get('set-cookie')!
          .split(';')[0];
      const cookieOne = await pair(first.code!),
        cookieTwo = await pair(second.code!);
      const snap = async (cookie: string) =>
        (await fetch(relay.origin + '/api/snapshot', { headers: { Cookie: cookie } })).json();
      assert.equal((await snap(cookieOne)).collectors[0].machine, 'First PC');
      assert.equal((await snap(cookieTwo)).collectors[0].machine, 'Second PC');
      const changedTab = await fetch(relay.origin + '/api/auth', {
        headers: { Cookie: cookieTwo, 'X-Codex-Remote-Device': first.code!.split('.')[0] },
      });
      assert.equal(
        changedTab.status,
        401,
        'an existing tab cannot silently switch control to a different PC',
      );
      await changedTab.body?.cancel();
      const attacker = new WebSocket(relay.origin.replace('http:', 'ws:') + '/remote/agent');
      const rejected = new Promise<number>((resolve) =>
        attacker.addEventListener('close', (e) => resolve(e.code)),
      );
      attacker.addEventListener('open', () =>
        attacker.send(
          JSON.stringify({
            type: 'hello',
            deviceId: first.code!.split('.')[0],
            token: 'guessed-agent-secret',
          }),
        ),
      );
      assert.equal(await rejected, 1008);
      assert.equal((await snap(cookieOne)).collectors[0].machine, 'First PC');
      const huge = await post(
        relay.origin,
        '/api/executions',
        { prompt: 'x'.repeat(256 * 1024) },
        cookieOne,
      );
      assert.equal(huge.status, 400);
      await huge.body?.cancel();
      const stream = await fetch(relay.origin + '/api/events', {
        headers: { Cookie: cookieOne },
        signal: AbortSignal.timeout(15000),
      });
      reader = stream.body!.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /First PC/);
      const ended = reader.read().then(
        (r) => r.done,
        () => true,
      );
      const logout = await post(relay.origin, '/api/logout', {}, cookieOne);
      await logout.body?.cancel();
      assert.equal(await ended, true);
      assert.equal(
        (await fetch(relay.origin + '/api/auth', { headers: { Cookie: cookieOne } })).status,
        401,
      );
      assert.equal((await snap(cookieTwo)).collectors[0].machine, 'Second PC');
    } finally {
      await reader?.cancel().catch(() => {});
      await one.app.close();
      await two.app.close();
      await relay.mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
