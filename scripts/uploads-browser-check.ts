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

  // Model a browser that supplies directory entries but no flat clipboard files.
  await page.getByLabel('Your prompt').evaluate((element) => {
    const entry = {
      name: 'clipboard-folder',
      isDirectory: true,
      createReader() {
        let read = false;
        return {
          readEntries(done: (entries: unknown[]) => void) {
            done(
              read
                ? []
                : [
                    {
                      name: 'note.txt',
                      isFile: true,
                      file(doneFile: (file: File) => void) {
                        doneFile(new File(['pasted folder'], 'note.txt', { type: 'text/plain' }));
                      },
                    },
                  ],
            );
            read = true;
          },
        };
      },
    };
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [
          {
            kind: 'file',
            webkitGetAsEntry() {
              return entry;
            },
            getAsFile() {
              return null;
            },
          },
        ],
        files: [],
        types: ['Files'],
      },
    });
    element.dispatchEvent(event);
  });
  await expect(page.getByLabel('Saved upload location')).toHaveCount(3);
  const pastedLocation = await page.getByLabel('Saved upload location').nth(2).inputValue();
  expect(
    readFileSync(join(fileURLToPath(pastedLocation), 'clipboard-folder/note.txt'), 'utf8'),
  ).toBe('pasted folder');
  await page
    .getByRole('button', { name: /^Remove transfer/ })
    .nth(2)
    .click();
  await expect(page.getByLabel('Saved upload location')).toHaveCount(2);
  await page.getByLabel('Your prompt').evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'file:///some/copied/folder');
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
    element.dispatchEvent(event);
    if (event.defaultPrevented) throw new Error('Text path paste must not be blocked');
  });
  await expect(page.getByRole('alert')).toContainText('Use Attach folder');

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
    'Large upload browser checks passed: 9 MiB file, 12-file folder, simulated clipboard folder and inaccessible-path guidance, lost-response retry, cancellation, saved URLs, references-only submission.',
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
