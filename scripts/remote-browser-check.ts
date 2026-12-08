import { chromium, expect } from '@playwright/test';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  readFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { SessionStore } from '../src/server/sessions.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';
import { localRelay, until, githubFixture } from '../tests/remote-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-phone-')),
  github = githubFixture();
execFileSync('git', ['init', '-q', dir]);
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
const relay = await localRelay(join(dir, 'relay'), github, 0, true);
const config: AppConfig = {
  dbPath: join(dir, 'pc.sqlite'),
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { local: randomUUID() },
  allowedOrigins: [relay.origin],
};
config.execution = {
  enabled: true,
  collectorId: 'local',
  collectorToken: config.collectors.local,
  machine: 'Browser fixture PC',
  spoolPath: join(dir, 'spool.sqlite'),
  backendUrl: 'http://127.0.0.1:1',
};
const pc = await buildApp(config);
await pc.app.listen({ host: '127.0.0.1', port: 0 });
const pcOrigin = `http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}`;
config.execution.backendUrl = pcOrigin;
const spool = new Spool(config.execution.spoolPath);
const delivery = new Delivery(spool, {
  url: pcOrigin,
  id: 'local',
  token: config.collectors.local,
  machine: 'Browser fixture PC',
});
let flushing = false;
const collector = setInterval(async () => {
  if (flushing) return;
  flushing = true;
  try {
    await delivery.flush();
  } finally {
    flushing = false;
  }
}, 100);
pc.store.heartbeat('local', 'Browser fixture PC', 0, 0);
const catalog = new SessionStore(pc.store),
  sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
