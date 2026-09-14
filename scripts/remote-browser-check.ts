import { chromium, expect } from '@playwright/test';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  readFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { SessionStore } from '../src/server/sessions.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';
import { localRelay, until } from '../tests/remote-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-phone-')),
  enrollment = randomUUID();
const previous = {
  PATH: process.env.PATH,
  CODEX_STATUS_FIXTURE_CWD: process.env.CODEX_STATUS_FIXTURE_CWD,
  CODEX_STATUS_FIXTURE_RECORD: process.env.CODEX_STATUS_FIXTURE_RECORD,
};
mkdirSync(join(dir, 'bin'));
copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin/codex'));
chmodSync(join(dir, 'bin/codex'), 0o700);
process.env.PATH = join(dir, 'bin') + ':' + process.env.PATH;
process.env.CODEX_STATUS_FIXTURE_CWD = dir;
process.env.CODEX_STATUS_FIXTURE_RECORD = join(dir, 'calls');
const relay = await localRelay(join(dir, 'relay'), enrollment, 0, true);
const config: AppConfig = {
  dbPath: join(dir, 'pc.sqlite'),
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { local: randomUUID() },
  allowedOrigins: [relay.origin],
};
config.execution = {
  enabled: true,
  collectorId: 'local',
  collectorToken: config.collectors.local,
  machine: 'Browser fixture PC',
  spoolPath: join(dir, 'spool.sqlite'),
  backendUrl: 'http://127.0.0.1:1',
};
const pc = await buildApp(config);
await pc.app.listen({ host: '127.0.0.1', port: 0 });
const pcOrigin = `http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}`;
config.execution.backendUrl = pcOrigin;
const spool = new Spool(config.execution.spoolPath);
const delivery = new Delivery(spool, {
  url: pcOrigin,
  id: 'local',
  token: config.collectors.local,
  machine: 'Browser fixture PC',
});
let flushing = false;
const collector = setInterval(async () => {
  if (flushing) return;
  flushing = true;
  try {
    await delivery.flush();
  } finally {
    flushing = false;
  }
}, 100);
pc.store.heartbeat('local', 'Browser fixture PC', 0, 0);
const catalog = new SessionStore(pc.store),
  sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
