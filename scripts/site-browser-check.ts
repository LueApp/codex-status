import { chromium, expect } from '@playwright/test';
import Fastify from 'fastify';
import staticPlugin from '@fastify/static';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { SessionStore } from '../src/server/sessions.js';
import { seedDemo } from '../src/server/demo-data.js';
import type { EventData } from '../src/shared/events.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-public-site-')),
  pairingPath = join(dir, 'pairing.json');
const site = Fastify({ logger: false });
await site.register(staticPlugin, { root: resolve('site-dist') });
await site.listen({ host: '127.0.0.1', port: 0 });
const siteOrigin = `http://127.0.0.1:${(site.server.address() as { port: number }).port}`;
const password = randomUUID(),
  collectorToken = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { local: collectorToken },
  dbPath: join(dir, 'service.sqlite'),
  pairingPath,
  execution: {
    enabled: true,
    collectorId: 'local',
    collectorToken,
    spoolPath: join(dir, 'spool.sqlite'),
    machine: 'demo-laptop',
    backendUrl: 'http://127.0.0.1:4310',
  },
});
seedDemo(store);
await app.listen({ host: '127.0.0.1', port: 0 });
const servicePort = (app.server.address() as { port: number }).port,
  service = `http://127.0.0.1:${servicePort}`;
const sessionId = randomUUID(),
  catalog = new SessionStore(store);
const followUpTaskId = randomUUID();
const lastPoint = 'Final point to address';
const longResponse = [
  '## Points to review',
  ...Array.from({ length: 65 }, (_, i) => `Paragraph ${i + 1} explains a separate change.`),
  `**${lastPoint}**`,
].join('\n\n');
let taskSeq = 0;
const taskEvent = (data: EventData) =>
  store.ingest('local', [
    {
      version: 1,
      id: randomUUID(),
      taskId: followUpTaskId,
      seq: ++taskSeq,
      at: new Date().toISOString(),
      data,
    },
  ]);
taskEvent({
  kind: 'created',
  title: 'Overview follow-up task',
  objective: 'Keep the original session',
  project: 'fixture-project',
  workingDirectory: '/work/saved project',
  machine: 'demo-laptop',
  demo: false,
});
taskEvent({ kind: 'thread', threadId: sessionId });
taskEvent({ kind: 'started' });
taskEvent({ kind: 'progress', text: 'Working on the first prompt.' });
catalog.ingest(
  'local',
  randomUUID(),
  [
    {
      id: sessionId,
      title: 'Saved session for remote resume',
      preview: 'Fixture history',
      source: 'cli',
      project: 'fixture-project',
      machine: 'demo-laptop',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      archived: false,
      cwd: '/work/saved project',
      modelSettings: {
        model: 'fixture-current',
        reasoningEffort: 'high',
        source: 'session-metadata',
        at: new Date().toISOString(),
      },
    },
    {
      id: randomUUID(),
      title: 'Tesla',
      preview: 'Inspect the recording',
      source: 'subAgent',
      subagent: { parentThreadId: sessionId, nickname: 'Tesla', path: '/root/recording' },
      project: 'fixture-project',
      machine: 'demo-laptop',
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/work/recording',
    },
  ],
  true,
);
const worker = setInterval(() => {
  for (const job of catalog.poll('local'))
    catalog.finish(
      'local',
      job.id,
      {
        entries: [
          {
            id: 'answer',
            turnId: 'turn',
            kind: 'assistant',
            text: 'Saved reply text',
            at: null,
            truncated: false,
          },
        ],
        nextCursor: null,
        readAt: new Date().toISOString(),
      },
      null,
    );
}, 200);
const browser = await chromium.launch({ headless: true });
mkdirSync('artifacts', { recursive: true });
let bridgeMode: 'missing' | 'deny' | 'ready' = 'missing';
let deployedSource = '',
  launches: any[] = [];
const latestVersion = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
let serviceVersion = '0.6.4',
  deployments = 0;
