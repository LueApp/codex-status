import { chromium, expect } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { SessionStore } from '../src/server/sessions.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-response-image-browser-'));
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xkAAAAASUVORK5CYII=',
  'base64',
);
writeFileSync(join(dir, 'picture.png'), png);
const password = randomUUID(),
  token = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  dbPath: join(dir, 'backend.sqlite'),
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { local: token },
  webRoot: resolve('web-dist'),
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
const taskId = spool.start({
  kind: 'created',
  title: 'Image test',
  objective: 'Show a picture',
  project: 'fixture',
  machine: 'fixture',
  demo: false,
  workingDirectory: dir,
});
spool.enqueue(taskId, {
  kind: 'progress',
  text: `Here is the image: ![Comparison](${join(dir, 'picture.png')}) and ![External](https://tracker.invalid/picture.png)`,
});
store.ingest('local', spool.batch());
const sessionId = randomUUID(),
  now = new Date().toISOString();
const sessions = new SessionStore(store);
sessions.ingest(
  'local',
  randomUUID(),
  [
    {
      id: sessionId,
      title: 'Image session',
      preview: 'A response',
      project: 'fixture',
      cwd: dir,
      machine: 'fixture',
      source: 'cli',
      createdAt: now,
      updatedAt: now,
      archived: false,
    },
  ],
  true,
);
const timer = setInterval(() => {
  for (const job of sessions.poll('local'))
    sessions.finish(
      'local',
      job.id,
      {
        entries: [
          {
            id: 'message',
            turnId: 'turn',
            kind: 'assistant',
            text: '![Session picture](picture.png)',
            at: now,
            truncated: false,
          },
        ],
        nextCursor: null,
        readAt: now,
      },
      null,
    );
}, 100);
await app.listen({ host: '127.0.0.1', port: 0 });
const { port } = app.server.address() as { port: number };
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const largeImage = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 800;
    canvas.getContext('2d')!.fillRect(0, 0, 1600, 800);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  writeFileSync(join(dir, 'picture.png'), Buffer.from(largeImage, 'base64'));
  let externalRequests = 0;
  await page.route('https://tracker.invalid/**', (route) => {
    externalRequests++;
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${port}`);
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  await page
    .locator(`[data-task-id="${taskId}"]`)
    .getByRole('button', { name: 'View details' })
    .click();
  const summary = page.locator('.detail-summary');
  await expect(
    summary.getByRole('button', { name: 'Show image: Comparison' }).first(),
  ).toBeVisible();
  await expect(summary.locator('img')).toHaveCount(0);
  await summary.getByRole('button', { name: 'Show image: Comparison' }).first().click();
  const image = summary.getByRole('img', { name: 'Comparison' });
  await expect(image).toBeVisible();
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1600);
  // The task view refreshes on the clock and on incoming events. The image must stay open.
  await page.waitForTimeout(2500);
  await expect(image).toBeVisible();
  spool.enqueue(taskId, { kind: 'notice', text: 'An unrelated update arrived.' });
  store.ingest('local', spool.batch());
  await page.getByRole('button', { name: /Expand exchange/ }).click();
  await expect(page.getByText('An unrelated update arrived.')).toBeVisible();
  await expect(image).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const enlarge = summary.getByRole('button', { name: 'Enlarge image' });
  await enlarge.click();
  const viewer = page.getByRole('dialog', { name: 'Comparison' });
  await expect(viewer).toBeVisible();
  await viewer.getByRole('button', { name: '100%' }).click();
  await expect(viewer.getByRole('img', { name: 'Comparison' })).toHaveCSS('width', '1600px');
  expect(
    await viewer
      .locator('.image-viewer-canvas')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true);
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(viewer.getByText('125%', { exact: true })).toBeVisible();
  await expect(viewer.getByRole('img', { name: 'Comparison' })).toHaveCSS('width', '2000px');
  await viewer.getByRole('button', { name: 'Fit', exact: true }).click();
  await expect(viewer.getByRole('button', { name: 'Fit', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(enlarge).toBeFocused();
  await expect(image).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  spool.enqueue(taskId, { kind: 'progress', text: 'A different picture: ![New picture](new.png)' });
  store.ingest('local', spool.batch());
  await expect(
    summary.getByRole('button', { name: 'Show image: New picture' }).first(),
  ).toBeVisible();
  await expect(summary.getByRole('img', { name: 'New picture' })).toHaveCount(0);
  expect(externalRequests).toBe(0);
  await page.getByRole('button', { name: 'Close details' }).click();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page.getByRole('button', { name: 'View session →', exact: true }).click();
  await page.getByRole('button', { name: /Expand exchange/ }).click();
  await page.getByRole('button', { name: 'Show image: Session picture' }).click();
  await expect(page.getByRole('img', { name: 'Session picture' })).toBeVisible();
  console.log(
    'Response image browser PASS: task and saved-session images load only on request; external image is not fetched.',
  );
} finally {
  clearInterval(timer);
  await browser.close();
  spool.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
