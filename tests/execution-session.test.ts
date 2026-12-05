import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import type { ExecutionRecord } from '../src/shared/execution.js';

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Timed out waiting for fixture execution');
}

test(
  'duplicate resumes are rejected before launch and concurrent reservations remain exclusive',
  {
    timeout: 20_000,
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-session-claim-'));
    mkdirSync(join(dir, 'bin'));
    copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
    chmodSync(join(dir, 'bin', 'codex'), 0o700);
    const previousPath = process.env.PATH;
    const previousCwd = process.env.CODEX_STATUS_FIXTURE_CWD;
    process.env.PATH = `${join(dir, 'bin')}:${previousPath}`;
    process.env.CODEX_STATUS_FIXTURE_CWD = dir;
    const password = randomUUID();
    const token = randomUUID();
    const { app } = await buildApp({
      mode: 'local',
      dbPath: join(dir, 'server.sqlite'),
      viewerPassword: password,
      sessionSecret: randomUUID(),
      collectors: { local: token },
      execution: {
        enabled: true,
        collectorId: 'local',
        collectorToken: token,
        spoolPath: join(dir, 'spool.sqlite'),
        machine: 'fixture',
        backendUrl: 'http://127.0.0.1:1',
      },
    });
    const spool = new Spool(join(dir, 'spool.sqlite'));
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password } });
    const headers = { authorization: `Bearer ${login.json().session}` };
    const records = async (): Promise<ExecutionRecord[]> =>
      (await app.inject({ url: '/api/executions', headers })).json().executions;
    const launch = (id: string, sessionId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: {
          id,
          sessionId,
          mode: 'resume',
          cwd: dir,
          skipGitRepoCheck: true,
          prompt: 'WAIT_FOR_STOP_WITH_WORKER',
        },
      });
    const stop = (id: string) =>
      app.inject({ method: 'POST', url: `/api/executions/${id}/stop`, headers });
    try {
      const sessionId = randomUUID();
      const requests = [randomUUID(), randomUUID()];
      const responses = await Promise.all(requests.map((id) => launch(id, sessionId)));
      assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 409]);
      const accepted = responses.find((r) => r.statusCode === 200)!.json() as ExecutionRecord;
      assert.match(
        responses.find((r) => r.statusCode === 409)!.json().error,
        /already has a starting or running execution/,
      );
      assert.equal((await records()).length, 1, 'a conflict does not reserve or spawn another run');
      assert.equal(
        (await launch(accepted.id, sessionId)).statusCode,
        200,
        'delivery retries stay idempotent',
      );
      await until(async () => (await records())[0].status === 'running');
      const active = (await records())[0];
      assert.ok(active.taskId);
      await until(
        async () => spool.liveChild(sessionId, 'fixture-child')?.state === 'waitingForInput',
      );
      const before = spool.batch();
      // Reproduce the original inconsistent state left by an older collector.
      spool.db.prepare('UPDATE runs SET active=0,lease=0 WHERE id=?').run(active.taskId);
      const duplicate = await launch(randomUUID(), sessionId);
      assert.equal(duplicate.statusCode, 409);
      assert.deepEqual(
        spool.batch(),
        before,
        'a rejected resume must not append failure events to the active task',
      );
      assert.equal((await records())[0].status, 'running');
      await stop(active.id);
      await until(async () => (await records())[0].status === 'stopped');
      assert.equal(spool.liveChild(sessionId, 'fixture-child'), undefined);
      const next = await launch(randomUUID(), sessionId);
      assert.equal(
        next.statusCode,
        200,
        'the session becomes available after its original launcher exits',
      );
      await until(async () =>
        (await records()).some(
          (record) => record.id === next.json().id && record.status === 'running',
        ),
      );
    } finally {
      for (const record of await records())
        if (['running', 'starting'].includes(record.status)) await stop(record.id);
      await until(async () =>
        (await records()).every((record) => !['running', 'starting'].includes(record.status)),
      );
      await app.close();
      spool.close();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousCwd === undefined) delete process.env.CODEX_STATUS_FIXTURE_CWD;
      else process.env.CODEX_STATUS_FIXTURE_CWD = previousCwd;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
