import { chromium, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { SessionStore } from '../src/server/sessions.js';
import { githubFixture, localRelay, login, post, read, until } from '../tests/remote-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-account-actions-'));
mkdirSync(join(dir, 'bin'));
copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin/codex'));
chmodSync(join(dir, 'bin/codex'), 0o700);
process.env.PATH = join(dir, 'bin') + ':' + process.env.PATH;
process.env.CODEX_STATUS_FIXTURE_CWD = dir;
const github = githubFixture();
const relay = await localRelay(join(dir, 'relay'), github, 0, true);
const cookie = await login(relay.origin, github, { id: 101, login: 'alice' });
const executionId = randomUUID(); // Deliberately identical on both PCs.
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const pcs: {
  pc: Awaited<ReturnType<typeof buildApp>>;
  spool: Spool;
  id: string;
  cwd: string;
  taskId: string;
}[] = [];
let ticks = 0;
const collector = setInterval(() => {
  for (const { pc, spool } of pcs) {
    const events = spool.batch();
    if (events.length) {
      pc.store.ingest('local', events);
      spool.ack(events.map((event) => event.id));
    }
    if (ticks % 50 === 0) pc.store.heartbeat('local', 'fixture PC', 0, 0);
  }
  ticks++;
}, 100);
const browser = await chromium.launch({ headless: true });
try {
  for (const name of ['PC A', 'PC B']) {
    const cwd = join(dir, name.replace(' ', '-'));
    mkdirSync(cwd);
    execFileSync('git', ['init', '-q', cwd]);
    const token = randomUUID();
    const config: AppConfig = {
      dbPath: join(cwd, 'backend.sqlite'),
      mode: 'local',
      viewerPassword: randomUUID(),
      sessionSecret: randomUUID(),
      collectors: { local: token },
      execution: {
        enabled: true,
        collectorId: 'local',
        collectorToken: token,
        machine: name,
        spoolPath: join(cwd, 'spool.sqlite'),
        backendUrl: 'http://127.0.0.1:1',
      },
    };
    const pc = await buildApp(config);
    await pc.app.listen({ host: '127.0.0.1', port: 0 });
    config.execution!.backendUrl = `http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}`;
    const spool = new Spool(config.execution!.spoolPath);
    const entry = { pc, spool, id: '', cwd, taskId: '' };
    pcs.push(entry);
    const pairing = (await pc.remote.startPair(relay.origin)).pairing!;
    expect(
      (await post(relay.origin, '/remote/enrollment/claim', { code: pairing.code }, cookie)).status,
    ).toBe(200);
    await pc.remote.confirm(pairing.id, 'github:101');
    await until(() => pc.remote.status().state === 'connected', 'PC not connected');
    entry.id = JSON.parse(
      (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
    ).deviceId;
    const launch = await post(
      relay.origin,
      `/remote/machines/${entry.id}/api/executions`,
      {
        id: executionId,
        mode: 'new',
        cwd,
        title: `${name} live`,
        prompt: `WAIT_FOR_STOP ${name}`,
        bypass: true,
      },
      cookie,
    );
    expect(launch.status).toBe(200);
    await launch.body?.cancel();
    await until(() => !!pc.store.snapshot(35000).tasks[0]?.threadId, 'Fixture did not start');
    entry.taskId = pc.store.snapshot(35000).tasks[0].id;
    new SessionStore(pc.store).ingest(
      'local',
      randomUUID(),
      [
        {
          id: sessionId,
          title: `${name} saved session`,
          preview: 'Fixture',
          project: cwd,
          cwd,
          machine: name,
          source: 'exec',
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      true,
    );
    writeFileSync(
      join(cwd, 'result.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xkAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    spool.enqueue(entry.taskId, {
      kind: 'progress',
      text: `Result from ${name}: ![Result](result.png)`,
    });
  }
  const [a, b] = pcs;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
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
  const errors: string[] = [];
  const calls: { url: string; body: any }[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/'))
      calls.push({ url: request.url(), body: request.postDataJSON() });
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === relay.origin ? route.continue() : route.abort(),
  );
  await page.goto(`${relay.origin}/#remote`);
  await page.getByRole('button', { name: 'All PCs overview', exact: true }).click();
  const cardA = page.locator(`.remote-task[data-machine-id="${a.id}"]`).first();
  const cardB = page.locator(`.remote-task[data-machine-id="${b.id}"]`).first();
  await expect(cardA.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
  await expect(cardB.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
  // Two independently editable live-input forms retain their original destinations.
  await cardA.getByRole('button', { name: 'Send live input', exact: true }).click();
  await cardA.getByLabel('Live input for current Codex turn').fill('Keep A draft');
  await cardB.getByRole('button', { name: 'Send live input', exact: true }).click();
  await cardB.getByLabel('Live input for current Codex turn').fill('Steer B only');
  await cardB.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(cardB.getByLabel('Live input for current Codex turn')).toHaveCount(0);
  await expect(cardA.getByLabel('Live input for current Codex turn')).toHaveValue('Keep A draft');
  expect(calls.filter((call) => call.url.endsWith('/steer')).map((call) => call.url)).toEqual([
    `${relay.origin}/remote/machines/${b.id}/api/executions/${executionId}/steer`,
  ]);
  await cardB.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC B');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Show image: Result', exact: true })
    .first()
    .click();
  await expect(page.getByRole('dialog').locator('.response-image img')).toBeVisible();
  expect(calls.filter((call) => call.url.endsWith('/api/response-image')).at(-1)!.url).toContain(
    `/remote/machines/${b.id}/`,
  );
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await expect(page.locator('.breadcrumb')).toContainText('All PCs');
  await cardB.getByRole('button', { name: 'Stop', exact: true }).click();
  await until(() => b.pc.store.task(b.taskId)?.status === 'stopped', 'B did not stop').catch(
    async (error) => {
      console.log(
        'Stop diagnostics',
        JSON.stringify({
          sent: calls.filter((call) => call.url.endsWith('/stop')),
          a: a.pc.store.task(a.taskId),
          b: b.pc.store.task(b.taskId),
          execution: await (
            await read(relay.origin, `/remote/machines/${b.id}/api/executions`, cookie)
          ).json(),
          alerts: await page.getByRole('alert').allTextContents(),
        }),
      );
      throw error;
    },
  );
  expect(a.pc.store.task(a.taskId)?.status).toBe('running');
  await expect(cardB.getByRole('button', { name: 'Follow up', exact: true })).toBeEnabled({
    timeout: 20000,
  });
  await cardB.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Reply on B with a file');
  await page.getByLabel('Choose attachments', { exact: true }).setInputFiles({
    name: 'note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('B attachment'),
  });
  await expect(page.getByLabel('Saved upload location')).toBeVisible();
  expect(
    calls
      .filter((call) => call.url.includes('/api/uploads'))
      .every((call) => call.url.includes(`/remote/machines/${b.id}/`)),
  ).toBe(true);
  b.pc.remote.stop();
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeDisabled({
    timeout: 20000,
  });
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Reply on B with a file',
  );
  b.pc.remote.start();
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeEnabled({
    timeout: 20000,
  });
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15000 });
  expect(calls.filter((call) => call.url.endsWith('/api/executions')).at(-1)!.url).toContain(
    `/remote/machines/${b.id}/`,
  );
  expect(calls.filter((call) => call.url.endsWith('/api/executions')).at(-1)!.body.sessionId).toBe(
    sessionId,
  );
  await until(() => b.pc.store.task(b.taskId)?.status === 'review', 'B reply did not finish');
  await expect(cardB.getByRole('button', { name: 'Done', exact: true })).toBeEnabled({
    timeout: 20000,
  });
  await cardB.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(cardB).toHaveCount(0);
  expect(a.pc.store.task(a.taskId)?.status).toBe('running');
  await page.getByRole('button', { name: /^Finished/ }).click();
  await cardB.getByRole('button', { name: 'Reopen', exact: true }).click();
  await page.getByRole('button', { name: /^Active/ }).click();
  await expect(cardB).toBeVisible();
  await page.getByRole('button', { name: 'New task on PC B', exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill(b.cwd);
  await page.getByLabel('Task title', { exact: true }).fill('New B task');
  await page.getByLabel('Your prompt', { exact: true }).fill('Run new work on B');
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await expect(page.getByText('Run accepted')).toBeVisible({ timeout: 10000 });
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  const submitted = calls.filter((call) => call.url.endsWith('/api/executions')).at(-1)!;
  expect(submitted.url).toContain(`/remote/machines/${b.id}/`);
  expect(submitted.body.mode).toBe('new');
  expect(submitted.body.cwd).toBe(b.cwd);
  expect(submitted.body.model).toBe('fixture-model');
  for (const call of calls.filter((call) =>
    ['/api/execution-options', '/api/session-location', '/api/directories'].some((path) =>
      call.url.endsWith(path),
    ),
  ))
    expect(call.url).toContain(`/remote/machines/${b.id}/`);
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.locator('.account-sessions .session-row')).toHaveCount(2);
  await expect(page.locator('.breadcrumb')).toContainText('All PCs');
  await page.getByRole('button', { name: /^Overview/ }).click();
  await cardA.getByRole('button', { name: 'Stop', exact: true }).click();
  await until(() => a.pc.store.task(a.taskId)?.status === 'stopped', 'A did not stop');
  expect(calls.filter((call) => call.url.endsWith('/stop')).map((call) => call.url)).toEqual([
    `${relay.origin}/remote/machines/${b.id}/api/executions/${executionId}/stop`,
    `${relay.origin}/remote/machines/${a.id}/api/executions/${executionId}/stop`,
  ]);
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/account-actions-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/account-actions-mobile.png', fullPage: true });
  expect(errors).toEqual([]);
  console.log(
    'All PCs actions PASS: in-place details, PC-specific images, simultaneous live drafts, steering/stopping identical execution IDs, reply/upload/settings routing, offline draft recovery, Done/Reopen, new tasks, saved sessions, and responsive layout. Real local relay/backends; Codex is a fixture.',
  );
} finally {
  clearInterval(collector);
  await browser.close();
  for (const { pc, spool } of pcs) {
    await pc.app.close();
    spool.close();
  }
  await relay.mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
