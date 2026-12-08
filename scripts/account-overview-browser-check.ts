import { chromium, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/server/app.js';
import type { TaskEvent } from '../src/shared/events.js';
import { githubFixture, localRelay, login, post, until } from '../tests/remote-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-overview-browser-'));
const github = githubFixture();
const relay = await localRelay(join(dir, 'relay'), github, 0, true);
const cookie = await login(relay.origin, github, { id: 101, login: 'alice' });
const taskId = randomUUID();
const pcs: Awaited<ReturnType<typeof buildApp>>[] = [];
const ids: string[] = [];
const browser = await chromium.launch({ headless: true });
const errors: string[] = [];
try {
  process.env.CODEX_HOME = join(dir, 'cli-profile');
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, 'signed-in'), 'chatgpt');
  for (const name of ['PC A', 'PC B']) {
    const usageDirectory = join(dir, name, 'usage');
    mkdirSync(usageDirectory, { recursive: true });
    writeFileSync(
      join(usageDirectory, 'config.json'),
      JSON.stringify({ codexBin: resolve('tests/fixtures/usage-codex.cjs') }),
    );
    const pc = await buildApp({
      usage: {
        directory: usageDirectory,
        watch: { config: join(dir, name, 'watch.json'), data: join(dir, name, 'accounts') },
      },
      dbPath: ':memory:',
      mode: 'local',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: randomUUID() },
    });
    pcs.push(pc);
    await pc.app.listen({ host: '127.0.0.1', port: 0 });
    pc.store.heartbeat('local', name, 0, 0);
    const data: TaskEvent['data'][] = [
      {
        kind: 'created',
        title: `${name} session`,
        objective: `Work on ${name}`,
        project: 'project',
        machine: name,
        demo: false,
      },
      { kind: 'progress', text: `Unique output from ${name}` },
    ];
    pc.store.ingest(
      'local',
      data.map((data, i) => ({
        version: 1,
        id: randomUUID(),
        taskId,
        seq: i + 1,
        at: new Date().toISOString(),
        data,
      })),
    );
    const pairing = (await pc.remote.startPair(relay.origin)).pairing!;
    expect(
      (await post(relay.origin, '/remote/enrollment/claim', { code: pairing.code }, cookie)).status,
    ).toBe(200);
    await pc.remote.confirm(pairing.id, 'github:101');
    await until(() => pc.remote.status().state === 'connected', 'PC not connected');
    const id = JSON.parse(
      (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
    ).deviceId as string;
    ids.push(id);
    expect(
      (await post(relay.origin, `/remote/machines/${id}/rename`, { name }, cookie)).status,
    ).toBe(200);
  }
  const desktop = async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addCookies([
      {
        name: 'dev_codex_account',
        value: cookie.split('=')[1],
        url: relay.origin,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === relay.origin ? route.continue() : route.abort(),
    );
    await page.goto(`${relay.origin}/#remote`);
    return page;
  };
  // A quota on an unselected PC must never pause a healthy collector.
  const isolated = await desktop();
  const counts = [0, 0];
  for (const [i, id] of ids.entries()) {
    await isolated.route('**/remote/machines/' + id + '/api/snapshot*', async (route) => {
      counts[i]++;
      if (i === 1) {
        await route.fulfill({
          status: 429,
          headers: { 'Retry-After': '180' },
          json: { error: 'PC B transfer limit.', scope: 'machine' },
        });
        return;
      }
      const now = new Date(await isolated.evaluate(() => Date.now())).toISOString();
      // A previous-version service always sends a full snapshot.
      const snap = pcs[0].store.snapshot(35000, now);
      snap.collectors[0].lastHeartbeat = now;
      snap.tasks[0].title = 'Office snapshot ' + counts[0];
      await route.fulfill({ json: snap });
    });
  }
  await isolated.getByRole('button', { name: 'Open PC A', exact: true }).click();
  const badge = isolated.locator('.remote-task:visible .connection').first();
  await expect(badge).toHaveText('Collector online');
  await expect(isolated.getByRole('button', { name: /Manage enrollment/ })).toHaveCount(0);
  expect(counts[1]).toBe(0);
  await isolated.getByRole('button', { name: 'Usage', exact: true }).click();
  const machineAccount = isolated.getByRole('article').filter({
    has: isolated.getByRole('heading', { name: 'This PC’s Codex account' }),
  });
  await expect(machineAccount).toContainText('28% left');
  await expect(isolated.getByRole('button', { name: 'Add account' })).toHaveCount(0);
  await isolated.getByRole('button', { name: /^Overview/ }).click();
  const singleReads = counts[0];
  await isolated.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('all');
  await expect(isolated.locator('.feed-status:visible')).toContainText('PC B transfer limit.');
  const renderedRead = (n: number) =>
    isolated.getByRole('button', { name: 'Office snapshot ' + n, exact: true });
  // The two-PC poll is scheduled 20s after each response. Let browser and
  // relay deadlines use the same clock while checking both refreshes.
  await expect(renderedRead(singleReads + 1)).toBeVisible();
  for (let i = 0; i < 2; i++) {
    const nextRead = counts[0] + 1;
    await expect(renderedRead(nextRead)).toBeVisible({ timeout: 30000 });
  }
  await expect(badge).toHaveText('Collector online');
  expect(counts[1]).toBe(1);
  await isolated.context().close();

  const page = await desktop();
  await page.getByRole('button', { name: 'Rename PC A', exact: true }).click();
  await page.getByLabel('PC name', { exact: true }).fill('Cancelled name');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open PC A', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Rename PC A', exact: true }).click();
  await page.getByLabel('PC name', { exact: true }).fill('   ');
  await expect(page.getByRole('button', { name: 'Save name', exact: true })).toBeDisabled();
  await page.getByLabel('PC name', { exact: true }).fill('Office PC');
  await page.route(
    `**/remote/machines/${ids[0]}/rename`,
    (route) => route.fulfill({ status: 503, json: { error: 'Temporary rename failure' } }),
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Temporary rename failure');
  await expect(page.getByLabel('PC name', { exact: true })).toHaveValue('Office PC');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open Office PC', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Open Office PC', exact: true })).toBeVisible();
  const second = await desktop();
  await expect(second.getByRole('button', { name: 'Open Office PC', exact: true })).toBeVisible();
  // This PC takes longer than the old browser deadline to deliver its first snapshot.
  await page.route(
    `**/remote/machines/${ids[0]}/api/snapshot*`,
    async (route) => {
      const response = await route.fetch();
      await delay(14000);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'All PCs overview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'PC B session', exact: true })).toBeVisible();
  await expect(page.locator('.remote-task:visible')).toHaveCount(2, { timeout: 20000 });
  await expect(page.getByRole('button', { name: 'PC A session', exact: true })).toBeVisible();
  await expect(page).toHaveURL(relay.origin + '/#all-pcs');
  const filter = page.getByRole('combobox', { name: 'Filter by machine' });
  await filter.selectOption(ids[1]);
  await expect(page.locator('.task-card:visible')).toHaveCount(1);
  await expect(page.locator('.card-machine:visible')).toHaveText('PC B · Remote');
  await expect(page).toHaveURL(relay.origin + '/#all-pcs');
  await filter.selectOption('all');
  const firstCard = page.locator('.remote-task:visible').first();
  await expect(firstCard).toHaveAttribute('data-machine-id', ids[1]);
  pcs[0].store.ingest('local', [
    {
      version: 1,
      id: randomUUID(),
      taskId,
      seq: 3,
      at: new Date().toISOString(),
      data: { kind: 'user-message', text: 'New direction on PC A' },
    },
  ]);
  await expect(firstCard).toHaveAttribute('data-machine-id', ids[0], { timeout: 30000 });
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('remote:' + ids[1]);
  await expect(page.locator('.remote-task:visible')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'PC B session', exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('all');
  await page.getByLabel('Search tasks', { exact: true }).fill('Office PC');
  await expect(page.locator('.remote-task:visible')).toHaveCount(1);
  await page.getByLabel('Search tasks', { exact: true }).fill('');
  await page.reload();
  await expect(page.locator('.remote-task:visible')).toHaveCount(2);
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/account-overview-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/account-overview-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const events = page.waitForRequest((request) =>
    request.url().includes(`/remote/machines/${ids[1]}/api/tasks/${taskId}/events`),
  );
  await page
    .locator(`.remote-task[data-machine-id="${ids[1]}"]`)
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  await events;
  await expect(page.getByRole('dialog')).toContainText('Unique output from PC B');
  await expect(page.getByRole('dialog')).not.toContainText('Unique output from PC A');
  await expect(page.locator('.breadcrumb')).toContainText('All PCs');
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await expect(page.locator('.remote-task:visible')).toHaveCount(2);
  const officeSnapshot = `**/remote/machines/${ids[0]}/api/snapshot*`;
  await page.getByRole('button', { name: 'Machines', exact: true }).click();
  const office = page.locator('.overview-machines article').filter({ hasText: 'Office PC' });
  const sessions = office.getByRole('button', { name: 'Sessions on Office PC' });
  await page.route(
    officeSnapshot,
    (route) => route.fulfill({ status: 502, json: { error: 'Temporary read failure' } }),
    { times: 1 },
  );
  await expect(office).toContainText('Online · Updates delayed', { timeout: 35000 });
  await expect(sessions).toBeDisabled();
  const recovered = await page.waitForResponse(officeSnapshot, { timeout: 35000 });
  expect(recovered.ok()).toBe(true);
  await expect(sessions).toBeEnabled();
  await expect(office).not.toContainText('Updates delayed');
  await page.getByRole('button', { name: /^Overview/ }).click();
  pcs[0].remote.stop();
  const offlineTask = page.locator(`.remote-task[data-machine-id="${ids[0]}"]`);
  await expect(offlineTask).toContainText('Offline · Last received', { timeout: 20000 });
  await expect(
    offlineTask.getByRole('button', { name: 'View details', exact: true }),
  ).toBeDisabled();
  await expect(
    page
      .locator(`.remote-task[data-machine-id="${ids[1]}"]`)
      .getByRole('button', { name: 'View details', exact: true }),
  ).toBeEnabled();
  await second.getByRole('button', { name: 'Rename Office PC', exact: true }).click();
  await second.getByLabel('PC name', { exact: true }).fill('Offline office');
  await second.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(offlineTask).toContainText('Offline office', { timeout: 20000 });
  pcs[0].remote.start();
  await expect(offlineTask.getByRole('button', { name: 'View details', exact: true })).toBeEnabled({
    timeout: 20000,
  });
  expect((await post(relay.origin, `/remote/machines/${ids[0]}/revoke`, {}, cookie)).status).toBe(
    200,
  );
  await expect(offlineTask).toHaveCount(0, { timeout: 20000 });
  expect((await post(relay.origin, '/auth/logout', {}, cookie)).status).toBe(200);
  await expect(page.locator('.remote-task:visible')).toHaveCount(0, { timeout: 20000 });
  await expect(page.getByRole('alert')).toHaveText(/Sign in/);
  expect(errors).toEqual([]);
  console.log(
    'Account overview PASS: two PC backends and desktop browsers, rename persistence/cancel/error/offline, combined tasks, duplicate IDs, filters, refresh, correct-PC history routing, offline recovery, revocation, sign-out, and mobile layout. Real local relay transports; no Codex tasks launched.',
  );
} finally {
  await browser.close();
  for (const pc of pcs) await pc.app.close();
  await relay.mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