let rejectNextLaunch = false;
let failNextLaunch = false;
let rejectGit = false;
let heldStart: any = null;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 } }),
    page = await context.newPage(),
    errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route(`${service}/api/health`, async (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ service: 'codex-status', version: serviceVersion }),
    }),
  );
  await page.route(`${service}/api/session-location`, async (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/work/saved project' }),
    }),
  );
  await page.route(`${service}/api/directories`, async (route) => {
    const path = route.request().postDataJSON().path || '/work';
    expect(route.request().headers()['authorization']).toMatch(/^Bearer /);
    const folders = ['/work', '/work/'].includes(path)
      ? [
          { name: 'project notes', path: '/work/project notes' },
          { name: 'project with spaces', path: '/work/project with spaces' },
        ]
      : [];
    await route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        path,
        parent: path === '/work' ? null : '/work',
        folders,
        truncated: false,
      }),
    });
  });
  await page.route(`${service}/api/execution-options`, async (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        models: [
          {
            model: 'fixture-model',
            displayName: 'Fixture model',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['medium', 'high'],
          },
        ],
        configured: { model: 'fixture-current', reasoningEffort: 'high' },
        saved: {
          model: 'fixture-current',
          reasoningEffort: 'high',
          source: 'session-metadata',
          at: new Date().toISOString(),
        },
        warning: null,
      }),
    }),
  );
  await page.route('http://127.0.0.1:7878/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': siteOrigin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
      'content-type': 'application/json',
    };
    if (bridgeMode === 'missing') return route.abort();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/status')
      return route.fulfill({
        headers,
        body: JSON.stringify({ status: 'running', version: 'fixture' }),
      });
    if (path === '/handshake') {
      expect(request.postDataJSON().origin).toBe(siteOrigin);
      return route.fulfill({ headers, body: '{"status":"approved"}' });
    }
    if (path === '/deploy') {
      if (bridgeMode === 'deny')
        return route.fulfill({
          status: 403,
          headers,
          body: '{"error":"Installation denied by user"}',
        });
      const body = request.postDataJSON();
      deployments++;
      if (deployments > 1) serviceVersion = latestVersion;
      deployedSource = body.source;
      expect(Buffer.byteLength(body.source)).toBeLessThan(1024 * 1024);
      expect(createHash('sha256').update(body.source).digest('hex')).toBe(body.sha256);
      expect(body.command).toBe('bash');
      if (body.filename === 'codex-status-update.sh') {
        expect(body.source).toContain(`set -- '${siteOrigin}' --update '${servicePort}'`);
      } else {
        const args = /^set -- '([^']+)' '(\d+)' '([a-f0-9]{64})'$/m.exec(body.source);
        expect(args).toBeTruthy();
        expect(args![1]).toBe(siteOrigin);
        expect(Number(args![2])).toBe(servicePort);
        writeFileSync(
          pairingPath,
          JSON.stringify({ origin: siteOrigin, hash: args![3], expiresAt: Date.now() + 60000 }),
        );
      }
      return route.fulfill({ headers, body: '{"pid":1234}' });
    }
    if (path === '/logs') return route.fulfill({ headers, json: { tail: 'Service started.' } });
    return route.fulfill({ headers, json: { processes: deployments > 1 ? [] : [{ pid: 1234 }] } });
  });
  await page.goto(siteOrigin);
  await expect(
    page.getByRole('heading', { name: 'Your Codex sessions. One clear view.' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Install with web2local', exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Download installer', exact: true })).toBeVisible();
  await page.screenshot({ path: 'artifacts/public-landing-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'artifacts/public-landing-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByText('Local connection settings', { exact: true }).click();
  await page.getByLabel('Service port', { exact: true }).fill(String(servicePort));
  bridgeMode = 'deny';
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await page.getByRole('button', { name: 'Install with web2local', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('denied');
  await expect(
    page.getByRole('heading', { name: 'Your Codex sessions. One clear view.' }),
  ).toBeVisible();
  bridgeMode = 'ready';
  await page.getByRole('button', { name: 'Install with web2local', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByRole('status')).toHaveText('Live updates');
  await expect(
    page.getByRole('button', { name: /Update available · service 0\.6\.4/ }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Machine service update' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update with web2local' })).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Live updates');
  await expect(page.getByRole('heading', { name: 'Machine service update' })).toBeVisible();
  await expect(page.getByText('web2local is ready on this machine.')).toBeVisible();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(
    page
      .locator('.session-row')
      .filter({
        has: page.getByRole('button', { name: 'Overview follow-up task', exact: true }),
      })
      .getByRole('button', { name: 'Reply', exact: true }),
  ).toBeDisabled();
  await page
    .getByRole('navigation')
    .getByRole('button', { name: /^Overview/ })
    .click();
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  expect(storage).not.toContain(password);
  expect(storage).not.toContain('eyJ');
  expect(storage).not.toContain('secret');
  expect(deployedSource).not.toContain(password);
  expect(deployedSource).not.toContain(collectorToken);
  await page.route(`${service}/api/executions`, async (route) => {
    if (route.request().method() !== 'POST') {
      if (heldStart)
        return route.fulfill({
          headers: {
            'access-control-allow-origin': siteOrigin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ executions: [heldStart] }),
        });
      return route.continue();
    }
    const body = route.request().postDataJSON();
    if (rejectGit) {
      rejectGit = false;
      heldStart = {
        id: body.id,
        mode: body.mode,
        status: 'starting',
        turnStarted: false,
        taskId: followUpTaskId,
        exitCode: null,
        createdAt: new Date().toISOString(),
      };
      return route.fulfill({
        headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify(heldStart),
      });
    }
    if (failNextLaunch) {
      failNextLaunch = false;
      return route.fulfill({
        headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: body.id,
          mode: body.mode,
          status: 'failed',
          taskId: null,
          exitCode: 1,
          error: 'Codex could not start on this machine.',
          createdAt: new Date().toISOString(),
        }),
      });
    }
    if (rejectNextLaunch) {
      rejectNextLaunch = false;
      return route.fulfill({
        status: 400,
        headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'That folder does not exist on the connected machine.' }),
      });
    }
    launches.push(body);
    expect(route.request().headers()['authorization']).toMatch(/^Bearer /);
    expect(route.request().headers()['x-codex-status']).toBe('1');
    return route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: body.id,
        mode: body.mode,
        status: 'running',
        taskId: 'd0000000-0000-4000-8000-000000000001',
        createdAt: new Date().toISOString(),
        exitCode: null,
      }),
    });
  });
  const overviewTask = page.locator(`[data-task-id="${followUpTaskId}"]`);
  await expect(overviewTask.getByRole('button', { name: 'Follow up', exact: true })).toBeDisabled();
  const initialPosition = await overviewTask.boundingBox();
  taskEvent({
    kind: 'settings',
    settings: {
      requestedModel: 'fixture-current',
      requestedReasoningEffort: 'high',
      observed: null,
    },
  });
  await expect(overviewTask.locator('.model-summary')).toContainText('Requested: fixture-current');
  taskEvent({
    kind: 'settings',
    settings: {
      requestedModel: 'fixture-current',
      requestedReasoningEffort: 'high',
      observed: {
        model: 'fixture-current',
        reasoningEffort: 'high',
        source: 'session-metadata',
        at: new Date().toISOString(),
      },
    },
  });
  await expect(overviewTask.locator('.model-summary')).toContainText('Recorded: fixture-current');
  taskEvent({ kind: 'started', progressRequested: true, codexVersion: 'codex-cli 0.154.0' });
  await expect(
    overviewTask.getByText('Plan requested · waiting for Codex', { exact: true }),
  ).toBeVisible();
  taskEvent({
    kind: 'plan',
    source: 'message',
    milestones: [
      { text: 'Inspect the request', completed: false },
      { text: 'Verify the change', completed: false },
    ],
  });
  await expect(overviewTask.getByText('0 completed · 2 remaining', { exact: true })).toBeVisible();
  const scrollBeforeDetails = await page.evaluate(() => window.scrollY);
  await overviewTask.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(
    page.getByRole('dialog').getByText('Codex runtime: codex-cli 0.154.0', { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('dialog')
      .getByText(
        'Codex reported these milestones through the structured-message fallback. Ordinary prose and command output do not create milestones.',
        { exact: true },
      ),
  ).toBeVisible();
  const details = page.getByRole('dialog');
  await details.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(details.getByLabel('Session name')).toHaveValue('Overview follow-up task');
  const renameEditor = details.locator('.session-rename');
  const nameInput = details.getByLabel('Session name');
  const longTitle =
    'Investigate collector reconnects and verify the saved session title after restarting the dashboard';
  await nameInput.fill(longTitle);
  await details.locator('.detail-header').screenshot({ path: 'artifacts/rename-desktop.png' });
  const desktopSize = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await details.locator('.detail-header').screenshot({ path: 'artifacts/rename-mobile.png' });
  await expect(nameInput).toBeFocused();
  expect(await renameEditor.evaluate((form) => form.scrollWidth <= form.clientWidth)).toBe(true);
  const field = (await nameInput.boundingBox())!;
  const save = (await details.getByRole('button', { name: 'Save name' }).boundingBox())!;
  expect(save.y).toBeGreaterThanOrEqual(field.y + field.height);
  await nameInput.press('Escape');
  await expect(details.getByRole('button', { name: 'Rename', exact: true })).toBeFocused();
  await expect(details.getByRole('heading', { name: 'Overview follow-up task' })).toBeVisible();
  await page.setViewportSize(desktopSize);
  await details.getByRole('button', { name: 'Rename', exact: true }).click();
  await details.getByLabel('Session name').fill('Review from Overview');
  await details.getByRole('button', { name: 'Save name' }).click();
  await expect(details.getByRole('heading', { name: 'Review from Overview' })).toBeVisible();
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(overviewTask.getByRole('button', { name: 'Review from Overview' })).toBeVisible();
  // Opening details scrolls the task into view. Restore the viewport before
  // checking layout stability during subsequent streamed updates.
  await page.evaluate((y) => window.scrollTo(0, y), scrollBeforeDetails);
  taskEvent({
    kind: 'plan',
    milestones: [
      { text: 'Inspect the request', completed: true },
      { text: 'Verify the change', completed: false },
    ],
  });
  await expect(overviewTask.getByText('1 completed · 1 remaining', { exact: true })).toBeVisible();
  expect((await overviewTask.boundingBox())?.height).toBe(initialPosition?.height);
  expect((await overviewTask.boundingBox())?.y).toBe(initialPosition?.y);
  taskEvent({ kind: 'started', progressRequested: true });
  await expect(
    overviewTask.getByText('Plan requested · waiting for Codex', { exact: true }),
  ).toBeVisible();
  taskEvent({ kind: 'turn-ended', failed: false, message: longResponse });
  taskEvent({ kind: 'run-ended', exitCode: 0, interrupted: false });
  await expect(
    overviewTask.getByText('Codex did not provide a structured plan.', { exact: true }),
  ).toBeVisible();
  await expect(overviewTask.getByRole('button', { name: 'Follow up', exact: true })).toBeEnabled();
  expect((await overviewTask.boundingBox())?.height).toBe(initialPosition?.height);
  expect((await overviewTask.boundingBox())?.y).toBe(initialPosition?.y);
  await page.route(
    `${service}/api/executions?sessionId=*`,
    async (route) => {
      await route.fulfill({
        status: 503,
        headers: { 'access-control-allow-origin': siteOrigin },
        json: { error: 'Fixture reconnect' },
      });
    },
    { times: 1 },
  );
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeFocused();
  await expect(page.getByRole('alert')).toContainText(
    'Could not load this session’s reply settings',
  );
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeDisabled();
  await page.getByLabel('Your prompt', { exact: true }).fill('Keep this draft during reconnect');
  const reference = page.getByRole('region', { name: 'Previous response' });
  const prompt = page.getByLabel('Your prompt', { exact: true });
  await expect(reference.getByRole('heading', { name: 'Points to review' })).toBeInViewport();
  const lastParagraph = reference.getByText(lastPoint, { exact: true });
  await lastParagraph.scrollIntoViewIfNeeded();
  await expect(lastParagraph).toBeInViewport();
  await expect(prompt).toBeInViewport();
  const desktopReference = (await reference.boundingBox())!;
  expect(desktopReference.x + desktopReference.width).toBeLessThanOrEqual(
    (await prompt.boundingBox())!.x,
  );
  const countBeforeRetry = launches.length;
  await page.keyboard.press('Control+Enter');
  expect(launches.length).toBe(countBeforeRetry);
  await page.route(
    `${service}/api/executions?sessionId=*`,
    (route) =>
      route.fulfill({
        headers: { 'access-control-allow-origin': siteOrigin },
        json: {
          replyWorkspace: '/work/coordinator',
          replySettings: { bypass: true, skipGitRepoCheck: true, sandbox: 'workspace-write' },
        },
      }),
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Retry settings', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Keep this draft during reconnect',
  );
  await page.screenshot({ path: 'artifacts/follow-up-response-desktop.png' });
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeVisible();
  await expect(page.getByLabel('Model', { exact: true })).not.toBeVisible();
  await expect(page.getByLabel('Working directory', { exact: true })).not.toBeVisible();
  await page.getByText('Session settings', { exact: true }).click();
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(
    '/work/coordinator',
  );
  await expect(page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' })).toBeChecked();
  await page.getByLabel('Your prompt', { exact: true }).fill('Continue directly from Overview');
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('fixture-current');
  await expect(page.getByLabel('Reasoning level', { exact: true })).toHaveValue('high');
  await expect(
    page.getByText('Configured here: fixture-current · reasoning high · Fast mode default.', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('fast');
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await expect(page.getByLabel('Reasoning level', { exact: true })).toHaveValue('medium');
  expect(
    await page.getByLabel('Reasoning level', { exact: true }).locator('option').allTextContents(),
  ).not.toContain('xhigh');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByText('Reply submitted. Follow its progress here.', { exact: true }),
  ).toBeVisible();
  expect(launches.at(-1).mode).toBe('resume');
  expect(launches.at(-1).sessionId).toBe(sessionId);
  expect(launches.at(-1).cwd).toBe('/work/coordinator');
  expect(launches.at(-1).bypass).toBe(true);
  expect(launches.at(-1).prompt).toBe('Continue directly from Overview');
  expect(launches.at(-1).model).toBe('fixture-model');
  expect(launches.at(-1).reasoningEffort).toBe('high');
  expect(launches.at(-1).serviceTier).toBe('fast');
  await overviewTask.getByRole('button', { name: 'View details', exact: true }).click();
  for (const viewport of [
    { width: 1440, height: 1050 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    expect(await page.getByRole('dialog').boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
    const outcome = page.locator('.task-outcome');
    expect(await outcome.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    await outcome.getByText(lastPoint).scrollIntoViewIfNeeded();
    await expect(outcome.getByText(lastPoint)).toBeInViewport();
  }
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('dialog').getByRole('button', { name: 'Follow up', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeFocused();
  await expect(reference.getByText(lastPoint)).toHaveCount(1);
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeInViewport();
  expect((await page.getByRole('dialog').boundingBox())!.height).toBeLessThan(600);
  await expect(
    page.getByRole('button', { name: 'Attach images or files', exact: true }),
  ).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Attach folder', exact: true })).toBeInViewport();
  await page.screenshot({ path: 'artifacts/overview-follow-up-mobile.png' });
  await prompt.fill('First point answered.');
  await page.getByRole('button', { name: 'Show response' }).click();
  await lastParagraph.scrollIntoViewIfNeeded();
  await expect(lastParagraph).toBeInViewport();
  await expect(prompt).toBeInViewport();
  const mobileReference = (await reference.boundingBox())!;
  expect(mobileReference.y + mobileReference.height).toBeLessThanOrEqual(
    (await prompt.boundingBox())!.y,
  );
  await prompt.press('End');
  await prompt.pressSequentially(' Last point answered.');
  await expect(lastParagraph).toBeInViewport();
  await page.getByRole('button', { name: 'Hide response' }).click();
  await expect(prompt).toHaveValue('First point answered. Last point answered.');
  await page.getByRole('button', { name: 'Show response' }).click();
  await expect(lastParagraph).toBeInViewport();
  await page.screenshot({ path: 'artifacts/follow-up-response-mobile.png' });
  await page.getByText('Session settings', { exact: true }).click();
  await page.getByLabel('Model', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'artifacts/model-controls-mobile.png' });
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1050 });
  // A rejected reply keeps its prompt and lets the user fix the folder.
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page
    .getByLabel('Your prompt', { exact: true })
    .fill('Keep this reply while I fix the folder');
  await page.getByText('Session settings', { exact: true }).click();
  await page.getByLabel('Working directory', { exact: true }).fill('/missing');
  rejectNextLaunch = true;
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('folder does not exist');
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Keep this reply while I fix the folder',
  );
  await page.getByLabel('Working directory', { exact: true }).fill('/work/reply folder');
  failNextLaunch = true;
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Codex could not start');
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeEnabled();
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Keep this reply while I fix the folder',
  );
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(launches.at(-1).cwd).toBe('/work/reply folder');
  // A monitor ID arrives before Codex passes its startup checks. Keep the draft open.
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Retry this non-Git folder safely');
  rejectGit = true;
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByText('Starting Codex…', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  heldStart = {
    ...heldStart,
    status: 'failed',
    exitCode: 1,
    error: 'Not inside a trusted directory and --skip-git-repo-check was not specified.',
  };
  await expect(page.getByRole('alert')).toContainText('Git-repository check');
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Retry this non-Git folder safely',
  );
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeEnabled();
  await page
    .getByRole('checkbox', { name: 'Allow this run outside a Git repository', exact: true })
    .check();
  await expect(
    page.getByRole('checkbox', { name: 'Bypass approvals and sandbox', exact: true }),
  ).not.toBeChecked();
  const rejectedId = heldStart.id;
  heldStart = null;
  await page.screenshot({ path: 'artifacts/non-git-resume-retry.png' });
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(launches.at(-1).skipGitRepoCheck).toBe(true);
  expect(launches.at(-1).bypass).toBe(false);
  expect(launches.at(-1).id).not.toBe(rejectedId);
  await page.getByLabel('This service runs on this Linux machine').check();
  await expect(page.getByRole('button', { name: 'Update with web2local' })).toBeEnabled();
  await page.getByRole('button', { name: 'Update with web2local' }).click();
  await expect(
    page.getByRole('button', {
      name: new RegExp(`Service ${latestVersion.replaceAll('.', '\\.')} · check updates`),
    }),
  ).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.feed-status')).toHaveText('Live updates');
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await expect(page.getByLabel('Working directory', { exact: true })).toBeFocused();
  await expect(page.getByText('Recent locations', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: '/work/saved project', exact: true }),
  ).toBeVisible();
  await page.getByLabel('Task title', { exact: true }).fill('A remote task');
  await page.getByLabel('Working directory', { exact: true }).fill('/work/pro');
  await page.getByLabel('Working directory', { exact: true }).press('Tab');
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue('/work/project ');
  await page.getByLabel('Working directory', { exact: true }).fill('/work/project with s');
  await page.getByLabel('Working directory', { exact: true }).press('Tab');
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(
    '/work/project with spaces/',
  );
  await page.getByLabel('Working directory', { exact: true }).fill('/work');
  await page.getByRole('button', { name: 'Browse folders', exact: true }).click();
  await page.getByRole('button', { name: 'project with spaces/', exact: true }).click();
  await page.getByRole('button', { name: 'Use this folder', exact: true }).click();
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(
    '/work/project with spaces',
  );
  await page.getByLabel('Your prompt', { exact: true }).fill('Check the project');
  await page.getByLabel('Model', { exact: true }).selectOption('__custom');
  await page.getByLabel('Custom model ID', { exact: true }).fill('provider/custom-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('low');
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveValue('');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('default');
  await page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }).check();
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await expect(page.getByText('Run accepted', { exact: true })).toBeVisible();
  expect(launches.at(-1).mode).toBe('new');
  expect(launches.at(-1).cwd).toBe('/work/project with spaces');
  expect(launches.at(-1).bypass).toBe(true);
  expect(launches.at(-1).model).toBe('provider/custom-model');
  expect(launches.at(-1).reasoningEffort).toBe('low');
  expect(launches.at(-1).serviceTier).toBe('default');
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByRole('button', { name: '/work/project with spaces', exact: true }).click();
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(
    '/work/project with spaces',
  );
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  const sessionRow = page.locator('.session-row').filter({ hasText: '/work/saved project' });
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('subagent');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Tesla', exact: true }).click();
  await expect(page.getByText(/Send follow-ups through its parent conversation/)).toContainText(
    sessionId,
  );
  await page.getByRole('button', { name: 'Close session' }).click();
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('');
  await sessionRow.getByRole('button', { name: 'Rename', exact: true }).click();
  const sessionName = sessionRow.getByRole('textbox', { name: 'Session name' });
  await expect(sessionName).toHaveValue('Review from Overview');
  await sessionName.fill('   ');
  await expect(sessionRow.getByRole('button', { name: 'Save name' })).toBeDisabled();
  await sessionRow.getByRole('button', { name: 'Cancel' }).click();
  await sessionRow.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(sessionName).toHaveValue('Review from Overview');
  await sessionName.fill('Sprint review notes');
  await sessionRow.getByRole('button', { name: 'Save name' }).click();
  await expect(sessionRow.getByRole('button', { name: 'Sprint review notes' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(sessionRow.getByRole('button', { name: 'Sprint review notes' })).toBeVisible();
  await sessionRow.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(page.getByLabel('Model', { exact: true })).not.toBeVisible();
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('fixture-current');
  await expect(page.getByLabel('Reasoning level', { exact: true })).toHaveValue('high');
  await page.getByLabel('Your prompt', { exact: true }).fill('Continue the previous work');
  await page.getByRole('button', { name: 'Show conversation' }).click();
  const history = page.getByRole('region', { name: 'Saved conversation' });
  await history.getByRole('button', { name: 'Expand all' }).click();
  await expect(history.locator('.timeline-event.assistant')).toContainText('Saved reply text');
  await expect(prompt).toHaveValue('Continue the previous work');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(launches.at(-1).mode).toBe('resume');
  expect(launches.at(-1).sessionId).toBe(sessionId);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByLabel('Dashboard password', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Dashboard password', { exact: true })).toBeVisible();
  // An older machine service must not silently ignore overrides from a newer site.
  await page.route(`${service}/api/auth`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    delete body.canConfigureModels;
    delete body.canBrowseDirectories;
    delete body.canRememberRunSettings;
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await expect(page.getByLabel('Dashboard password', { exact: true })).toBeVisible();
  await page.getByLabel('Service address', { exact: true }).fill(service);
  await page.getByLabel('Dashboard password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await page
    .getByRole('navigation')
    .getByRole('button', { name: /^Overview/ })
    .click();
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByText('Session settings', { exact: true }).click();
  await expect(
    page.getByText(
      'Update this machine’s Codex Status service to choose model and reasoning settings.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByLabel('Model', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Fast mode', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await expect(page.getByText('Recent locations', { exact: true })).toBeVisible();
  await page.getByLabel('Working directory', { exact: true }).fill('/work/sav');
  await page.getByLabel('Working directory', { exact: true }).press('Tab');
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue(
    '/work/saved project/',
  );
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await overviewTask.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Follow up on an older service');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(launches.at(-1).model).toBeUndefined();
  expect(launches.at(-1).reasoningEffort).toBeUndefined();
  expect(launches.at(-1).serviceTier).toBeUndefined();
  // Legacy startup failures have a task title and directory but no native session or prompt.
  const legacyId = randomUUID();
  const legacyAt = new Date().toISOString();
  const legacyData: EventData[] = [
    {
      kind: 'created',
      title: 'Read the notes',
      objective: 'Objective not provided',
      project: 'notes',
      machine: 'demo-laptop',
      workingDirectory: '/work/notes',
      demo: false,
    },
    {
      kind: 'error',
      text: 'Not inside a trusted directory and --skip-git-repo-check was not specified.',
    },
    { kind: 'run-ended', exitCode: 1, interrupted: true },
  ];
  store.ingest(
    'local',
    legacyData.map((data, i) => ({
      version: 1,
      id: randomUUID(),
      taskId: legacyId,
      at: legacyAt,
      seq: i + 1,
      data,
    })),
  );
  await page.route(`${service}/api/executions?retryTaskId=${legacyId}`, (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': siteOrigin },
      json: { executions: [] },
    }),
  );
  await page.getByRole('button', { name: /^Finished/ }).click();
  const legacyCard = page.locator(`[data-task-id="${legacyId}"]`);
  const beforeRetry = launches.length;
  await legacyCard.getByRole('button', { name: 'View details' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('The original prompt was not saved');
  await expect(page.getByLabel('Task title', { exact: true })).toHaveValue('Read the notes');
  await expect(page.getByLabel('Your prompt', { exact: true })).toBeEmpty();
  await page.getByRole('button', { name: 'Retry task', exact: true }).click();
  expect(launches.length).toBe(beforeRetry);
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue('/work/notes');
  await expect(page.getByRole('alert')).toContainText('Git-repository check');
  expect(launches.length).toBe(beforeRetry);
  await page.getByRole('button', { name: 'Close run form' }).click();
  await legacyCard.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Read the revised notes');
  await page.getByRole('checkbox', { name: 'Allow this run outside a Git repository' }).check();
  await page.getByRole('button', { name: 'Retry task', exact: true }).click();
  await expect.poll(() => launches.length).toBe(beforeRetry + 1);
  expect(launches.at(-1)).toMatchObject({
    mode: 'new',
    cwd: '/work/notes',
    prompt: 'Read the revised notes',
    skipGitRepoCheck: true,
    bypass: false,
  });
  expect(launches.at(-1).sessionId).toBeUndefined();
  await page.getByRole('button', { name: 'Close run form' }).click();

  // A failed follow-up retries the latest turn in the existing session.
  taskEvent({ kind: 'started', request: 'Check the second request' });
  taskEvent({ kind: 'turn-ended', failed: true, message: 'Fixture turn failed' });
  taskEvent({ kind: 'run-ended', exitCode: 1, interrupted: false });
  await overviewTask.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByLabel('Your prompt', { exact: true })).toHaveValue(
    'Check the second request',
  );
  await page.getByRole('button', { name: 'Retry task', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(launches.at(-1)).toMatchObject({
    mode: 'resume',
    sessionId,
    prompt: 'Check the second request',
  });
  expect(errors).toEqual([]);
  console.log(
    'Public-site browser PASS: no-bridge guidance, denied installation, approved hash-checked deployment contract, one-use pairing, cross-origin SSE/password connection, new/resume forms, legacy startup and failed follow-up retries, mobile layout and no credentials in persistent storage. Native deployment and Codex execution were mocked in this browser check.',
  );
} finally {
  clearInterval(worker);
  await browser.close();
  await app.close();
  await site.close();
  rmSync(dir, { recursive: true, force: true });
}
