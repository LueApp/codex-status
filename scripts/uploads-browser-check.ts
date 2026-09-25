import { chromium, expect } from '@playwright/test';
import { buildApp } from '../src/server/app.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'upload-browser-'));
const folder = join(dir, 'sample');
mkdirSync(join(folder, 'nested'), { recursive: true });
for (let i = 0; i < 12; i++) writeFileSync(join(folder, 'nested', `${i}.txt`), `file ${i}`);
const password = randomUUID();
const collectorToken = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  dbPath: ':memory:',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { test: collectorToken },
  webRoot: resolve('web-dist'),
  execution: {
    enabled: true,
    collectorId: 'test',
    collectorToken,
    machine: 'Test machine',
    spoolPath: join(dir, 'spool'),
    backendUrl: 'http://127.0.0.1:1',
  },
});
await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/auth', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: { ...(await response.json()), canConfigureModels: false, canBrowseDirectories: false },
    });
  });
  let submitted: any;
  await page.route('**/api/executions', async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ json: { id: submitted.id, status: 'starting', taskId: null } });
  });
  let lostResponse = false;
  let firstChunkRequests = 0;
  let cancelNext = false;
  let chunkReached: (() => void) | undefined;
  let releaseChunk: (() => void) | undefined;
  await page.route('**/api/uploads/*/chunk', async (route) => {
    if (cancelNext) {
      await new Promise<void>((resolve) => {
        releaseChunk = resolve;
        chunkReached?.();
      });
      await route.abort();
      return;
    }
    if (route.request().postDataJSON().offset === 0) firstChunkRequests++;
    const response = await route.fetch();
    if (!lostResponse) {
      lostResponse = true;
      await route.fulfill({ status: 503, json: { error: 'Simulated lost upload response' } });
    } else await route.fulfill({ response });
  });
  await page.goto(`http://127.0.0.1:${(app.server.address() as { port: number }).port}`);
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill(dir);
  await page.getByLabel('Your prompt').fill('Inspect the uploaded folder and file');
  const picker = page.getByLabel('Choose attachments');
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 17, 29);
  await picker.setInputFiles({
    name: 'large.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes,
  });
  await expect(page.getByRole('button', { name: 'Run task', exact: true })).toBeDisabled();
  await expect(page.getByLabel('Saved upload location')).toHaveCount(1, { timeout: 20000 });
  const location = await page.getByLabel('Saved upload location').inputValue();
  expect(readFileSync(join(fileURLToPath(location), 'large.bin'))).toEqual(bytes);
  expect(firstChunkRequests).toBe(2);
  await page.getByLabel('Choose folder', { exact: true }).setInputFiles(folder);
  await expect(page.getByLabel('Saved upload location')).toHaveCount(2);
  const folderLocation = await page.getByLabel('Saved upload location').nth(1).inputValue();
  expect(readFileSync(join(fileURLToPath(folderLocation), 'sample/nested/11.txt'), 'utf8')).toBe(
    'file 11',
  );

  // Cancelling an in-flight transfer restores sending and deletes its reservation.
  cancelNext = true;
  const reached = new Promise<void>((resolve) => {
    chunkReached = resolve;
  });
  await picker.setInputFiles({
    name: 'cancel.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(2 * 1024 * 1024),
  });
  await reached;
  await page.getByRole('button', { name: 'Cancel transfer' }).click();
  releaseChunk?.();
  await expect(page.getByRole('alert')).toContainText('cancelled');
  await expect(page.getByRole('button', { name: 'Run task', exact: true })).toBeEnabled();
  await expect
    .poll(() => Number(store.db.prepare('SELECT count(*) AS n FROM uploads').get()!.n))
    .toBe(2);
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await expect(page.getByText('Run accepted', { exact: true })).toBeVisible();
  expect(submitted.uploadIds).toHaveLength(2);
  expect(submitted.attachments).toBeUndefined();
  expect(JSON.stringify(submitted).length).toBeLessThan(2000);
  expect(errors).toEqual([]);
  console.log(
    'Large upload browser checks passed: 9 MiB file, 12-file folder, lost-response retry, cancellation, saved URLs, references-only submission.',
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
