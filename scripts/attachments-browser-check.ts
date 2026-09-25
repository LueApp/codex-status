import { chromium, expect } from '@playwright/test';
import { buildApp } from '../src/server/app.js';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
const folderRoot = mkdtempSync(join(tmpdir(), 'folder-browser-'));
const folder = join(folderRoot, 'sample');
mkdirSync(join(folder, 'nested'), { recursive: true });
writeFileSync(join(folder, 'nested', 'notes.txt'), 'nested content');

const password = randomUUID();
const { app } = await buildApp({
  mode: 'local',
  dbPath: ':memory:',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { test: randomUUID() },
  webRoot: resolve('web-dist'),
});
await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.route('**/api/auth', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: { ...(await response.json()), canExecute: true, canAttachFiles: true },
    });
  });
  let submitted: any;
  await page.route('**/api/executions', async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ json: { id: submitted.id, status: 'starting', taskId: null } });
  });
  await page.goto(`http://127.0.0.1:${(app.server.address() as { port: number }).port}`);
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill('/tmp');
  await page.getByLabel('Your prompt').fill('Inspect these files');
  const picker = page.getByLabel('Choose attachments');
  await picker.setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello'),
  });
  await expect(page.getByRole('button', { name: 'Remove notes.txt' })).toBeVisible();
  await page.getByLabel('Your prompt').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(
        [
          Uint8Array.from(
            atob(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=',
            ),
            (char) => char.charCodeAt(0),
          ),
        ],
        'pasted.png',
        { type: 'image/png' },
      ),
    );
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
    );
  });
  await expect(page.locator('.attachment-list img')).toHaveCount(1);
  await expect
    .poll(() =>
      page
        .locator('.attachment-list img')
        .evaluate((img) => (img as HTMLImageElement).naturalWidth),
    )
    .toBe(1);
  await page.locator('.attachment-area').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['drop'], 'dropped.csv', { type: 'text/csv' }));
    element.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  });
  await expect(page.getByRole('button', { name: 'Remove dropped.csv' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove dropped.csv' }).click();
  await picker.setInputFiles({
    name: 'large.txt',
    mimeType: 'text/plain',
    buffer: Buffer.alloc(4 * 1024 * 1024 + 1),
  });
  await expect(page.getByRole('alert')).toContainText('4 MiB');
  await expect(page.locator('.attachment-list li')).toHaveCount(2);
  await page.getByLabel('Choose folder', { exact: true }).setInputFiles(folder);
  await expect(page.getByRole('button', { name: 'Remove sample/nested/notes.txt' })).toBeVisible();
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await expect(page.getByText('Run accepted', { exact: true })).toBeVisible();
  expect(submitted.attachments.map((item: any) => item.name)).toEqual([
    'notes.txt',
    'pasted.png',
    'notes.txt',
  ]);
  expect(Buffer.from(submitted.attachments[0].data, 'base64').toString()).toBe('hello');
  expect(submitted.attachments[2].relativePath).toBe('sample/nested/notes.txt');
  expect(Buffer.from(submitted.attachments[2].data, 'base64').toString()).toBe('nested content');
  console.log(
    'Attachment browser checks passed: selection, paste, drop, removal, limits, nested folder selection and submission.',
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(folderRoot, { recursive: true, force: true });
}
