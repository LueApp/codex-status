import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SignJWT } from 'jose';
import { execFileSync, spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { buildApp } from '../src/server/app.js';
import { NativeClipboard, ClipboardError, clipboardFilePaths } from '../src/server/clipboard.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';

test(
  'bundled reader transfers original URI lists through isolated wlr and ext Wayland sockets',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clipboard-wayland-'));
    const fixture = join(dir, 'producer');
    const execute = promisify(execFile);
    try {
      execFileSync('cc', [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-o',
        fixture,
        'tests/fixtures/clipboard-wayland.c',
        '-ldl',
      ]);
      for (const protocol of ['wlr', 'ext']) {
        const payload =
          'file:///home/fixture/folder%20one\nfile:///home/fixture/%E6%96%87%E4%BB%B6.txt\n';
        const server = spawn(fixture, [payload, protocol], {
          env: { ...process.env, XDG_RUNTIME_DIR: dir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        try {
          const ready = await Promise.race([
            once(server.stdout!, 'data').then(([bytes]) => String(bytes).trim()),
            once(server, 'exit').then(([code]) => {
              if (code === 77) return '';
              throw new Error('Wayland fixture exited before becoming ready: ' + code);
            }),
            new Promise<string>((_, reject) => {
              const timer = setTimeout(() => reject(new Error('Wayland fixture timed out')), 5000);
              timer.unref();
            }),
          ]);
          if (!ready) {
            t.skip('Wayland server library is unavailable');
            return;
          }
          const result = await execute(
            resolve('native-dist/clipboard-read-' + process.arch),
            ['wayland'],
            {
              env: { ...process.env, XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: ready },
              timeout: 4000,
            },
          );
          assert.equal(result.stdout, payload);
          assert.deepEqual(clipboardFilePaths(result.stdout), [
            '/home/fixture/folder one',
            '/home/fixture/文件.txt',
          ]);
        } finally {
          server.kill('SIGTERM');
          if (server.exitCode === null && server.signalCode === null) await once(server, 'exit');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('copied-file URI parsing preserves full paths and rejects malformed, nonlocal and multiline paths', () => {
  assert.deepEqual(
    clipboardFilePaths(
      'copy\nfile:///home/me/my%20file.txt\nfile:///home/me/%E6%96%87%E4%BB%B6\nfile:///home/me/my%20file.txt\n',
    ),
    ['/home/me/my file.txt', '/home/me/文件'],
  );
  assert.deepEqual(
    clipboardFilePaths(
      'file://remote/share\nfile:///bad%zz\nfile:///bad%00\nfile:///bad%0Aname\nfile:///bad%2Fname\nfile:///path?query\nhttps://example.com\n/guessed/path',
    ),
    [],
  );
  assert.throws(
    () => clipboardFilePaths(Array.from({ length: 1001 }, (_, i) => 'file:///tmp/' + i).join('\n')),
    /1,000/,
  );
  assert.throws(() => clipboardFilePaths('x'.repeat(256 * 1024 + 1)), /fewer/);
});

test('clipboard endpoint requires direct local operator access, an explicit request and no relay forwarding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clipboard-api-'));
  let reads = 0;
  const secret = 's'.repeat(32);
  const { app } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: 'p'.repeat(32),
    sessionSecret: secret,
    collectors: { local: 'c'.repeat(32) },
    allowedHosts: ['remote.example'],
    allowedOrigins: ['https://site.example'],
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: 'c'.repeat(32),
      spoolPath: join(dir, 'spool.sqlite'),
      backendUrl: 'http://127.0.0.1:4310',
      machine: 'fixture',
    },
    clipboard: {
      available: true,
      read: async () => {
        reads++;
        return { paths: ['/home/me/file.txt'], backend: 'wayland' };
      },
    },
  });
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'p'.repeat(32) },
    });
    const authorization = 'Bearer ' + login.json().session;
    const headers = { authorization, 'x-codex-status': '1' };
    assert.equal((await app.inject({ url: '/api/auth', headers })).json().canPasteFilePaths, true);
    assert.equal((await app.inject({ url: '/api/auth' })).json().canPasteFilePaths, false);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/clipboard-paths' })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/clipboard-paths',
          headers: { authorization },
        })
      ).statusCode,
      403,
    );
    for (const extra of [
      { host: 'remote.example' },
      { 'x-forwarded-for': '10.0.0.1' },
      { forwarded: 'for=10.0.0.1' },
      { 'cf-connecting-ip': '10.0.0.1' },
      { 'x-codex-remote-internal': 'anything' },
      { origin: 'https://evil.example' },
    ]) {
      const rejected = await app.inject({
        method: 'POST',
        url: '/api/clipboard-paths',
        headers: { ...headers, ...extra },
      });
      assert.equal(rejected.statusCode, 403);
    }
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/clipboard-paths',
          headers,
          remoteAddress: '10.0.0.2',
        })
      ).statusCode,
      403,
    );
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/clipboard-paths',
          headers: { ...headers, authorization: 'Bearer ' + viewer },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/clipboard-paths',
          headers,
          payload: { command: 'arbitrary', type: 'text/plain' },
        })
      ).statusCode,
      400,
    );
    assert.equal(reads, 0);
    const success = await app.inject({ method: 'POST', url: '/api/clipboard-paths', headers });
    assert.equal(success.statusCode, 200);
    assert.deepEqual(success.json(), { paths: ['/home/me/file.txt'], backend: 'wayland' });
    assert.equal(reads, 1);
    assert.equal(success.headers['cache-control'], 'no-store');
    assert.equal(allowedRemoteRequest('POST', '/api/clipboard-paths'), false);
    assert.equal(allowedRemoteRequest('GET', '/api/clipboard-paths'), false);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native reads reject overlapping requests, bound output, and refresh graphical environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clipboard-reader-'));
  const path = join(dir, 'reader');
  writeFileSync(
    path,
    '#!' +
      process.execPath +
      '\nsetTimeout(() => process.stdout.write("file:///tmp/copied%20file\\n"), 100);\n',
    { mode: 0o700 },
  );
  let environmentReads = 0;
  const clipboard = new NativeClipboard({
    path,
    environment: async () => {
      environmentReads++;
      return { WAYLAND_DISPLAY: 'fixture' };
    },
  });
  try {
    const pending = clipboard.read();
    await assert.rejects(
      () => clipboard.read(),
      (error: ClipboardError) => error.status === 429,
    );
    assert.deepEqual((await pending).paths, ['/tmp/copied file']);
    assert.deepEqual((await clipboard.read()).paths, ['/tmp/copied file']);
    assert.equal(environmentReads, 2);
    writeFileSync(path, '#!' + process.execPath + '\nprocess.stdout.write("x".repeat(300000));\n', {
      mode: 0o700,
    });
    await assert.rejects(() => clipboard.read(), ClipboardError);
    writeFileSync(path, '#!' + process.execPath + '\nsetInterval(() => {}, 1000);\n', {
      mode: 0o700,
    });
    const before = Date.now();
    await assert.rejects(() => clipboard.read(), ClipboardError);
    assert.ok(
      Date.now() - before < 7000,
      'A blocked native reader must not hold the service indefinitely.',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
