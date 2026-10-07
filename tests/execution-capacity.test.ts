import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/server/app.js';
import { Executions, type ExecutionConfig } from '../src/server/execution.js';
import { Store } from '../src/server/store.js';
import type { ExecutionRecord } from '../src/shared/execution.js';

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for fixture executions');
}

test('concurrent launches respect the default and configured caps and reuse exited slots', async (t) => {
  for (const maxConcurrentRuns of [undefined, 3]) {
    const limit = maxConcurrentRuns ?? 8;
    await t.test(
      maxConcurrentRuns === undefined ? 'default: eight runs' : 'override: three runs',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'codex-capacity-'));
        mkdirSync(join(dir, 'bin'));
        copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
        chmodSync(join(dir, 'bin', 'codex'), 0o700);
        const previousPath = process.env.PATH;
        process.env.PATH = `${join(dir, 'bin')}:${previousPath}`;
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
            maxConcurrentRuns,
            collectorId: 'local',
            collectorToken: token,
            spoolPath: join(dir, 'spool.sqlite'),
            machine: 'fixture',
            backendUrl: 'http://127.0.0.1:1',
          },
        });
        const login = await app.inject({
          method: 'POST',
          url: '/api/login',
          payload: { password },
        });
        const headers = { authorization: `Bearer ${login.json().session}` };
        const records = async (): Promise<ExecutionRecord[]> =>
          (await app.inject({ url: '/api/executions', headers })).json().executions;
        const stop = (id: string) =>
          app.inject({ method: 'POST', url: `/api/executions/${id}/stop`, headers });
        const requests = Array.from({ length: limit + 2 }, () => ({
          id: randomUUID(),
          mode: 'new',
          cwd: dir,
          skipGitRepoCheck: true,
          prompt: 'WAIT_FOR_STOP',
        }));
        const launch = (payload: (typeof requests)[number]) =>
          app.inject({ method: 'POST', url: '/api/executions', headers, payload });
        try {
          // All requests yield during folder validation before reserving a slot.
          const responses = await Promise.all(requests.map(launch));
          const accepted = responses.filter((response) => response.statusCode === 200);
          const rejected = responses.filter((response) => response.statusCode === 409);
          assert.equal(accepted.length, limit);
          assert.equal(rejected.length, 2);
          for (const response of rejected)
            assert.match(response.json().error, new RegExp(`All ${limit} concurrent run slots`));
          const current = await records();
          assert.equal(current.length, limit, 'rejected requests must not create launch records');
          assert.equal(new Set(current.map((record) => record.id)).size, limit);
          const acceptedId = accepted[0].json().id;
          const retry = requests.find((request) => request.id === acceptedId)!;
          assert.equal(
            (await launch(retry)).statusCode,
            200,
            'idempotent retries work at capacity',
          );
          assert.equal((await records()).length, limit);
          await until(async () => (await records()).every((record) => record.status === 'running'));
          assert.equal((await stop(acceptedId)).statusCode, 200);
          await until(
            async () =>
              (await records()).find((record) => record.id === acceptedId)?.status === 'stopped',
          );
          const rejectedRequest = requests.find(
            (request) => !current.some((record) => record.id === request.id),
          )!;
          assert.equal(
            (await launch(rejectedRequest)).statusCode,
            200,
            'exited launchers release capacity',
          );
          await until(
            async () =>
              (await records()).filter((record) => record.status === 'running').length === limit,
          );
          const another = requests.find(
            (request) =>
              request.id !== rejectedRequest.id &&
              !current.some((record) => record.id === request.id),
          )!;
          assert.equal(
            (await launch(another)).statusCode,
            409,
            'reused slots still enforce the cap',
          );
        } finally {
          for (const record of await records())
            if (['running', 'starting'].includes(record.status)) await stop(record.id);
          await until(async () =>
            (await records()).every((record) => !['running', 'starting'].includes(record.status)),
          );
          await app.close();
          if (previousPath === undefined) delete process.env.PATH;
          else process.env.PATH = previousPath;
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }
});

test('invalid concurrency configuration is rejected before initializing executions', () => {
  const store = new Store(':memory:');
  const config: ExecutionConfig = {
    enabled: true,
    collectorId: 'local',
    collectorToken: 'fixture',
    spoolPath: ':memory:',
    machine: 'fixture',
    backendUrl: 'http://127.0.0.1:1',
  };
  try {
    for (const maxConcurrentRuns of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(
        () => new Executions(store, { ...config, maxConcurrentRuns }),
        /MAX_CONCURRENT_RUNS must be a positive safe integer/,
      );
    assert.equal(
      store.db.prepare("SELECT name FROM sqlite_master WHERE name='executions'").get(),
      undefined,
    );
  } finally {
    store.close();
  }
});
