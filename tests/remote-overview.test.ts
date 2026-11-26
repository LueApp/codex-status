import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAccountOverview } from './overview-harness.js';
import { AccountError } from '../src/web/remote-account.js';

test('combined overview isolates PC failures, keeps offline history, and drops revoked or different-account history', async (t) => {
  let account = {
    configured: true,
    user: { id: 'alice', login: 'alice' },
    machines: [
      { id: 'a', name: 'Office', online: true },
      { id: 'b', name: 'Home', online: true },
    ],
  };
  let statusA = 200,
    statusB = 200;
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    paths.push(path);
    if (path === '/remote/account') return Response.json(account);
    if (path.endsWith('/api/auth'))
      return Response.json({ authenticated: true, remote: true, mode: 'local', canExecute: true });
    const status = path.includes('/a/') ? statusA : statusB;
    return Response.json(
      status === 200
        ? { tasks: [{ id: 'same-task-id' }], revision: 1 }
        : { error: 'Fixture error' },
      { status },
    );
  });
  const first = await loadAccountOverview();
  assert.equal(first.machines.length, 2);
  assert.equal(first.machines[0].snapshot!.tasks[0].id, first.machines[1].snapshot!.tasks[0].id);
  assert.deepEqual(
    paths.sort(),
    [
      '/remote/account',
      '/remote/machines/a/api/snapshot',
      '/remote/machines/a/api/auth',
      '/remote/machines/b/api/snapshot',
      '/remote/machines/b/api/auth',
    ].sort(),
  );
  statusA = 503;
  const interrupted = await loadAccountOverview(first);
  assert.equal(interrupted.machines[0].snapshot, first.machines[0].snapshot);
  assert.equal(interrupted.machines[0].error, 'Connection interrupted');
  assert.equal(interrupted.machines[1].error, undefined);
  account.machines[0].online = false;
  account.machines[0].name = 'Renamed office';
  paths.length = 0;
  const offline = await loadAccountOverview(interrupted);
  assert.equal(offline.machines[0].name, 'Renamed office');
  assert.equal(offline.machines[0].error, 'Offline');
  assert.ok(!paths.includes('/remote/machines/a/api/snapshot'));
  statusB = 429;
  const limited = await loadAccountOverview(offline);
  assert.equal(limited.machines[1].limit?.scope, 'machine');
  account.machines[0].online = true;
  statusA = 404;
  const revoked = await loadAccountOverview(limited);
  assert.equal(revoked.machines[0].snapshot, undefined);
  account.machines.shift();
  assert.deepEqual(
    (await loadAccountOverview(revoked)).machines.map((m) => m.id),
    ['b'],
  );
  account = { ...account, user: { id: 'bob', login: 'bob' } };
  const changed = await loadAccountOverview(limited);
  assert.equal(changed.machines[0].snapshot, undefined);
  // The first read for the new account also hit the fixture's quota. Resume after its deadline.
  changed.machines[0].limit!.retryAt = Date.now() - 1;
  statusB = 401;
  await assert.rejects(
    loadAccountOverview(changed),
    (error) => error instanceof AccountError && error.status === 401,
  );
});
