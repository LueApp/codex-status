import { chromium, expect } from '@playwright/test';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import packageJson from '../package.json' with { type: 'json' };
import type { GroupView } from '../src/shared/coordination.js';
import type { ServiceUpdateReceipt } from '../src/shared/service-version.js';
import { execFile, execFileSync } from 'node:child_process';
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
  password: string;
}[] = [];
const summaryKey = join(dir, 'summary-key');
writeFileSync(summaryKey, 'fixture-key', { mode: 0o600 });
const summaryCalls: string[] = [];
const relayUpdates: { name: string; id: string; version: string }[] = [];
let relayReceipt: ServiceUpdateReceipt | null = null;
let remoteVersion = '0.24.0';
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
      serviceUpdater: {
        status: () => relayReceipt,
        async start(identity, version) {
          relayUpdates.push({ name, id: identity.id, version });
          relayReceipt =
            relayUpdates.length === 1
              ? {
                  version,
                  state: 'failed',
                  message: 'Finish active runs on this PC before updating.',
                }
              : { version, state: 'installing' };
          return relayReceipt;
        },
      },
      runSummary: {
        keyFile: summaryKey,
        model: 'fixture',
        fetch: async (_url, init) => {
          summaryCalls.push(name);
          const { events } = JSON.parse(JSON.parse(String(init?.body)).input);
          const end = events.find((event: { kind: string }) => event.kind === 'run-ended');
          const claim = { text: 'Stopped on ' + name, events: [end.seq] };
          const handoff = { title: claim, outcome: claim, changes: [], checks: [], nextAction: [] };
          return Response.json({
            status: 'completed',
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: JSON.stringify(handoff) }],
              },
            ],
          });
        },
      },
      allowedOrigins: [relay.origin],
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
    const entry = { pc, spool, id: '', cwd, taskId: '', password: config.viewerPassword };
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
  const localOrigin = `http://127.0.0.1:${(a.pc.app.server.address() as { port: number }).port}`;
  await post(relay.origin, `/remote/machines/${a.id}/rename`, { name: 'Office PC' }, cookie);
  const unavailableOrigin = 'http://127.0.0.1:43211';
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
  await page.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === unavailableOrigin)
      return route.fulfill({
        status: 503,
        headers: { 'Access-Control-Allow-Origin': relay.origin },
        json: { error: 'Fixture PC unavailable' },
      });
    return [relay.origin, localOrigin].includes(origin) ? route.continue() : route.abort();
  });
  let officeVersion = '0.25.0';
  let updateDeployments = 0;
  await page.route(localOrigin + '/api/health', (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': relay.origin },
      json: { service: 'codex-status', version: officeVersion },
    }),
  );
  await page.route(`${relay.origin}/remote/machines/${b.id}/api/health`, (route) =>
    route.fulfill({
      json: { service: 'codex-status', version: remoteVersion },
    }),
  );
  await page.route('http://127.0.0.1:7878/**', async (route) => {
    const headers = {
      'access-control-allow-origin': relay.origin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = new URL(route.request().url()).pathname;
    if (path === '/deploy') {
      const { source, filename } = route.request().postDataJSON();
      expect(filename).toBe('codex-status-update.sh');
      expect(source).toContain(
        `set -- '${relay.origin}' --update '${new URL(localOrigin).port}' '${a.id}'`,
      );
      updateDeployments++;
      officeVersion = packageJson.version;
      return route.fulfill({ headers, json: { pid: 17 } });
    }
    if (path === '/ps') return route.fulfill({ headers, json: { processes: [] } });
    if (path === '/logs') return route.fulfill({ headers, json: { tail: 'Service started.' } });
    return route.fulfill({ headers, json: { status: 'ready' } });
  });
  await page.goto(`${relay.origin}/#remote`);
  await page.getByLabel('Service address', { exact: true }).fill(localOrigin);
  await page.getByLabel('Dashboard password', { exact: true }).fill(a.password);
  await page.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect(page).toHaveURL(relay.origin + '/#dashboard');
  const dashboardLabels = async () => ({
    navigation: await page
      .locator('.sidebar:visible nav button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('title'))),
    stats: await page.locator('.stat-label:visible').allTextContents(),
    views: await page
      .locator('.view-tabs:visible button')
      .evaluateAll((buttons) => buttons.map((button) => button.firstChild?.textContent)),
  });
  const localLabels = await dashboardLabels();
  const enrollment = page.getByRole('dialog', { name: 'Conversation enrollment' });
  const localEnrollment = page.getByRole('button', { name: 'Manage enrollment', exact: true });
  await localEnrollment.click();
  await expect(enrollment).toContainText('Local connection');
  await expect(enrollment.getByLabel('Coordination role for ' + sessionId)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(enrollment).toHaveCount(0);
  await expect(localEnrollment).toBeFocused();
  await page.evaluate((address) => {
    const saved = JSON.parse(localStorage.getItem('codex-status-connections') ?? '[]');
    localStorage.setItem(
      'codex-status-connections',
      JSON.stringify([...saved, { address, label: 'Unavailable fixture' }]),
    );
  }, unavailableOrigin);
  await page.getByRole('textbox', { name: 'Search tasks', exact: true }).fill('PC A live');
  await page.getByRole('button', { name: 'Send live input', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Live input for current Codex turn', exact: true })
    .fill('Local draft stays local');
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('all');
  const cardA = page.locator(`.remote-task[data-machine-id="${a.id}"]:visible`).first();
  const cardB = page.locator(`.remote-task[data-machine-id="${b.id}"]:visible`).first();
  await expect(cardA.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
  await expect(cardB.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
  await expect(page).toHaveURL(relay.origin + '/#all-pcs');
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  const officeUpdates = page.getByRole('region', {
    name: 'Service update for Office PC',
    exact: true,
  });
  const remoteUpdates = page.getByRole('region', { name: 'Service update for PC B', exact: true });
  await expect(officeUpdates).toContainText('Update available · service 0.25.0');
  await expect(remoteUpdates).toContainText('Update available · service 0.24.0');
  await expect(officeUpdates).toContainText('Finish 1 active run');
  await officeUpdates.getByRole('checkbox').check();
  await expect(officeUpdates.getByRole('button', { name: 'Update with web2local' })).toBeDisabled();
  await expect(remoteUpdates.getByRole('button', { name: 'Update with web2local' })).toHaveCount(0);
  const relayInstall = remoteUpdates.getByRole('button', {
    name: `Install ${packageJson.version} on PC B`,
  });
  await expect(relayInstall).toBeDisabled();
  await expect(remoteUpdates.locator('pre')).toContainText(`--update '' '${b.id}'`);
  const installerDownload = page.waitForEvent('download');
  await remoteUpdates.getByRole('button', { name: 'Download update installer' }).click();
  const download = await installerDownload;
  expect(download.suggestedFilename()).toBe('codex-status-update.sh');
  expect(readFileSync((await download.path())!, 'utf8')).toContain(
    `set -- '${relay.origin}' --update '' '${b.id}'`,
  );
  expect(await dashboardLabels()).toEqual(localLabels);
  await expect(cardA).toContainText('Office PC');
  await expect(cardA.locator('.card-machine')).toContainText('Local');
  await expect(
    page
      .getByRole('combobox', { name: 'Workspace', exact: true })
      .locator(`option[value="remote:${a.id}"]`),
  ).toHaveText('Office PC · Local');
  await cardA.getByRole('button', { name: 'Send live input', exact: true }).click();
  await cardA.getByLabel('Live input for current Codex turn').fill('Account draft stays on A');
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.locator('.account-sessions:visible')).toHaveCount(2);
  await page
    .locator('.account-sessions:visible')
    .first()
    .getByLabel('Search sessions', { exact: true })
    .fill('saved');
  await page.getByRole('button', { name: /^Overview/ }).click();
  await expect(cardA.getByLabel('Live input for current Codex turn')).toHaveValue(
    'Account draft stays on A',
  );
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(
    page
      .locator('.account-sessions:visible')
      .first()
      .getByLabel('Search sessions', { exact: true }),
  ).toHaveValue('saved');
  await page.getByRole('button', { name: /^Overview/ }).click();
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('remote:' + b.id);
  await expect(cardA).toHaveCount(0);
  await expect(cardB).toBeVisible();
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('remote:' + a.id);
  await expect(page.getByRole('textbox', { name: 'Search tasks', exact: true })).toHaveValue(
    'PC A live',
  );
  await expect(
    page.getByRole('textbox', { name: 'Live input for current Codex turn', exact: true }),
  ).toHaveValue('Local draft stays local');
  await page.goBack();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue(
    'remote:' + b.id,
  );
  await page.goForward();
  await expect(
    page.getByRole('textbox', { name: 'Live input for current Codex turn', exact: true }),
  ).toHaveValue('Local draft stays local');
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('all');
  await expect(cardA.getByLabel('Live input for current Codex turn')).toHaveValue(
    'Account draft stays on A',
  );
  await page.getByRole('button', { name: 'Manage connections', exact: true }).click();
  await page.getByLabel('Service address', { exact: true }).fill(unavailableOrigin);
  await page.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Fixture PC unavailable');
  await page.getByRole('button', { name: 'Back to dashboard', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue('all');
  await expect(cardA.getByLabel('Live input for current Codex turn')).toHaveValue(
    'Account draft stays on A',
  );
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('direct:' + unavailableOrigin);
  await expect(page.getByRole('alert')).toHaveText('Fixture PC unavailable');
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue('all');
  await cardA.getByRole('button', { name: 'Close live input', exact: true }).click();
  let releaseSwitch!: () => void, requestStarted!: () => void;
  const switchGate = new Promise<void>((resolve) => {
    releaseSwitch = resolve;
  });
  const switchStarted = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  await page.route(
    unavailableOrigin + '/api/auth',
    async (route) => {
      requestStarted();
      await switchGate;
      await route
        .fulfill({
          headers: { 'Access-Control-Allow-Origin': relay.origin },
          json: { authenticated: true, mode: 'local', machine: 'Late PC' },
        })
        .catch(() => {});
    },
    { times: 1 },
  );
  const cancelledSwitch = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url() === unavailableOrigin + '/api/auth',
  });
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('direct:' + unavailableOrigin);
  await switchStarted;
  await page.goBack();
  await cancelledSwitch;
  releaseSwitch();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue(
    'remote:' + a.id,
  );
  await page.goForward();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue('all');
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
  const taskDetails = page.getByRole('dialog');
  await taskDetails.getByRole('button', { name: 'Rename', exact: true }).click();
  await taskDetails.getByLabel('Session name').fill('Review on B');
  await taskDetails.getByRole('button', { name: 'Save name' }).click();
  await expect(taskDetails.getByRole('heading', { name: 'Review on B' })).toBeVisible();
  expect(
    calls.filter((call) => call.url.endsWith('/api/sessions/rename')).map((call) => call.url),
  ).toEqual([`${relay.origin}/remote/machines/${b.id}/api/sessions/rename`]);
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await expect(page.locator('.breadcrumb:visible')).toContainText('All PCs');
  await expect(cardB.getByRole('button', { name: 'Review on B', exact: true })).toBeVisible();
  await expect(cardA.getByRole('button', { name: 'PC A live', exact: true })).toBeVisible();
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
  await cardB.getByRole('button', { name: 'View details', exact: true }).click();
  const summary = taskDetails.getByRole('region', { name: 'Run summary' });
  await summary.getByRole('button', { name: 'Summarize this run' }).click();
  await expect(summary).toContainText('Stopped on PC B');
  await summary.locator('summary').first().click();
  await expect(summary.locator('details[open] pre')).toContainText('Stopped');
  await taskDetails.getByRole('button', { name: 'Close details', exact: true }).click();
  await cardB.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(summary).toContainText('Stopped on PC B');
  expect(summaryCalls).toEqual(['PC B']);
  await taskDetails.getByRole('button', { name: 'Close details', exact: true }).click();
  await cardB.getByRole('button', { name: 'Follow up', exact: true }).click();
  const previousResponse = page.getByRole('region', { name: 'Previous response' });
  await expect(previousResponse).toContainText('Result from PC B');
  await previousResponse.getByRole('button', { name: 'Show image: Result' }).click();
  await expect(previousResponse.getByRole('img', { name: 'Result' })).toBeVisible();
  expect(calls.filter((call) => call.url.endsWith('/api/response-image')).at(-1)!.url).toContain(
    `/remote/machines/${b.id}/`,
  );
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
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByRole('button', { name: 'New task on PC B', exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill(b.cwd);
  await page.getByLabel('Task title', { exact: true }).fill('New B task');
  await page.getByLabel('Your prompt', { exact: true }).fill('Run new work on B');
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await page.goBack();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue(
    'remote:' + a.id,
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goForward();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue('Run new work on B');
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(b.cwd);
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('fixture-model');
  await expect(page.getByLabel('Reasoning level', { exact: true })).toHaveValue('high');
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
  await expect(page.locator('.breadcrumb:visible')).toContainText('All PCs');
  await page.getByRole('button', { name: /^Overview/ }).click();
  await cardA.getByRole('button', { name: 'Stop', exact: true }).click();
  await until(() => a.pc.store.task(a.taskId)?.status === 'stopped', 'A did not stop');
  expect(calls.filter((call) => call.url.endsWith('/stop')).map((call) => call.url)).toEqual([
    `${relay.origin}/remote/machines/${b.id}/api/executions/${executionId}/stop`,
    `${localOrigin}/api/executions/${executionId}/stop`,
  ]);
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/account-actions-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/account-actions-mobile.png', fullPage: true });
  // Submit a native question from the phone layout through the paired PC relay.
  const questionExecution = randomUUID();
  expect(
    (
      await post(
        relay.origin,
        `/remote/machines/${b.id}/api/executions`,
        {
          id: questionExecution,
          mode: 'new',
          cwd: b.cwd,
          title: 'Browser question',
          prompt: 'NATIVE_QUESTIONS',
        },
        cookie,
      )
    ).status,
  ).toBe(200);
  const questionCard = page.locator(`.remote-task[data-machine-id="${b.id}"]:visible`);
  await questionCard.getByRole('button', { name: 'Answer question' }).click({ timeout: 20000 });
  const form = page.getByRole('dialog').getByRole('form', { name: 'Questions from Codex' });
  await expect(form.getByRole('button', { name: 'Send answer' })).toBeDisabled();
  await form.getByRole('radio', { name: /Desktop/ }).check();
  await form.getByRole('radio', { name: 'Other answer' }).check();
  await form
    .getByRole('group', { name: /Which scenario/ })
    .getByLabel('Your answer')
    .fill('My own answer');
  await form.locator('input[type=password]').fill('private fixture value');
  await expect(form).not.toContainText('sk-fixture123456789');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await form.getByRole('button', { name: 'Send answer' }).click();
  await expect(form).toHaveCount(0, { timeout: 20000 });
  expect(calls.filter((call) => call.url.endsWith('/answer')).at(-1)?.url).toBe(
    `${relay.origin}/remote/machines/${b.id}/api/executions/${questionExecution}/answer`,
  );
  await until(
    async () =>
      (
        await (await read(relay.origin, `/remote/machines/${b.id}/api/executions`, cookie)).json()
      ).executions.some(
        (item: { id: string; status: string }) =>
          item.id === questionExecution && item.status === 'ended',
      ),
    'The native answers did not complete the turn',
  );
  await page.getByRole('button', { name: 'Close details' }).click();
  for (const mode of ['LIVE', 'ENDED']) {
    const title = 'Async fruit ' + mode;
    const id = randomUUID();
    const response = await post(
      relay.origin,
      `/remote/machines/${b.id}/api/executions`,
      { id, mode: 'new', cwd: b.cwd, title, prompt: 'ASYNC_CHOICE_' + mode },
      cookie,
    );
    expect(response.status).toBe(200);
    // All fixture runs on this PC share a renamed Codex session. Address this execution's task.
    const taskId = () =>
      b.pc.store.db
        .prepare("SELECT json_extract(json,'$.taskId') AS taskId FROM executions WHERE id=?")
        .get(id)?.taskId;
    await until(() => typeof taskId() === 'string', 'Async fixture did not launch');
    const card = page.locator(
      `.remote-task[data-machine-id="${b.id}"]:visible [data-task-id="${taskId()}"]`,
    );
    const choices = card.getByRole('form', { name: 'Questions from Codex' });
    await choices.getByRole('radio', { name: 'Pear' }).check({ timeout: 20000 });
    if (mode === 'LIVE') {
      await choices.getByRole('button', { name: 'Send answer' }).click();
      await expect(card).toContainText('Received Pear', { timeout: 20000 });
      await expect(choices).toHaveCount(0);
    } else {
      await choices.getByRole('button', { name: 'Prepare follow-up' }).click();
      await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
        /Which fruit\?[\s\S]*Pear/,
      );
      await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: 'Close run form', exact: true }).click();
    }
  }
  // Stage enrollment on PC B from the opened conversations in the phone layout.
  const threads = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const executionCount = () =>
    b.pc.store.db.prepare('SELECT count(*) AS n FROM executions').get()!.n;
  for (const thread of threads) {
    const id = randomUUID();
    const response = await post(
      relay.origin,
      `/remote/machines/${b.id}/api/executions`,
      {
        id,
        mode: 'resume',
        sessionId: thread,
        cwd: b.cwd,
        prompt: 'Record fixture settings',
        model: 'fixture-model',
        sandbox: 'read-only',
      },
      cookie,
    );
    expect(response.status).toBe(200);
    await until(
      () =>
        b.pc.store.db
          .prepare("SELECT json_extract(json,'$.status') AS status FROM executions WHERE id=?")
          .get(id)?.status === 'ended',
      'Enrollment fixture did not finish',
    );
  }
  const beforeEnrollment = executionCount();
  const workspace = page.getByRole('combobox', { name: 'Workspace', exact: true });
  const savedCoordinator = {
    id: threads[0],
    title: 'Enrollment coordinator fixture',
    preview: 'Existing saved thread',
    project: b.cwd,
    cwd: b.cwd,
    machine: 'PC B',
    source: 'exec',
    archived: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  new SessionStore(b.pc.store).ingest(
    'local',
    randomUUID(),
    [
      savedCoordinator,
      {
        ...savedCoordinator,
        id: randomUUID(),
        title: 'Native fixture worker',
        preview: 'Read the design fixture.',
        source: 'subAgent',
        subagent: {
          parentThreadId: threads[0],
          path: '/root/fixture-design',
          activity: {
            state: 'running',
            checkedAt: new Date().toISOString(),
            turnId: 'fixture-active',
            estimate: { text: 'about 8–12 minutes', reportedAt: new Date().toISOString() },
          },
        },
      },
      {
        ...savedCoordinator,
        id: threads[2],
        title: 'Integration fixture',
        metrics: {
          usage: {
            totalTokens: 1234567,
            inputTokens: 1234500,
            outputTokens: 67,
            cachedInputTokens: null,
            reasoningOutputTokens: null,
          },
          contextWindowTokens: null,
          fileSizeBytes: null,
          recordedAt: null,
        },
      },
    ],
    false,
  );
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  const bSessions = page
    .locator('.account-sessions:visible')
    .filter({ has: page.getByRole('heading', { name: 'PC B', exact: true }) });
  await bSessions.getByLabel('Search sessions', { exact: true }).fill(threads[0]);
  await bSessions
    .locator('.session-row')
    .filter({ hasText: 'Existing saved thread' })
    .getByRole('button', { name: 'View session →', exact: true })
    .click();
  const configure = page.getByRole('button', { name: 'Configure enrollment', exact: true });
  await configure.click();
  await expect(enrollment).toContainText('PC B · Remote connection');
  await expect(enrollment).toContainText(threads[0]);
  await expect(enrollment).not.toContainText(threads[1]);
  await expect(enrollment.getByRole('button', { name: 'Set as coordinator' })).toBeDisabled();
  await enrollment.getByRole('checkbox').check();
  await enrollment.getByRole('button', { name: 'Set as coordinator' }).click();
  await expect(enrollment).toContainText('This session is enrolled as coordinator');
  await enrollment.getByRole('button', { name: 'Pause dispatch' }).click();
  await expect(enrollment).toContainText('Dispatch paused');
  await enrollment.getByRole('button', { name: 'Add conversations' }).click();
  await enrollment.getByLabel('Coordination role for ' + threads[2]).selectOption('integration');
  await enrollment.getByRole('checkbox').check();
  await enrollment.getByRole('button', { name: 'Add selected conversations' }).click();
  await expect(enrollment.getByText('integration', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(configure).toBeFocused();
  await page.getByRole('button', { name: 'Close session' }).click();
  await page.getByRole('button', { name: /^Overview/ }).click();
  const feature = b.pc.store.snapshot(35000).tasks.find((task) => task.threadId === threads[1])!;
  const featureCard = page.locator(
    `.remote-task[data-machine-id="${b.id}"]:visible [data-task-id="${feature.id}"]`,
  );
  await featureCard.getByRole('button', { name: 'View details', exact: true }).click();
  await configure.click();
  const chooseGroup = enrollment.getByRole('combobox', { name: 'Coordination group' });
  const firstGroup = await chooseGroup
    .locator('option')
    .filter({ hasText: threads[0] })
    .getAttribute('value');
  await chooseGroup.selectOption(firstGroup!);
  await expect(enrollment.getByLabel('Coordination role for ' + threads[1])).toHaveValue('worker');
  await enrollment.getByRole('checkbox').check();
  await enrollment.getByRole('button', { name: 'Add this session' }).click();
  await expect(enrollment).toContainText('This session is enrolled as worker');
  await expect(enrollment).toContainText('Dispatch paused');
  await enrollment.getByRole('button', { name: 'Close enrollment' }).click();
  await expect(configure).toBeFocused();
  await page.getByRole('button', { name: 'Close details' }).click();
  const otherTask = b.pc.store.snapshot(35000).tasks.find((task) => task.threadId === threads[3])!;
  await page
    .locator(`.remote-task[data-machine-id="${b.id}"]:visible [data-task-id="${otherTask.id}"]`)
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  await configure.click();
  await chooseGroup.selectOption('new');
  await enrollment.getByRole('checkbox').check();
  await enrollment.getByRole('button', { name: 'Set as coordinator' }).click();
  await expect(enrollment).toContainText('This session is enrolled as coordinator');
  await expect(enrollment).not.toContainText(threads[0]);
  await enrollment.getByRole('button', { name: 'Close enrollment' }).click();
  await page.getByRole('button', { name: 'Close details' }).click();
  const groupView = (await (
    await read(
      relay.origin,
      `/remote/machines/${b.id}/api/coordination?group=${firstGroup}`,
      cookie,
    )
  ).json()) as GroupView;
  const helper = groupView.participants.find((p) => p.role === 'coordinator')!.helper;
  const submit = promisify(execFile)(helper, ['submit', threads[1], 'WAITING', '1']);
  submit.child.stdin!.end('Wait in this paused fixture group');
  await submit;
  const coordinatorTask = b.pc.store
    .snapshot(35000)
    .tasks.find((task) => task.threadId === threads[0])!;
  const coordinatorCard = page.locator(
    `.remote-task[data-machine-id="${b.id}"]:visible [data-task-id="${coordinatorTask.id}"]`,
  );
  await expect(coordinatorCard.locator('.badge')).toHaveText('Waiting for workers', {
    timeout: 30000,
  });
  await expect(coordinatorCard.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);
  const group = page.locator(`.coordination-group[data-group-id="${firstGroup}"]:visible`);
  await expect(page.locator('.coordination-group:visible')).toHaveCount(2);
  await expect(group.locator('[data-participant-role="coordinator"]')).toHaveCount(1);
  await expect(group.locator('.participant-card[data-participant-role="worker"]')).toHaveCount(1);
  await expect(group.locator('.participant-card[data-participant-role="integration"]')).toHaveCount(
    1,
  );
  await expect(group.locator('.participant-card .milestones')).toHaveCount(0);
  await expect(
    coordinatorCard.getByRole('button', { name: 'Open saved history for Native fixture worker' }),
  ).toBeVisible();
  await expect(coordinatorCard.locator('.native-workers')).toContainText('In progress');
  await expect(coordinatorCard.locator('.worker-estimate')).toHaveText(
    /Time remaining: About .+ min/,
  );
  await expect(
    group
      .locator('[data-participant-role="worker"]')
      .getByText('Session tokens: Unavailable', { exact: true }),
  ).toBeVisible();
  await expect(
    group
      .locator('[data-participant-role="integration"]')
      .getByText('Session tokens: 1,234,567', { exact: true }),
  ).toBeVisible();
  await expect(coordinatorCard.locator('.report-timing')).toContainText(
    'ETA unavailable · 1 queued',
  );
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await group.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
    const lead = await group.locator('.group-lead .task-card').boundingBox();
    const worker = await group.locator('.participant-card').first().boundingBox();
    expect(worker!.height).toBeLessThan(lead!.height);
    if (width === 390) expect(worker!.y).toBeGreaterThan(lead!.y);
  }
  await page.getByRole('button', { name: /^Needs attention/ }).click();
  await expect(coordinatorCard).toBeHidden();
  await page.getByRole('button', { name: /^Active/ }).click();
  await coordinatorCard.getByRole('button', { name: 'View details' }).click();
  await expect(
    page.getByRole('dialog').getByText('Waiting for workers', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Close details' }).click();
  await promisify(execFile)(helper, ['cancel', 'WAITING', '1']);
  await expect(coordinatorCard.locator('.badge')).toHaveText('Review outcome', { timeout: 30000 });
  await page.getByRole('button', { name: 'Manage enrollment', exact: true }).click();
  await page.getByRole('button', { name: 'Manage enrollment on Office PC' }).click();
  await expect(enrollment).toContainText('Office PC · Local connection');
  await expect(
    enrollment.getByRole('button', { name: 'Enroll selected conversations' }),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await workspace.selectOption('remote:' + b.id);
  await page.getByRole('button', { name: 'Manage enrollment', exact: true }).click();
  await chooseGroup.selectOption(firstGroup!);
  const nativeButton = enrollment.getByRole('button', {
    name: 'Open saved history for Native fixture worker',
  });
  await expect(nativeButton).toContainText('In progress');
  await expect(nativeButton).toContainText(/Time remaining: About .+ min/);
  await nativeButton.click();
  const childDialog = page.getByRole('dialog', { name: 'Native fixture worker', exact: true });
  await expect(childDialog).toContainText('/root/fixture-design');
  await page.keyboard.press('Escape');
  await expect(childDialog).toHaveCount(0);
  await expect(enrollment).toBeVisible();
  await expect(enrollment.getByRole('heading', { name: 'Enrolled participants' })).toBeVisible();
  await enrollment.getByRole('button', { name: 'Resume dispatch' }).click();
  await expect(enrollment).toContainText('Dispatch enabled');
  page.once('dialog', (dialog) => dialog.accept());
  await enrollment.getByRole('button', { name: 'Revoke group' }).click();
  await expect(
    enrollment.getByRole('button', { name: 'Enroll selected conversations' }),
  ).toBeVisible();
  await enrollment.getByRole('button', { name: 'Close enrollment' }).click();
  expect(executionCount()).toBe(beforeEnrollment);
  expect(
    calls
      .filter((call) => call.url.includes('/api/coordination/'))
      .map((call) => [call.url, call.body.op]),
  ).toEqual(
    ['enroll', 'pause', 'enroll', 'enroll', 'enroll', 'resume', 'revoke'].map((op) => [
      `${relay.origin}/remote/machines/${b.id}/api/coordination/${op === 'enroll' ? 'enroll' : 'manage'}`,
      op === 'enroll' ? undefined : op,
    ]),
  );
  const enrollments = calls
    .filter((c) => c.url.endsWith('/api/coordination/enroll'))
    .map((c) => c.body);
  expect(enrollments.map((body) => body.participants)).toEqual([
    [{ thread: threads[0], role: 'coordinator' }],
    [{ thread: threads[2], role: 'integration' }],
    [{ thread: threads[1], role: 'worker' }],
    [{ thread: threads[3], role: 'coordinator' }],
  ]);
  expect(enrollments[0].group).toBeUndefined();
  expect(enrollments[1].group).toBeTruthy();
  expect(enrollments[2].group).toBe(enrollments[1].group);
  // The long enrollment sequence and update/reconnect scenarios share one
  // fixture account. Leave room for the latter within the 120/minute limit.
  // Never reset counters, relax the relay limit, or retry mutating requests.
  const nextMinute = (Math.floor(Date.now() / 60000) + 1) * 60000;
  const used = await relay.db
    .prepare('SELECT max(count) AS used FROM rate_limits WHERE expires_at=?')
    .bind(nextMinute)
    .first<number>('used');
  if (Number(used) >= 75 && Date.now() < nextMinute) {
    console.log('Waiting for the fixture relay request window before update checks.');
    await delay(nextMinute - Date.now() + 100);
  }
  await page.goto(relay.origin + '/#dashboard');
  await expect(page.getByRole('button', { name: 'Manage enrollment', exact: true })).toBeVisible();
  await expect(page.locator('.remote-task:visible')).toHaveCount(0);
  await page.goto(relay.origin + '/#all-pcs');
  await expect(cardA).toBeVisible();
  await expect(cardB).toBeVisible();
  await page.reload();
  await expect(workspace).toHaveValue('all');
  await expect(cardB).toBeVisible();
  await officeUpdates.getByRole('checkbox').check();
  await officeUpdates.getByRole('button', { name: 'Update with web2local' }).click();
  await expect(officeUpdates).toContainText(`Service ${packageJson.version} · check updates`, {
    timeout: 15000,
  });
  await expect(remoteUpdates).toContainText('Update available · service 0.24.0');
  await expect(workspace).toHaveValue('all');
  await expect(page).toHaveURL(relay.origin + '/#all-pcs');
  expect(updateDeployments).toBe(1);
  const updatePath = `/remote/machines/${b.id}/api/service-update`;
  const request = { deviceId: b.id, version: packageJson.version };
  expect(
    (await post(relay.origin, updatePath, { ...request, deviceId: a.id }, cookie)).status,
  ).toBe(409);
  expect(
    (await post(relay.origin, updatePath, { ...request, url: relay.origin }, cookie)).status,
  ).toBe(400);
  expect(relayUpdates).toHaveLength(0);
  await relayInstall.click();
  await expect(remoteUpdates.getByRole('alert')).toContainText('Finish active runs');
  await relayInstall.click();
  await expect(remoteUpdates.getByRole('status')).toContainText(
    'Waiting for the service to reconnect',
  );
  await page.reload();
  await expect(remoteUpdates.getByRole('status')).toContainText(
    'Waiting for the service to reconnect',
  );
  b.pc.remote.stop();
  await expect
    .poll(async () => (await read(relay.origin, updatePath, cookie)).status)
    .not.toBe(200);
  await expect(remoteUpdates.getByRole('status')).toContainText(
    'Waiting for the service to reconnect',
  );
  remoteVersion = packageJson.version;
  relayReceipt = { version: packageJson.version, state: 'installed' };
  b.pc.remote.start();
  await expect(remoteUpdates.getByRole('status')).toContainText(
    `Service ${remoteVersion} verified on PC B`,
    { timeout: 30000 },
  );
  await expect(relayInstall).toHaveCount(0);
  await expect(page).toHaveURL(relay.origin + '/#all-pcs');
  expect(updateDeployments).toBe(1);
  expect(relayUpdates).toEqual(Array(2).fill({ name: 'PC B', id: b.id, version: remoteVersion }));
  // Fail before thread creation, then recover the draft and existing transfer from PC B.
  const failedPrompt =
    '  Read the attached notes.\n' +
    'Include every section. '.repeat(400) +
    '\nCheck the final line.  ';
  const executionPath = `/remote/machines/${b.id}/api/executions`;
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByRole('button', { name: 'New task on PC B', exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill(dir);
  await page.getByLabel('Task title', { exact: true }).fill('Retry fixture');
  await page.getByLabel('Your prompt', { exact: true }).fill(failedPrompt);
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('fast');
  await page.getByLabel('Sandbox', { exact: true }).selectOption('read-only');
  await page.getByLabel('Choose attachments', { exact: true }).setInputFiles({
    name: 'retry-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Input for failed startup'),
  });
  await expect(page.getByLabel('Saved upload location')).toBeVisible();
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Git-repository check', {
    timeout: 15000,
  });
  const { id: failedId, uploadIds } = calls
    .filter((call) => call.url.endsWith(executionPath))
    .at(-1)!.body;
  expect(uploadIds).toHaveLength(1);
  await page.getByRole('button', { name: 'Close run form' }).click();
  await page.reload();
  await until(
    () =>
      b.pc.store
        .snapshot(35000)
        .tasks.some((t) => t.title === 'Retry fixture' && t.status === 'interrupted'),
    'Expected the non-Git startup failure',
  );
  await page.getByRole('button', { name: /^Finished/ }).click();
  const failedCard = page
    .locator('.remote-task:visible')
    .filter({ has: page.getByRole('button', { name: 'Retry fixture', exact: true }) });
  await failedCard.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 20000 });
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(failedPrompt);
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(dir);
  await expect(page.getByLabel('Sandbox', { exact: true })).toHaveValue('read-only');
  await expect(page.getByLabel('Saved upload location')).toBeVisible();
  await page.getByLabel('Allow this run outside a Git repository').check();
  await page.getByRole('button', { name: 'Retry task', exact: true }).click();
  await expect(page.getByRole('button', { name: 'View task progress' })).toBeVisible({
    timeout: 15000,
  });
  const retried = calls.filter((call) => call.url.endsWith('/api/executions')).at(-1)!;
  expect(retried.url).toBe(relay.origin + executionPath);
  expect(retried.body).toMatchObject({
    mode: 'new',
    prompt: failedPrompt,
    uploadIds,
    cwd: dir,
    bypass: false,
    skipGitRepoCheck: true,
    model: 'fixture-model',
    reasoningEffort: 'high',
    serviceTier: 'fast',
    sandbox: 'read-only',
  });
  expect(retried.body.id).not.toBe(failedId);
  await until(
    () =>
      b.pc.store.db
        .prepare("SELECT json_extract(json,'$.status') AS status FROM executions WHERE id=?")
        .get(retried.body.id)?.status === 'ended',
    'Retry on PC B did not finish',
  );
  expect(errors).toEqual([]);
  console.log(
    'Workspace/actions PASS: per-PC update detection, idle checks, account-scoped web2local update, relay-only one-click installation, failure and reconnect recovery, and targeted installer download, local/all/individual PC switching and scoped enrollment, Back/Forward, failed switch rollback, management return, task/session filters and draft retention, PC-specific images, simultaneous live drafts, steering/stopping identical execution IDs, reply/upload/settings routing, failed startup retry with the original upload on its owning PC, offline draft recovery, Done/Reopen, new tasks, saved sessions, and responsive layout. Real local relay/backends; Codex is a fixture.',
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
