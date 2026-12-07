import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { createAuth } from '../src/server/auth.js';
import { existingReadings } from '../src/server/usage-watch/existing.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import type { UsageSnapshot } from '../src/shared/usage.js';
import { ResetTracker } from '../src/server/usage-watch/reset-credits.js';

test('existing watcher readings isolate missing, stale and malformed caches, preserving the originals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'status-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { config: join(dir, 'config.json'), data: join(dir, 'accounts') };
  assert.equal((await existingReadings(paths, 1000)).port, null);
  mkdirSync(join(paths.data, 'one'), { recursive: true });
  writeFileSync(
    paths.config,
    JSON.stringify({
      port: 8792,
      staleAfterSeconds: 50,
      accounts: [
        { id: 'one', alias: 'Personal' },
        { id: 'two', alias: 'Missing' },
      ],
      private: 'secret',
    }),
  );
  const cache = JSON.stringify({
    lastSuccessAt: 900,
    limits: {
      rateLimits: { limitId: 'codex', primary: { usedPercent: 25 } },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 62 } },
        second: { custom: { windowDurationMins: 75 } },
      },
    },
    resetCredits: { availableCount: 2 },
    token: 'secret',
  });
  const file = join(paths.data, 'one', 'usage-cache.json');
  writeFileSync(file, cache);
  const result = await existingReadings(paths, 1000);
  assert.equal(result.port, 8792);
  const [one, two] = result.accounts;
  assert.equal(one.stale, true);
  assert.equal(one.buckets.length, 2);
  assert.equal(one.buckets[0].windows[0].remainingPercent, 38);
  assert.equal(one.buckets[1].windows[0].remainingPercent, null);
  assert.deepEqual(one.resetCredits, { availableCount: 2, credits: null });
  assert.equal(two.lastSuccessAt, null);
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.equal(readFileSync(file, 'utf8'), cache);
  assert.equal(existsSync(join(paths.data, 'two')), false);
  writeFileSync(file, '{}');
  assert.equal((await existingReadings(paths, 1000)).accounts[0].lastSuccessAt, null);
  writeFileSync(
    paths.config,
    JSON.stringify({ accounts: [{ id: '../outside', alias: 'Unexpected' }] }),
  );
  assert.ok((await existingReadings(paths, 1000)).warning);
});