catalog.ingest(
  'local',
  randomUUID(),
  [
    {
      id: sessionId,
      title: 'Fixture saved session',
      preview: 'Browser test fixture',
      project: 'Fixture project',
      machine: 'Browser fixture PC',
      cwd: dir,
      source: 'exec',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      archived: false,
    },
  ],
  true,
);
const browser = await chromium.launch({ headless: true });
mkdirSync('artifacts', { recursive: true });
const calls = () =>
  existsSync(join(dir, 'calls'))
    ? readFileSync(join(dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((v) => JSON.parse(v))
    : [];
try {
  // Enable through the PC UI, with its normal local operator authentication.
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const setup = await desktop.newPage();
  await setup.route('http://127.0.0.1:7878/**', (r) => r.abort());
  await setup.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === relay.origin && url.pathname === '/auth/github/start') {
      const response = await route.fetch({ maxRedirects: 0 });
      return route.fulfill({
        response,
        headers: {
          ...response.headers(),
          location: github.authorize(response.headers().location, { id: 101, login: 'alice' }),
        },
      });
    }
    return [relay.origin, pcOrigin].includes(url.origin) ? route.continue() : route.abort();
  });
  await setup.goto(relay.origin);
  await setup.getByRole('link', { name: 'Sign in with GitHub', exact: true }).click();
  await expect(setup.getByText('@alice', { exact: true })).toBeVisible();
  await setup.getByLabel('Service address', { exact: true }).fill(pcOrigin);
  await setup.getByLabel('Dashboard password', { exact: true }).fill(config.viewerPassword);
  await setup.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await expect(setup.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await setup.getByRole('button', { name: 'Machines', exact: true }).click();
  await setup.getByLabel('Relay website', { exact: true }).fill(relay.origin);
  await setup.getByRole('button', { name: 'Connect this PC to my account', exact: true }).click();
  await expect(setup.getByRole('button', { name: 'Approve @alice', exact: true })).toBeVisible({
    timeout: 15000,
  });
  expect(pc.remote.status().enabled).toBe(false);
  await setup.screenshot({ path: 'artifacts/account-pair-approval.png', fullPage: true });
  await setup.getByRole('button', { name: 'Approve @alice', exact: true }).click();
  await expect(setup.getByText('Connected to the relay', { exact: true })).toBeVisible({
    timeout: 15000,
  });
  await setup.screenshot({ path: 'artifacts/remote-pc-setup.png', fullPage: true });
  // Phone can only reach the public relay origin. There is no route to the PC.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await phone.newPage(),
    errors: string[] = [],
    apiOrigins = new Set<string>();
  let legacyCatalog = false;
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/api/')) apiOrigins.add(url.origin);
    if (legacyCatalog && url.origin === relay.origin && url.pathname.endsWith('/api/sessions')) {
      url.searchParams.delete('folder');
      const response = await route.fetch({ url: url.toString() });
      const body = await response.json();
      delete body.folders;
      return route.fulfill({ response, json: body });
    }
    if (url.origin === relay.origin && url.pathname === '/auth/github/start') {
      const response = await route.fetch({ maxRedirects: 0 });
      return route.fulfill({
        response,
        headers: {
          ...response.headers(),
          location: github.authorize(response.headers().location, { id: 101, login: 'alice' }),
        },
      });
    }
    return url.origin === relay.origin ? route.continue() : route.abort();
  });
  await page.goto(relay.origin);
  await page.getByRole('link', { name: 'Remote control →', exact: true }).click();
  await page.getByRole('link', { name: 'Sign in with GitHub', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Open Browser fixture PC', exact: true }),
  ).toBeVisible();
  const accountCookie = (await phone.cookies()).find(
    (cookie) => cookie.name === 'dev_codex_account',
  )!;
  expect(accountCookie.expires).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
  // A failed status request must preserve the account already shown in this tab.
  await page.route(`${relay.origin}/remote/status`, (route) => route.abort(), { times: 1 });
  const failedStatus = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url() === `${relay.origin}/remote/status`,
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await failedStatus;
  await page.waitForTimeout(100);
  await expect(page.getByText('@alice', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Account sign-in is not configured on this website yet.'),
  ).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/account-phone-machines.png' });
  await page.getByRole('button', { name: 'Open Browser fixture PC', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect(page.locator('.feed-status')).toHaveText('Updates every 15 seconds');
  // Simulate an older account session approaching its 12-hour deadline.
  const accountHash = createHash('sha256').update(accountCookie.value).digest('hex');
  await relay.db
    .prepare('UPDATE sessions SET expires_at=? WHERE hash=?')
    .bind(Date.now() + 3600000, accountHash)
    .run();
  await expect(
    page.getByText(
      'Dashboard connection interrupted. Showing the last received state while reconnecting.',
      { exact: true },
    ),
  ).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect
    .poll(
      async () =>
        (await relay.db
          .prepare('SELECT expires_at FROM sessions WHERE hash=?')
          .bind(accountHash)
          .first<{ expires_at: number }>())!.expires_at,
    )
    .toBeGreaterThan(Date.now() + 29 * 86400000);
  expect(
    (await phone.cookies()).find((cookie) => cookie.name === 'dev_codex_account')!.expires,
  ).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByLabel('Task title', { exact: true }).fill('Phone relay fixture');
  await page.getByLabel('Working directory', { exact: true }).fill(dir);
  await page.getByLabel('Your prompt', { exact: true }).fill('Verify the relay fixture.');
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('fast');
  await page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }).check();
  await page.getByRole('checkbox', { name: 'Allow this run outside a Git repository' }).check();
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await until(() => calls().length === 1, 'Phone did not submit the fixture task');
  expect(calls()[0].args).toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(calls()[0].args).toContain('model_reasoning_effort="high"');
  expect(calls()[0].cwd).toBe(dir);
  expect(calls()[0].serviceTier).toBe('fast');
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Phone relay fixture', exact: true })).toBeVisible({
    timeout: 10000,
  });
  await expect(
    page.getByText('Turn ended · review outcome', { exact: true }).first(),
  ).toBeVisible();
  await page.screenshot({ path: 'artifacts/remote-phone-dashboard.png', fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(1);
  legacyCatalog = true;
  await page.getByRole('button', { name: 'Refresh list', exact: true }).click();
  await expect(page.locator('.session-list')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await expect(page.locator('.location-options .location-option')).toHaveCount(1);
  await expect(page.locator('.location-options .location-option')).toContainText('1 sessions');
  await page.locator('.location-options .location-option').click();
  await expect(page.locator('.session-row')).toHaveCount(1);
  await expect(page.locator('.session-list')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await page.getByRole('button', { name: 'All locations 1 sessions', exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page
    .locator('.session-row')
    .filter({ has: page.getByRole('button', { name: 'Phone relay fixture', exact: true }) })
    .getByRole('button', { name: 'Reply', exact: true })
    .click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Continue this fixture session.');
  await expect(
    page.getByText('Reply settings: Bypass on · Non-Git allowed', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await until(() => calls().length === 2, 'Phone did not resume the fixture session');
  expect(calls()[1].args).toContain('resume');
  expect(calls()[1].args).toContain(sessionId);
  expect(calls()[1].serviceTier).toBe('fast');
  expect(calls()[1].args).toContain('--dangerously-bypass-approvals-and-sandbox');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await until(
    () =>
      pc.store.snapshot(35000).tasks[0]?.status === 'review' &&
      Number(spool.db.prepare('SELECT active FROM runs LIMIT 1').get()?.active) === 0,
    'Fixture run did not finish',
  );
  const taskId = pc.store.snapshot(35000).tasks[0].id;
  await until(
    () =>
      pc.store.task(taskId)!.lastSeq ===
      Number(spool.db.prepare('SELECT seq FROM runs WHERE id=?').get(taskId)!.seq),
    'Latest events were not delivered',
  );
  await page.reload();
  const taskCard = page.locator(`[data-task-id="${taskId}"]:visible`);
  await expect(taskCard.getByRole('button', { name: 'Done', exact: true })).toBeEnabled({
    timeout: 10000,
  });
  await taskCard.getByRole('button', { name: 'Follow up', exact: true }).click();
  await expect(
    page.getByText('Reply settings: Bypass on · Non-Git allowed', { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: 'artifacts/reply-settings-mobile.png' });
  await page.getByText('Session settings', { exact: true }).click();
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('fast');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('default');
  await page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }).uncheck();
  await page.getByRole('checkbox', { name: 'Allow this run outside a Git repository' }).uncheck();
  await page.getByLabel('Sandbox', { exact: true }).selectOption('read-only');
  await page
    .getByLabel('Your prompt', { exact: true })
    .fill('Continue with the overrides disabled.');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await until(() => calls().length === 3, 'Updated reply settings were not submitted');
  expect(calls()[2].args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(calls()[2].args).not.toContain('--skip-git-repo-check');
  expect(calls()[2].args).toContain('read-only');
  expect(calls()[2].serviceTier).toBeNull();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await until(
    () =>
      Number(spool.db.prepare('SELECT active FROM runs WHERE id=?').get(taskId)!.active) === 0 &&
      pc.store.task(taskId)!.lastSeq ===
        Number(spool.db.prepare('SELECT seq FROM runs WHERE id=?').get(taskId)!.seq),
    'Changed-settings run did not finish syncing',
  );
  await page.reload();
  await taskCard.getByRole('button', { name: 'Follow up', exact: true }).click();
  await expect(
    page.getByText('Reply settings: Bypass off · Git check on · Read only', { exact: true }),
  ).toBeVisible();
  await page.getByText('Session settings', { exact: true }).click();
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('default');
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('');
  await expect(
    page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }),
  ).not.toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: 'Allow this run outside a Git repository' }),
  ).not.toBeChecked();
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  const evidenceBefore = pc.store.task(taskId)!;
  const doneReply = page.waitForResponse(
    (r) => r.url().endsWith('/review') && r.request().method() === 'POST',
  );
  await taskCard.getByRole('button', { name: 'Done', exact: true }).click();
  const doneResponse = await doneReply;
  expect(doneResponse.status(), JSON.stringify(await doneResponse.json())).toBe(200);
  await expect(taskCard).toHaveCount(0);
  await expect(
    page.getByText('Browser fixture PC: Marked done. Your task history is saved.', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'View Finished', exact: true }).click();
  await expect(taskCard.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();
  await page.screenshot({ path: 'artifacts/done-mobile.png', fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: /^Finished/ }).click();
  await expect(taskCard.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();
  expect(pc.store.task(taskId)!.outcome).toBe(evidenceBefore.outcome);
  expect(pc.store.task(taskId)!.endedAt).toBe(evidenceBefore.endedAt);
  await taskCard.getByRole('button', { name: 'Reopen', exact: true }).click();
  await page.getByRole('button', { name: 'View Active', exact: true }).click();
  await expect(taskCard.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  expect(calls()).toHaveLength(3);
  // The same control is available inside task details on the local desktop.
  await setup.getByRole('button', { name: /^Overview/ }).click();
  const desktopCard = setup.locator(`[data-task-id="${taskId}"]`);
  await expect(desktopCard.locator('.stage strong')).toHaveText('Reopened for review');
  await desktopCard.getByRole('button', { name: 'View details', exact: true }).click();
  await setup.getByRole('dialog').getByRole('button', { name: 'Done', exact: true }).click();
  await expect(setup.getByRole('dialog')).toHaveCount(0);
  await expect(desktopCard).toHaveCount(0);
  await setup.getByRole('button', { name: 'View Finished', exact: true }).click();
  await desktopCard.getByRole('button', { name: 'Reopen', exact: true }).click();
  await setup.getByRole('button', { name: 'View Active', exact: true }).click();
  await setup.screenshot({ path: 'artifacts/done-desktop.png', fullPage: true });
  await setup.getByRole('button', { name: 'Machines', exact: true }).click();
  await expect(taskCard).toBeVisible({ timeout: 10000 });
  pc.remote.stop();
  await expect(taskCard).toContainText('Offline · Last received', { timeout: 15000 });
  await expect(taskCard.getByRole('button', { name: 'View details' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Phone relay fixture', exact: true })).toBeVisible({
    timeout: 10000,
  });
  pc.remote.start();
  await expect(taskCard.getByRole('button', { name: 'View details' })).toBeEnabled({
    timeout: 15000,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(
    await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage)),
  ).not.toContain('dev_codex_account');
  expect(await page.evaluate(() => document.cookie)).not.toContain('codex_account');
  expect([...apiOrigins]).toEqual([relay.origin]);
  await setup.getByRole('button', { name: 'Disable remote access', exact: true }).click();
  await expect(
    page.getByText('This PC is no longer available to your account.', { exact: false }),
  ).toBeVisible({
    timeout: 15000,
  });
  await expect(
    page.getByRole('button', { name: 'Open Browser fixture PC', exact: true }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
  console.log(
    'Account browser PASS: GitHub sign-in fixture, explicit PC account approval, phone access without LAN, refresh, bounded updates, new/resume, folder/model/reasoning/bypass, Done/Reopen without execution, reconnect, revocation and private browser storage. Worker/HTTP/WebSocket are real local transports; Codex is a fixture.',
  );
} finally {
  clearInterval(collector);
  await until(() => !flushing, 'Collector did not finish its last delivery');
  await browser.close();
  await pc.app.close();
  await relay.mf.dispose();
  spool.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
}
