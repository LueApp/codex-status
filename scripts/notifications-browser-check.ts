import { chromium, expect } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import type { EventData } from '../src/shared/events.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-notifications-'));
const password = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { test: randomUUID() },
  dbPath: join(dir, 'test.sqlite'),
  webRoot: resolve('web-dist'),
});
const id = randomUUID();
let seq = 0;
function ingest(data: EventData) {
  store.ingest('test', [
    { version: 1, id: randomUUID(), taskId: id, seq: ++seq, at: new Date().toISOString(), data },
  ]);
}
ingest({
  kind: 'created',
  title: 'Notification fixture',
  objective: 'Check alerts',
  project: 'fixture',
  machine: 'Test PC',
  demo: false,
});
await app.listen({ host: '127.0.0.1', port: 0 });
const { port } = app.server.address() as { port: number };
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext();
  await context.addInitScript({
    content: `
    const state = { permission: localStorage.getItem('codex-status-desktop-notifications') === '1' ? 'granted' : 'default', requests: 0, notifications: [] };
    window.__notificationState = state;
    class FakeNotification {
      static get permission() { return state.permission; }
      static async requestPermission() { state.requests++; state.permission = 'granted'; return 'granted'; }
      constructor(title, options) {
        if (state.shouldThrow) throw new Error('Delivery failed');
        this.title = title; this.options = options; state.notifications.push(this);
      }
      close() { this.closed = true; }
    }
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
  `,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`);
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  const card = page.locator(`[data-task-id="${id}"]`);
  await expect(card).toBeVisible();
  const count = () => page.evaluate(() => (window as any).__notificationState.notifications.length);
  expect(await count()).toBe(0);
  expect(await page.evaluate(() => (window as any).__notificationState.requests)).toBe(0);
  await page.getByRole('button', { name: 'Desktop notifications: Off', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Desktop notifications: On', exact: true }),
  ).toBeVisible();
  ingest({ kind: 'turn-ended', failed: false });
  await expect.poll(count).toBe(1);
  expect(
    await page.evaluate(() => (window as any).__notificationState.notifications[0].options.body),
  ).toContain('Turn ended · review outcome: Notification fixture\nTest PC');
  await page.evaluate(() => (window as any).__notificationState.notifications[0].onclick());
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Close details' }).click();
  ingest({ kind: 'run-ended', exitCode: 0, interrupted: false });
  await expect(card.locator('.stage')).toContainText('Turn ended');
  ingest({ kind: 'started' });
  await expect(card.locator('.badge')).toHaveText('In progress');
  expect(await count()).toBe(1);
  const otherId = randomUUID();
  const otherEvent = (seq: number, data: EventData) =>
    store.ingest('test', [
      {
        version: 1,
        id: randomUUID(),
        taskId: otherId,
        seq,
        at: new Date().toISOString(),
        data,
      },
    ]);
  const firstCard = page.locator('.task-card:visible').first();
  otherEvent(1, {
    kind: 'created',
    title: 'Second session',
    objective: 'Check order',
    project: 'fixture',
    machine: 'Test PC',
    demo: false,
  });
  await expect(firstCard).toHaveAttribute('data-task-id', otherId);
  ingest({ kind: 'user-message', text: 'Live direction' });
  await expect(firstCard).toHaveAttribute('data-task-id', id);
  otherEvent(2, { kind: 'progress', text: 'Background progress on the second session' });
  await expect(page.locator(`[data-task-id="${otherId}"]`)).toContainText(
    'Background progress on the second session',
  );
  await expect(firstCard).toHaveAttribute('data-task-id', id);
  ingest({ kind: 'run-ended', exitCode: null, interrupted: false, stopped: true });
  await expect.poll(count).toBe(2);
  await page.reload();
  await expect(
    page.getByRole('button', { name: 'Desktop notifications: On', exact: true }),
  ).toBeVisible();
  await expect(card.locator('.badge')).toHaveText('Stopped');
  expect(await count()).toBe(0);
  await page.getByRole('button', { name: 'Send test notification', exact: true }).click();
  expect(await count()).toBe(1);
  await expect(page.getByText(/Notification requested/)).toBeVisible();
  await page.evaluate(() => (window as any).__notificationState.notifications[0].onshow());
  await expect(page.getByText('Notification sent to your desktop.')).toBeVisible();
  await page.getByRole('button', { name: 'Desktop notifications: On', exact: true }).click();
  ingest({ kind: 'started' });
  await expect(card.locator('.badge')).toHaveText('In progress');
  ingest({ kind: 'turn-ended', failed: true });
  await expect(page.getByRole('button', { name: /^Finished/ })).toContainText('1');
  expect(await count()).toBe(1);
  await page.evaluate(() => {
    (window as any).__notificationState.permission = 'denied';
    (Notification as any).requestPermission = async () => 'denied';
  });
  await page.getByRole('button', { name: 'Desktop notifications: Off', exact: true }).click();
  await expect(page.getByText(/Notifications are blocked/)).toBeVisible();
  expect(errors).toEqual([]);

  // Exercise remote polling with a hidden tab; disabling alerts restores pausing.
  await page.evaluate(() => localStorage.setItem('codex-status-desktop-notifications', '1'));
  ingest({ kind: 'started' });
  const remotePage = await context.newPage();
  await remotePage.clock.install();
  const device = 'a'.repeat(32);
  await remotePage.addInitScript({
    content: `
    sessionStorage.setItem('codex-status-active-device', '${device}');
    Object.defineProperty(document, 'hidden', { get: () => true });
  `,
  });
  await remotePage.route(`**/remote/machines/${device}/api/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith('/auth')
      ? { authenticated: true, mode: 'local', remote: true }
      : path.endsWith('/snapshot')
        ? store.snapshot(35000)
        : {};
    await route.fulfill({ json: body });
  });
  await remotePage.route('**/remote/status', (route) =>
    route.fulfill({ json: { configured: true, accountPairing: true } }),
  );
  await remotePage.route('**/remote/account', (route) =>
    route.fulfill({
      json: {
        configured: true,
        user: { id: 'github:101', login: 'fixture' },
        machines: [{ id: device, name: 'Test PC', online: true }],
      },
    }),
  );
  await remotePage.goto(`http://127.0.0.1:${port}`);
  await expect(remotePage.locator(`[data-task-id="${id}"] .badge`)).toHaveText('In progress');
  ingest({ kind: 'run-ended', exitCode: null, interrupted: true });
  await remotePage.clock.fastForward(16000);
  await expect
    .poll(
      () => remotePage.evaluate(() => (window as any).__notificationState.notifications.length),
      { timeout: 10000 },
    )
    .toBe(1);
  // Both lifecycle events happen before the next poll: no running snapshot is seen.
  ingest({ kind: 'started' });
  ingest({ kind: 'turn-ended', failed: false });
  ingest({ kind: 'run-ended', exitCode: 0, interrupted: false });
  await remotePage.clock.fastForward(16000);
  await expect
    .poll(
      () => remotePage.evaluate(() => (window as any).__notificationState.notifications.length),
      { timeout: 10000 },
    )
    .toBe(2);
  await expect(remotePage.locator(`[data-task-id="${id}"] .badge`)).toHaveText('Review outcome');
  await remotePage.evaluate(() => {
    (window as any).__notificationState.shouldThrow = true;
  });
  await remotePage.getByRole('button', { name: 'Send test notification', exact: true }).click();
  await expect(remotePage.getByText(/Notification delivery failed/)).toBeVisible();
  await remotePage.getByRole('button', { name: 'Desktop notifications: On', exact: true }).click();
  await expect(remotePage.locator('.feed-status')).toHaveText('Updates paused while hidden');
  console.log(
    'Notifications browser PASS: opt-in permission, turn ending, stop, click-to-open, resume, reload, disable, denied permission, delivery test/error and remote background polling with skipped run snapshots. OS delivery uses a mock.',
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