test('authenticated usage API supports device login, quota reads, confirmed reset, settings and restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'status-usage-'));
  const profile = join(dir, 'cli-profile');
  mkdirSync(profile);
  writeFileSync(join(profile, 'signed-in'), 'chatgpt');
  symlinkSync(resolve('tests/fixtures/usage-codex.cjs'), join(dir, 'codex'));
  const oldPath = process.env.PATH;
  const oldHome = process.env.CODEX_HOME;
  process.env.PATH = dir + ':' + oldPath;
  process.env.CODEX_HOME = profile;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
  });
  const options = {
    mode: 'local' as const,
    dbPath: ':memory:',
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: randomUUID() },
    usage: { directory: dir, watch: { config: join(dir, 'missing'), data: join(dir, 'absent') } },
  };
  let { app } = await buildApp(options);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const token = await createAuth(options).issue();
  const viewer = await createAuth(options).issue(undefined, 'viewer');
  const call = (path: string, payload?: object, credential = token) =>
    app.inject({
      url: '/api/usage' + path,
      method: payload ? 'POST' : 'GET',
      payload,
      headers: { authorization: 'Bearer ' + credential },
    });
  assert.equal((await app.inject('/api/usage')).statusCode, 401);
  assert.equal((await call('', undefined, viewer)).statusCode, 403);
  assert.equal((await call('/accounts', { alias: 'denied' }, viewer)).statusCode, 403);
  assert.equal(allowedRemoteRequest('GET', '/api/usage'), true);
  assert.equal((await call('/widget', { action: 'enable' })).statusCode, 403);
  for (const path of [
    '/api/usage/login',
    '/api/usage/reset',
    '/api/usage/settings',
    '/api/usage/widget',
  ])
    for (const method of ['POST', 'GET']) assert.equal(allowedRemoteRequest(method, path), false);
  async function state() {
    const response = await call('');
    assert.equal(response.statusCode, 200, response.body);
    return response.json<UsageSnapshot>();
  }
  async function until(match: (s: UsageSnapshot) => boolean) {
    for (let i = 0; i < 160; i++) {
      const value = await state();
      if (match(value)) return value;
      await delay(50);
    }
    assert.fail('Expected usage state did not arrive');
  }
  assert.equal((await state()).settings.autoUseResetCredits, false);
  const automatic = (await until((s) => s.accounts[0]?.lastSuccessAt != null)).accounts[0];
  assert.equal(automatic.source, 'machine');
  assert.equal(automatic.buckets[0].windows[0].remainingPercent, 28);
  assert.equal(automatic.canReset, false);
  assert.equal(existsSync(join(dir, 'config.json')), false);
  assert.equal(existsSync(join(dir, 'accounts')), false);
  assert.equal((await call('/login', { accountId: automatic.id })).statusCode, 409);
  assert.equal((await call('/reset', { accountId: automatic.id })).statusCode, 409);
  for (const action of ['remove', 'rename'])
    assert.equal(
      (await call('/accounts/' + automatic.id, { action, alias: 'Other' })).statusCode,
      409,
    );
  assert.equal((await call('/settings', { codexBin: 'other' })).statusCode, 400);
  await call('/pause', { paused: true });
  const added = await call('/accounts', { alias: '  Lab  ' });
  assert.equal(added.statusCode, 200);
  const { id, alias } = added.json();
  const managed = (s: UsageSnapshot) => s.accounts.find((a) => a.id === id)!;
  assert.equal(alias, 'Lab');
  const home = join(dir, 'accounts', id);
  assert.equal((await call('/login', { accountId: id })).json().status, 'starting');
  assert.equal((await call('/login', { accountId: id })).statusCode, 409);
  assert.equal((await until((s) => s.login?.status === 'pending')).login?.userCode, 'FIXTURE-CODE');
  assert.equal((await call('/login', { action: 'cancel' })).json().status, 'cancelled');
  await call('/login', { accountId: id });
  writeFileSync(join(home, 'approve-login'), 'yes');
  await until((s) => s.login?.status === 'completed');
  assert.equal((await state()).login?.userCode, undefined);
  await call('/pause', { paused: false });
  const account = managed(await until((s) => managed(s)?.canReset));
  assert.equal(account.buckets[0].windows[0].remainingPercent, 28);
  assert.equal(account.buckets[0].windows[1].remainingPercent, null);
  assert.equal(account.buckets[1].windows[0].remainingPercent, 0);
  assert.ok(!JSON.stringify(account).includes('private@example.test'));
  assert.equal(existsSync(join(home, 'redeemed')), false);
  assert.equal((await call('/reset', { accountId: id })).statusCode, 202);
  await until((s) => managed(s)?.resetCredits?.availableCount === 0 && !managed(s).refreshing);
  assert.equal((await call('/reset', { accountId: id })).statusCode, 409);
  assert.equal(managed(await state()).buckets[0].windows[0].remainingPercent, 100);
  assert.equal((await call('/refresh', {})).statusCode, 200);
  assert.equal((await call('/refresh', {})).statusCode, 429);
  await call('/accounts/' + id, { action: 'rename', alias: 'Renamed' });
  await call('/settings', {
    pollIntervalSeconds: 600,
    autoUseResetCredits: true,
    retryBaseSeconds: 1,
    manualCooldownSeconds: 1,
  });
  await app.close();
  writeFileSync(join(profile, 'signed-in'), 'api');
  ({ app } = await buildApp(options));
  const restored = await state();
  assert.equal(managed(restored).alias, 'Renamed');
  assert.equal(restored.settings.pollIntervalSeconds, 600);
  assert.equal(managed(restored).buckets[0].windows[0].remainingPercent, 100);
  await until((s) => !managed(s).refreshing);
  assert.equal((await call('/accounts/' + id, { action: 'remove' })).statusCode, 200);
  const machine = (s: UsageSnapshot) => s.accounts.find((a) => a.source === 'machine')!;
  assert.match(machine(await until((s) => !!machine(s)?.message)).message!, /codex login/);
  rmSync(join(profile, 'signed-in'));
  await until((s) => (machine(s) as { status?: string }).status === 'login_required');
  writeFileSync(join(profile, 'signed-in'), 'chatgpt');
  const signedIn = await until((s) => machine(s).lastSuccessAt !== null && !machine(s).refreshing);
  assert.equal(signedIn.accounts.length, 1);
  assert.equal(machine(signedIn).canReset, false);
  assert.equal(machine(signedIn).resetCredits?.availableCount, 1);
  assert.deepEqual(readdirSync(profile), ['signed-in']);
  assert.ok(existsSync(join(home, 'signed-in')));
});

test('expiry automation retries uncertain consumption with its original key across restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'status-resets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const summary = {
    availableCount: 2,
    credits: [
      {
        id: 'earliest',
        resetType: 'codexRateLimits',
        status: 'available',
        expiryKnown: true,
        expiresAt: 1301,
      },
      {
        id: 'unknown',
        resetType: 'codexRateLimits',
        status: 'available',
        expiryKnown: false,
        expiresAt: 1001,
      },
    ],
  };
  const keys: string[] = [];
  const tracker = new ResetTracker(dir, () => now);
  assert.equal(tracker.dueAt(summary), 1001);
  const consume = async ({
    idempotencyKey,
    creditId,
  }: {
    idempotencyKey: string;
    creditId: string;
  }) => {
    assert.equal(creditId, 'earliest');
    keys.push(idempotencyKey);
    if (keys.length === 1) throw new Error('Disconnected');
    return 'reset';
  };
  assert.equal(await tracker.redeem(summary, consume), false);
  now = 1001;
  assert.equal(await tracker.redeem(summary, consume), true);
  now = 1031;
  const restored = new ResetTracker(dir, () => now);
  assert.equal(await restored.redeem(summary, consume), true);
  assert.equal(await restored.redeem(summary, consume), false);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});
