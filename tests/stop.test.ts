import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SignJWT } from 'jose';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 160; i++) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for execution');
}

test('stop targets a live execution, enforces operator access, and records actual exit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-stop-'));
  mkdirSync(join(dir, 'bin'));
  copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
  chmodSync(join(dir, 'bin', 'codex'), 0o700);
  const previousPath = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${previousPath}`;
  const config: AppConfig = {
    mode: 'local',
    dbPath: join(dir, 'server.sqlite'),
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: randomUUID() },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: '',
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
    },
  };
  config.execution!.collectorToken = config.collectors.local;
  if (process.env.CODEX_STATUS_STOP_BROWSER === '1') config.webRoot = resolve('web-dist');
  let pc = await buildApp(config);
  let browser: import('@playwright/test').Browser | undefined;
  let page: import('@playwright/test').Page | undefined;
  const spool = new Spool(config.execution!.spoolPath);
  const login = await pc.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: config.viewerPassword },
  });
  const headers = { authorization: `Bearer ${login.json().session}` };
  const records = async () =>
    (await pc.app.inject({ url: '/api/executions', headers })).json().executions;
  const flush = () => {
    const events = spool.batch();
    if (events.length) {
      pc.store.ingest('local', events);
      spool.ack(events.map((e) => e.id));
    }
  };
  const stop = (id: string, h = headers) =>
    pc.app.inject({ method: 'POST', url: `/api/executions/${id}/stop`, headers: h });
  try {
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      const launched = await pc.app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: {
          id,
          mode: 'new',
          cwd: dir,
          skipGitRepoCheck: true,
          prompt: index ? 'WAIT_FOR_STOP_RELEASE' : 'WAIT_FOR_STOP',
        },
      });
      assert.equal(launched.statusCode, 200, launched.body);
    }
    await until(
      async () => (await records()).filter((r: any) => r.status === 'running').length === 2,
    );
    flush();
    const tasks = (await pc.app.inject({ url: '/api/snapshot', headers })).json().tasks;
    assert.equal(tasks.length, 2);
    const firstTask = tasks.find((task: any) => task.stopControl?.id === ids[0]);
    assert.ok(firstTask);
    const initialLease = Number(
      spool.db.prepare('SELECT lease FROM runs WHERE id=?').get(firstTask.id)!.lease,
    );
    await until(
      async () =>
        Number(spool.db.prepare('SELECT lease FROM runs WHERE id=?').get(firstTask.id)!.lease) >
        initialLease,
    );
    spool.recover();
    assert.equal(
      spool
        .batch()
        .some((event) => event.data.kind === 'run-ended' && event.taskId === firstTask.id),
      false,
      'a live App Server run must keep its launcher lease',
    );
    assert.deepEqual(new Set(tasks.map((t: any) => t.stopControl.id)), new Set(ids));
    assert.deepEqual(new Set(tasks.map((t: any) => t.steerControl.id)), new Set(ids));
    assert.equal((await stop(ids[0], {} as typeof headers)).statusCode, 401);
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.sessionSecret));
    assert.equal((await stop(ids[0], { authorization: `Bearer ${viewer}` })).statusCode, 403);
    assert.equal(
      (
        await pc.app.inject({
          method: 'POST',
          url: `/api/executions/${ids[0]}/stop`,
          headers: { ...headers, origin: 'https://evil.invalid' },
        })
      ).statusCode,
      403,
    );
    assert.equal((await stop(randomUUID())).statusCode, 409);
    assert.equal(
      (
        await pc.app.inject({
          method: 'POST',
          url: `/api/executions/${ids[0]}/steer`,
          headers: {},
          payload: { prompt: 'bad' },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await pc.app.inject({
          method: 'POST',
          url: `/api/executions/${ids[0]}/steer`,
          headers,
          payload: { prompt: 'Keep the current scope.' },
        })
      ).statusCode,
      200,
    );
    await until(async () => {
      flush();
      return pc.store
        .timeline(firstTask.id)
        .events.some(
          (event) =>
            event.data.kind === 'user-message' && event.data.text === 'Keep the current scope.',
        );
    });
    if (process.env.CODEX_STATUS_STOP_BROWSER === '1') {
      const { chromium, expect } = await import('@playwright/test');
      await pc.app.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}`);
      await page.getByLabel('Dashboard password').fill(config.viewerPassword!);
      await page.getByRole('button', { name: 'Open dashboard' }).click();
      const task = tasks.find((t: any) => t.stopControl.id === ids[0]);
      const card = page.locator(`[data-task-id="${task.id}"]`);
      await expect(card.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(1);
      await expect(card.getByRole('button', { name: 'Send live input', exact: true })).toHaveCount(
        1,
      );
      await card.getByRole('button', { name: 'Send live input', exact: true }).click();
      const cardInput = card.getByRole('textbox', { name: 'Live input for current Codex turn' });
      await expect(cardInput).toBeVisible();
      const cardBox = await card.boundingBox();
      const cardInputBox = await cardInput.boundingBox();
      expect(cardBox && cardInputBox).toBeTruthy();
      expect(cardInputBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
      expect(cardInputBox!.x + cardInputBox!.width).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width,
      );
      await card.getByRole('button', { name: 'Close live input', exact: true }).click();
      await card.getByRole('button', { name: 'Stop', exact: true }).click();
    } else assert.equal((await stop(ids[0])).statusCode, 200);
    await until(
      async () => (await records()).find((r: any) => r.id === ids[0]).status === 'stopped',
    );
    assert.equal((await records()).find((r: any) => r.id === ids[1]).status, 'running');
    assert.equal((await stop(ids[0])).statusCode, 200, 'a stop retry remains harmless after exit');
    if (page) {
      const { expect } = await import('@playwright/test');
      const task = tasks.find((t: any) => t.stopControl.id === ids[1]);
      await page
        .locator(`[data-task-id="${task.id}"]`)
        .getByRole('button', { name: 'View details' })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Send live input', exact: true }).click();
      const detailInput = dialog.getByRole('textbox', {
        name: 'Live input for current Codex turn',
      });
      await expect(detailInput).toBeVisible();
      const detailBox = await dialog.boundingBox();
      const detailInputBox = await detailInput.boundingBox();
      expect(detailBox && detailInputBox).toBeTruthy();
      expect(detailInputBox!.x).toBeGreaterThanOrEqual(detailBox!.x);
      expect(detailInputBox!.x + detailInputBox!.width).toBeLessThanOrEqual(
        detailBox!.x + detailBox!.width,
      );
      const inputToggle = dialog.getByRole('button', { name: 'Close live input', exact: true });
      const toggleBox = await inputToggle.boundingBox();
      expect(detailInputBox!.y).toBeGreaterThan(toggleBox!.y);
      await inputToggle.click();
      await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(
        page.getByRole('dialog').getByRole('button', { name: 'Stopping…', exact: true }),
      ).toBeDisabled();
    } else assert.equal((await stop(ids[1])).statusCode, 200);
    assert.equal((await stop(ids[1])).statusCode, 200, 'pending stop retries are harmless');
    await until(async () => {
      flush();
      const first = (await pc.app.inject({ url: '/api/snapshot', headers })).json().tasks[0];
      return first.stopControl?.id === ids[1] && first.stopControl.stopping;
    });
    writeFileSync(join(dir, 'release-stop'), '');
    await until(async () => (await records()).every((r: any) => r.status === 'stopped'));
    flush();
    const ended = (await pc.app.inject({ url: '/api/snapshot', headers })).json().tasks;
    assert.ok(ended.every((t: any) => t.status === 'stopped' && t.endedAt && !t.stopControl));
    for (const task of ended) {
      assert.equal(task.stage, 'Stopped by user');
      assert.equal(
        pc.store.timeline(task.id).events.filter((e) => e.data.kind === 'run-ended').length,
        1,
      );
    }
    if (page) {
      const { expect } = await import('@playwright/test');
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, {
        timeout: 5000,
      });
      await expect(
        dialog.getByRole('button', { name: 'Send live input', exact: true }),
      ).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('button', { name: /^Active/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.locator('.task-card .badge.stopped')).toHaveCount(2);
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Send live input', exact: true })).toHaveCount(
        0,
      );
      await page.getByRole('button', { name: /^Finished/ }).click();
      await expect(page.locator('.task-card')).toHaveCount(0);
      await page.getByRole('button', { name: /^Active/ }).click();
      await page.getByRole('button', { name: 'Done', exact: true }).first().click();
      await expect(page.locator('.task-card .badge.stopped')).toHaveCount(1);
      await page.getByRole('button', { name: /^Finished/ }).click();
      await expect(page.locator('.task-card .badge.completed')).toHaveCount(1);
      await page.getByRole('button', { name: 'Reopen', exact: true }).click();
      await expect(page.locator('.task-card')).toHaveCount(0);
      await page.getByRole('button', { name: /^Active/ }).click();
      await expect(page.locator('.task-card')).toHaveCount(2);
      await expect(page.locator('.task-card .badge.stopped')).toHaveCount(1);
      await expect(page.locator('.task-card .badge.review')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Send live input', exact: true })).toHaveCount(
        0,
      );
    }
    assert.ok(allowedRemoteRequest('POST', `/api/executions/${ids[0]}/stop`));
    assert.ok(allowedRemoteRequest('POST', `/api/executions/${ids[0]}/steer`));
    assert.equal(allowedRemoteRequest('GET', `/api/executions/${ids[0]}/stop`), false);
    assert.equal(allowedRemoteRequest('POST', '/api/executions/not-an-id/stop'), false);
    const staleId = randomUUID();
    pc.store.db.prepare('INSERT INTO executions VALUES (?,?,?)').run(
      staleId,
      'fixture',
      JSON.stringify({
        id: staleId,
        mode: 'new',
        status: 'running',
        taskId: ended[0].id,
        createdAt: new Date().toISOString(),
        exitCode: null,
      }),
    );
    const savedPrompt = 'An interrupted launch\nwith its full submitted prompt.';
    pc.store.db.prepare('INSERT INTO execution_retry_drafts VALUES (?,?)').run(
      staleId,
      JSON.stringify({
        prompt: savedPrompt,
        promptChanged: false,
        uploadIds: [],
        reattachFiles: false,
      }),
    );
    pc.store.ingest(config.execution!.collectorId, [
      {
        version: 1,
        id: randomUUID(),
        taskId: ended[0].id,
        seq: pc.store.task(ended[0].id)!.lastSeq + 1,
        at: new Date().toISOString(),
        data: { kind: 'run-ended', exitCode: null, interrupted: true },
      },
    ]);
    await browser?.close();
    browser = undefined;
    await pc.app.close();
    pc = await buildApp(config);
    const restored = await pc.app.inject({
      url: `/api/executions?retryTaskId=${ended[0].id}`,
      headers,
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().retryDraft.prompt, savedPrompt);
    assert.equal((await records()).find((r: any) => r.id === staleId).status, 'unknown');
    assert.equal(
      (await stop(staleId)).statusCode,
      409,
      'persisted records never grant process control after restart',
    );
    assert.ok(
      (await pc.app.inject({ url: '/api/snapshot', headers }))
        .json()
        .tasks.every((t: any) => !t.stopControl),
    );
  } finally {
    writeFileSync(join(dir, 'release-stop'), '');
    for (const record of await records())
      if (['running', 'starting'].includes(record.status)) await stop(record.id);
    await until(async () =>
      (await records()).every((r: any) => !['running', 'starting'].includes(r.status)),
    );
    await browser?.close();
    await pc.app.close();
    spool.close();
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