catalog.ingest(
  'local',
  randomUUID(),
  [
    {
      id: sessionId,
      title: 'Fixture saved session',
      preview: 'Browser test fixture',
      project: 'Fixture project',
      machine: 'Browser fixture PC',
      cwd: dir,
      source: 'exec',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      archived: false,
    },
  ],
  true,
);
const browser = await chromium.launch({ headless: true });
mkdirSync('artifacts', { recursive: true });
const calls = () =>
  existsSync(join(dir, 'calls'))
    ? readFileSync(join(dir, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((v) => JSON.parse(v))
    : [];
try {
  // Enable through the PC UI, with its normal local operator authentication.
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const setup = await desktop.newPage();
  await setup.route('http://127.0.0.1:7878/**', (r) => r.abort());
  await setup.goto(relay.origin);
  await setup.getByLabel('Service address', { exact: true }).fill(pcOrigin);
  await setup.getByLabel('Dashboard password', { exact: true }).fill(config.viewerPassword);
  await setup.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await expect(setup.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await setup.getByRole('button', { name: 'Machines', exact: true }).click();
  await setup.getByLabel('Relay website', { exact: true }).fill(relay.origin);
  await setup.getByLabel('Enrollment key', { exact: true }).fill(enrollment);
  await setup.getByRole('button', { name: 'Enable remote access', exact: true }).click();
  await expect(setup.getByText('Connected to the relay', { exact: true })).toBeVisible({
    timeout: 15000,
  });
  const code = await setup.getByLabel('Connection code', { exact: true }).inputValue();
  expect(await setup.getByLabel('Connection code', { exact: true }).getAttribute('type')).toBe(
    'password',
  );
  await setup.screenshot({ path: 'artifacts/remote-pc-setup.png', fullPage: true });
  // Phone can only reach the public relay origin. There is no route to the PC.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await phone.newPage(),
    errors: string[] = [],
    apiOrigins = new Set<string>();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) apiOrigins.add(url.origin);
    return url.origin === relay.origin ? route.continue() : route.abort();
  });
  await page.goto(relay.origin);
  await page.getByRole('link', { name: 'Remote control →', exact: true }).click();
  await expect(page.getByLabel('PC connection code', { exact: true })).toBeInViewport();
  await page.screenshot({ path: 'artifacts/remote-phone-connect.png' });
  await page.getByLabel('PC connection code', { exact: true }).fill(code);
  await page.getByRole('button', { name: 'Connect remotely', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await expect(page.locator('.feed-status')).toHaveText('Live updates');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await page.getByRole('button', { name: '+ New task', exact: true }).click();
  await page.getByLabel('Task title', { exact: true }).fill('Phone relay fixture');
  await page.getByLabel('Working directory', { exact: true }).fill(dir);
  await page.getByLabel('Your prompt', { exact: true }).fill('Verify the relay fixture.');
  await page.getByLabel('Model', { exact: true }).selectOption('fixture-model');
  await page.getByLabel('Reasoning level', { exact: true }).selectOption('high');
  await page.getByRole('checkbox', { name: 'Bypass approvals and sandbox' }).check();
  await page.getByRole('button', { name: 'Run task', exact: true }).click();
  await until(() => calls().length === 1, 'Phone did not submit the fixture task');
  expect(calls()[0].args).toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(calls()[0].args).toContain('model_reasoning_effort="high"');
  expect(calls()[0].cwd).toBe(dir);
  await page.getByRole('button', { name: 'Close run form', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Phone relay fixture', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Turn ended · review outcome', { exact: true }).first(),
  ).toBeVisible();
  await page.screenshot({ path: 'artifacts/remote-phone-dashboard.png', fullPage: true });
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page
    .locator('.session-row')
    .filter({ has: page.getByRole('button', { name: 'Fixture saved session', exact: true }) })
    .getByRole('button', { name: 'Reply', exact: true })
    .click();
  await page.getByLabel('Your prompt', { exact: true }).fill('Continue this fixture session.');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await until(() => calls().length === 2, 'Phone did not resume the fixture session');
  expect(calls()[1].args).toContain('resume');
  expect(calls()[1].args).toContain(sessionId);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  pc.remote.stop();
  await expect(page.locator('.feed-status')).toHaveText(/Reconnecting/, { timeout: 10000 });
  await expect(
    page.getByRole('button', { name: 'Phone relay fixture', exact: true }),
  ).toBeVisible();
  pc.remote.start();
  await expect(page.locator('.feed-status')).toHaveText('Live updates', { timeout: 15000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(
    await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage)),
  ).not.toContain(code);
  expect(await page.evaluate(() => document.cookie)).not.toContain('codex_remote');
  expect([...apiOrigins]).toEqual([relay.origin]);
  await setup.getByRole('button', { name: 'Disable remote access', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Remote control', exact: true })).toBeVisible({
    timeout: 15000,
  });
  await page.getByLabel('PC connection code', { exact: true }).fill(code);
  await page.getByRole('button', { name: 'Connect remotely', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('incorrect or was disabled');
  expect(errors).toEqual([]);
  console.log(
    'Remote browser PASS: PC enable/disable, phone code pairing without PC/LAN access, refresh, live SSE, new/resume, folder/model/reasoning/bypass, reconnect, revocation and private browser storage. Worker/HTTP/WebSocket are real local transports; Codex is a fixture.',
  );
} finally {
  clearInterval(collector);
  await until(() => !flushing, 'Collector did not finish its last delivery');
  await browser.close();
  await pc.app.close();
  await relay.mf.dispose();
  spool.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
}
