import { chromium, expect, type Locator } from '@playwright/test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { ClipboardError } from '../src/server/clipboard.js';
import { SessionStore } from '../src/server/sessions.js';
import type { TaskEvent } from '../src/shared/events.js';

const dir = mkdtempSync(join(tmpdir(), 'clipboard-browser-'));
const password = randomUUID(),
  sessionId = randomUUID(),
  taskId = randomUUID();
let reads = 0;
let respond: () => Promise<{ paths: string[]; backend: string }> = async () => ({
  paths: ['/home/fixture/original folder', '/home/fixture/second.txt'],
  backend: 'wayland',
});
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { local: 'c'.repeat(32) },
  dbPath: join(dir, 'test.sqlite'),
  webRoot: resolve('web-dist'),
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
      return respond();
    },
  },
});
new SessionStore(store).ingest(
  'local',
  randomUUID(),
  [
    {
      id: sessionId,
      title: 'Clipboard reply fixture',
      preview: 'Saved fixture',
      project: 'fixture',
      cwd: '/tmp',
      machine: 'fixture',
      source: 'cli',
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ],
  true,
);
const events: TaskEvent[] = [
  {
    version: 1,
    id: randomUUID(),
    taskId,
    seq: 1,
    at: new Date().toISOString(),
    data: {
      kind: 'created',
      title: 'Clipboard live fixture',
      objective: 'Test live path paste',
      project: 'fixture',
      machine: 'fixture',
      demo: false,
    },
  },
  {
    version: 1,
    id: randomUUID(),
    taskId,
    seq: 2,
    at: new Date().toISOString(),
    data: { kind: 'started' },
  },
];
store.ingest('local', events);
await app.listen({ host: '127.0.0.1', port: 0 });
const origin = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port;
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 950 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/auth', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        canConfigureModels: false,
        canRememberRunSettings: false,
        canUploadFiles: false,
        canBrowseDirectories: false,
      },
    });
  });
  await page.route('**/api/events', async (route) => {
    const snapshot = store.snapshot(35000);
    for (const task of snapshot.tasks)
      if (task.id === taskId) task.steerControl = { id: randomUUID(), available: true };
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n',
    });
  });
  let executions = 0;
  await page.route('**/api/executions', (route) => {
    if (route.request().method() === 'POST') executions++;
    return route.continue();
  });
  await page.goto(origin);
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  const input = page.getByLabel('Your prompt', { exact: true });
  await expect(
    page.getByText('Ctrl+Shift+V pastes copied file paths. Ctrl+V attaches files.'),
  ).toBeVisible();
  await input.fill('before | after');
  await input.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(7, 8));
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await input.focus();
  await page.keyboard.press('Control+Shift+V');
  await expect(input).toHaveValue(
    'before /home/fixture/original folder\n/home/fixture/second.txt after',
  );
  expect(reads).toBe(1);
  expect(executions).toBe(0);
  await expect(page.getByRole('button', { name: /^Remove / })).toHaveCount(0);

  async function nativePaste(field: Locator, files = false) {
    await field.evaluate((element, addFiles) => {
      element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
      const data = new DataTransfer();
      if (addFiles)
        data.items.add(new File(['not uploaded'], 'path-only.txt', { type: 'text/plain' }));
      element.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
      );
    }, files);
  }
  await nativePaste(input, true);
  await expect.poll(() => reads).toBe(2);
  await expect(page.getByRole('button', { name: 'Remove path-only.txt' })).toHaveCount(0);
  await input.fill('draft ');
  await page.evaluate(() => navigator.clipboard.writeText('ordinary text'));
  await input.focus();
  await page.keyboard.press('Control+Shift+V');
  await expect(input).toHaveValue('draft ordinary text');
  expect(reads).toBe(2);
  await input.evaluate((element) => {
    const data = new DataTransfer();
    data.items.add(new File(['attachment'], 'normal.txt', { type: 'text/plain' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
    );
  });
  await expect(page.getByRole('button', { name: 'Remove normal.txt' })).toBeVisible();
  expect(reads).toBe(2);

  respond = async () => {
    throw new ClipboardError('Fixture clipboard unavailable', 503);
  };
  await nativePaste(input);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Fixture clipboard unavailable' }),
  ).toBeVisible();
  await expect(input).toHaveValue('draft ordinary text');
  let release!: (value: { paths: string[]; backend: string }) => void;
  respond = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  await nativePaste(input);
  await expect(
    page.getByRole('status').filter({ hasText: 'Reading copied file paths' }),
  ).toBeVisible();
  await input.fill('newer draft');
  release({ paths: ['/tmp/stale'], backend: 'wayland' });
  await expect(page.getByRole('alert').filter({ hasText: 'Your draft changed' })).toBeVisible();
  await expect(input).toHaveValue('newer draft');
  respond = async () => ({ paths: ['/home/fixture/original folder'], backend: 'wayland' });
  await input.fill('x'.repeat(63999));
  await nativePaste(input);
  await expect(page.getByRole('alert').filter({ hasText: 'prompt length limit' })).toBeVisible();
  await expect(input).toHaveValue('x'.repeat(63999));
  expect(executions).toBe(0);

  await page.getByRole('button', { name: 'Close run form' }).click();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page
    .locator('.session-row')
    .filter({ hasText: 'Clipboard reply fixture' })
    .getByRole('button', { name: 'Reply', exact: true })
    .click();
  await nativePaste(input);
  await expect(input).toHaveValue('/home/fixture/original folder');
  await page.setViewportSize({ width: 390, height: 844 });
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/clipboard-reply-mobile.png' });
  await page.getByRole('button', { name: 'Close run form' }).click();
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  const card = page.locator('[data-task-id="' + taskId + '"]');
  await card.getByRole('button', { name: 'Send live input', exact: true }).click();
  const live = card.getByLabel('Live input for current Codex turn');
  await nativePaste(live);
  await expect(live).toHaveValue('/home/fixture/original folder');
  expect(errors).toEqual([]);
  console.log(
    'Clipboard browser PASS: new/reply/live prompts, shortcut and caret insertion, ordinary text, Ctrl+V attachments, no path uploads, error/stale-draft/length protection and mobile layout. Clipboard results and live controls are fixtures; no Codex task was launched.',
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
