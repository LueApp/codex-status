import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { buildApp, type AppConfig } from '../src/server/app.js';
import type { RunSettings } from '../src/shared/execution.js';

test('reply choices are session-local, survive restart, and retain explicit off beyond recent runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-reply-settings-'));
  const config: AppConfig = {
    mode: 'local',
    dbPath: join(dir, 'backend.sqlite'),
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: randomUUID() },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: randomUUID(),
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
    },
  };
  let pc = await buildApp(config);
  const session = randomUUID(),
    other = randomUUID();
  const on: RunSettings = {
    bypass: true,
    skipGitRepoCheck: true,
    sandbox: 'workspace-write',
    serviceTier: 'fast',
  };
  const off: RunSettings = {
    bypass: false,
    skipGitRepoCheck: false,
    sandbox: 'read-only',
    serviceTier: 'default',
  };
  const insert = (sessionId: string, runSettings?: RunSettings) => {
    const id = randomUUID();
    pc.store.db.prepare('INSERT INTO executions VALUES (?,?,?)').run(
      id,
      'fixture',
      JSON.stringify({
        id,
        mode: 'resume',
        status: 'ended',
        sessionId,
        taskId: null,
        exitCode: 0,
        createdAt: new Date().toISOString(),
        runSettings,
      }),
    );
  };
  try {
    const login = await pc.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    const headers = { authorization: `Bearer ${login.json().session}` };
    const read = async (sessionId: string) => {
      const result = await pc.app.inject({
        url: `/api/executions?sessionId=${sessionId}`,
        headers,
      });
      assert.equal(result.statusCode, 200);
      return result.json().replySettings;
    };
    insert(session, on);
    assert.deepEqual(await read(session), on);
    assert.equal(await read(other), null, 'another session cannot inherit bypass');
    insert(session, off);
    for (let i = 0; i < 45; i++) insert(randomUUID(), on);
    assert.deepEqual(await read(session), off, 'not restricted to the recent execution list');
    await pc.app.close();
    pc = await buildApp(config);
    assert.deepEqual(await read(session), off);
    insert(other);
    assert.equal(await read(other), null, 'old records do not invent saved permissions');
    assert.equal(
      (await pc.app.inject({ url: '/api/executions?sessionId=bad', headers })).statusCode,
      400,
    );
  } finally {
    await pc.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
