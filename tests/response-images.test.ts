import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { buildApp } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { SessionStore } from '../src/server/sessions.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';

test('response images require operator access, a recorded reference, original machine and bounded local raster file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-response-image-'));
  const project = join(dir, 'project');
  mkdirSync(project);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xkAAAAASUVORK5CYII=',
    'base64',
  );
  writeFileSync(join(project, 'picture.png'), png);
  writeFileSync(join(project, 'space name.png'), png);
  writeFileSync(join(project, 'unreferenced.png'), png);
  writeFileSync(join(project, 'bad.png'), '<svg onload="alert(1)"></svg>');
  writeFileSync(join(project, 'large.png'), Buffer.alloc(4 * 1024 * 1024 + 1));
  writeFileSync(join(dir, 'outside.png'), png);
  symlinkSync(join(dir, 'outside.png'), join(project, 'escape.png'));
  symlinkSync(dir, join(project, 'escape-dir'));
  const collectorToken = randomUUID(),
    password = randomUUID(),
    secret = randomUUID();
  const pc = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: password,
    sessionSecret: secret,
    collectors: { local: collectorToken, other: randomUUID() },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken,
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
    },
  });
  const spool = new Spool(join(dir, 'spool.sqlite'));
  try {
    const taskId = spool.start({
      kind: 'created',
      title: 'Images',
      objective: 'Review',
      project: 'fixture',
      machine: 'fixture',
      demo: false,
      workingDirectory: project,
    });
    spool.enqueue(taskId, {
      kind: 'progress',
      text: [
        '![Picture](picture.png)',
        '![Spaces](<space name.png>)',
        '![Outside](../outside.png)',
        '![Symlink](escape.png)',
        '![Symlink directory](escape-dir/outside.png)',
        '![Wrong format](bad.png)',
        '![Big](large.png)',
        '![Remote](https://example.test/picture.png)',
      ].join('\n'),
    });
    spool.enqueue(taskId, { kind: 'user-message', text: '![User only](unreferenced.png)' });
    pc.store.ingest('local', spool.batch());
    const login = await pc.app.inject({ method: 'POST', url: '/api/login', payload: { password } });
    const headers = { authorization: `Bearer ${login.json().session}` };
    const request = (
      source: string,
      scope: object = { taskId },
      requestHeaders: Record<string, string> = headers,
    ) =>
      pc.app.inject({
        method: 'POST',
        url: '/api/response-image',
        headers: requestHeaders,
        payload: { source, scope },
      });
    const success = await request('picture.png');
    assert.equal(success.statusCode, 200);
    assert.deepEqual(success.json(), { type: 'image/png', data: png.toString('base64') });
    assert.equal((await request('space%20name.png')).statusCode, 200);
    for (const source of [
      'unreferenced.png',
      '../outside.png',
      'escape.png',
      'escape-dir/outside.png',
      'bad.png',
      'large.png',
      'https://example.test/picture.png',
      '/etc/passwd',
    ])
      assert.equal((await request(source)).statusCode, 404, source);
    assert.equal((await request('picture.png', { taskId: randomUUID() })).statusCode, 404);
    assert.equal((await request('picture.png', { taskId }, {})).statusCode, 401);
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));
    assert.equal(
      (await request('picture.png', { taskId }, { authorization: `Bearer ${viewer}` })).statusCode,
      403,
    );

    const sessionId = randomUUID();
    const sessions = new SessionStore(pc.store);
    const now = new Date().toISOString();
    sessions.ingest(
      'local',
      randomUUID(),
      [
        {
          id: sessionId,
          title: 'Session',
          preview: '',
          project: 'fixture',
          cwd: project,
          machine: 'fixture',
          source: 'cli',
          createdAt: now,
          updatedAt: now,
          archived: false,
        },
      ],
      true,
    );
    const job = sessions.requestHistory('local', sessionId, { turn: 0, item: 0 })!;
    sessions.finish(
      'local',
      job.id,
      {
        entries: [
          {
            id: 'one',
            turnId: 'turn',
            kind: 'assistant',
            text: '![Picture](picture.png)',
            at: now,
            truncated: false,
          },
        ],
        nextCursor: null,
        readAt: now,
      },
      null,
    );
    assert.equal(
      (await request('picture.png', { collectorId: 'local', sessionId })).statusCode,
      200,
    );
    assert.equal(
      (await request('picture.png', { collectorId: 'other', sessionId })).statusCode,
      404,
    );
    assert.ok(allowedRemoteRequest('POST', '/api/response-image'));
    assert.equal(allowedRemoteRequest('GET', '/api/response-image'), false);
  } finally {
    spool.close();
    await pc.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
