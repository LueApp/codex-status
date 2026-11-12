import { chromium, expect } from '@playwright/test';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { SessionStore } from '../src/server/sessions.js';
import { SessionCatalog } from '../src/collector/catalog.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';
import { githubFixture, localRelay, login, post, until } from '../tests/remote-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-history-browser-'));
mkdirSync(join(dir, 'bin'));
copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin/codex'));
chmodSync(join(dir, 'bin/codex'), 0o700);
const github = githubFixture();
const relay = await localRelay(join(dir, 'relay'), github, 0, true);
const cookie = await login(relay.origin, github, { id: 101, login: 'alice' });
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  taskId = randomUUID();
const pcs: {
  name: string;
  id: string;
  origin: string;
  password: string;
  pc: Awaited<ReturnType<typeof buildApp>>;
  catalog: SessionCatalog;
  spool: Spool;
  delivery: Delivery;
  rpcLog: string;
}[] = [];
const browser = await chromium.launch({ headless: true });
let busy = false;
const collectorErrors: string[] = [];
const collector = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    for (const entry of pcs) {
      const { jobs } = (await (
        await entry.delivery.post('/api/ingest/history/poll', {})
      ).json()) as {
        jobs: { id: string; sessionId: string; cursor: { turn: number; item: number } }[];
      };
      for (const job of jobs) {
        const page = await entry.catalog.history(job.sessionId, job.cursor, false, 4000);
        await entry.delivery.post('/api/ingest/history/result', { id: job.id, page, error: null });
      }
    }
  } catch (cause) {
    collectorErrors.push((cause as Error).message);
  } finally {
    busy = false;
  }
}, 100);
try {
  for (const name of ['PC A', 'PC B']) {
    const password = randomUUID(),
      token = randomUUID();
    const pc = await buildApp({
      mode: 'local',
      dbPath: ':memory:',
      viewerPassword: password,
      sessionSecret: randomUUID(),
      collectors: { local: token },
      allowedOrigins: [relay.origin],
    });
    await pc.app.listen({ host: '127.0.0.1', port: 0 });
    const origin = `http://127.0.0.1:${(pc.app.server.address() as { port: number }).port}`;
    pc.store.heartbeat('local', name, 0, 0);
    pc.store.ingest('local', [
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 1,
        at: new Date().toISOString(),
        data: {
          kind: 'created',
          title: `${name} task`,
          objective: 'Continue an existing conversation',
          project: dir,
          machine: name,
          demo: false,
        },
      },
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 2,
        at: new Date().toISOString(),
        data: { kind: 'thread', threadId: sessionId },
      },
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 3,
        at: new Date().toISOString(),
        data: { kind: 'progress', text: `Current monitored message on ${name}` },
      },
    ]);
    const historyFile = join(dir, name + '.json'),
      rpcLog = join(dir, name + '.rpc');
    writeFileSync(
      historyFile,
      JSON.stringify({
        [sessionId]: Array.from({ length: 25 }, (_, i) => ({
          id: `turn-${i}`,
          startedAt: 1700000000 + i,
          completedAt: 1700000001 + i,
          status: 'completed',
          items: [
            {
              id: `question-${i}`,
              type: 'userMessage',
              content: [{ type: 'text', text: `${name} previous question ${i}` }],
            },
            { id: `answer-${i}`, type: 'agentMessage', text: `${name} previous answer ${i}` },
          ],
        })),
      }),
    );
    const catalog = new SessionCatalog(name, (value) => value, {
      ...process.env,
      PATH: join(dir, 'bin') + ':' + process.env.PATH,
      CODEX_STATUS_FIXTURE_CWD: dir,
      CODEX_STATUS_FIXTURE_HISTORY_FILE: historyFile,
      CODEX_STATUS_FIXTURE_RPC_LOG: rpcLog,
    });
    const spool = new Spool(join(dir, name + '.sqlite'));
    const delivery = new Delivery(spool, { url: origin, id: 'local', token, machine: name });
    const pair = (await pc.remote.startPair(relay.origin)).pairing!;
    expect(
      (await post(relay.origin, '/remote/enrollment/claim', { code: pair.code }, cookie)).status,
    ).toBe(200);
    await pc.remote.confirm(pair.id, 'github:101');
    await until(() => pc.remote.status().state === 'connected', 'PC not connected');
    const id = JSON.parse(
      (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
    ).deviceId;
    await post(relay.origin, `/remote/machines/${id}/rename`, { name }, cookie);
    pcs.push({ name, id, origin, password, pc, catalog, spool, delivery, rpcLog });
  }
  const [a, b] = pcs;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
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
  const errors: string[] = [],
    calls: { url: string; body: any }[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/'))
      calls.push({ url: request.url(), body: request.postDataJSON() });
  });
  await page.route('**/*', (route) =>
    [relay.origin, a.origin].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.goto(relay.origin + '/#remote');
  await page.getByLabel('Service address', { exact: true }).fill(a.origin);
  await page.getByLabel('Dashboard password', { exact: true }).fill(a.password);
  await page.getByRole('button', { name: 'Open dashboard', exact: true }).click();
  await page.getByRole('button', { name: 'View details', exact: true }).click();
  await page.getByRole('tab', { name: 'Conversation history', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC A previous answer 24', {
    timeout: 15000,
  });
  await page.getByRole('button', { name: 'Load older activity', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC A previous question 0', {
    timeout: 15000,
  });
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('all');
  const localCard = page.locator(`.remote-task[data-machine-id="${a.id}"]`);
  await expect(localCard.locator('.remote-task-origin')).toContainText('Local');
  await expect(
    page
      .getByRole('combobox', { name: 'Workspace', exact: true })
      .locator(`option[value="direct:${a.origin}"]`),
  ).toHaveCount(0);
  a.pc.remote.stop();
  await localCard.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(page.getByRole('dialog').locator('.connection-route')).toHaveText(
    'PC A · Local connection',
  );
  const localReadsBefore = calls.filter(
    (call) => call.url === a.origin + '/api/sessions/history',
  ).length;
  await page.getByRole('button', { name: 'Read previous conversation', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC A previous answer 24', {
    timeout: 15000,
  });
  expect(
    calls.filter((call) => call.url === a.origin + '/api/sessions/history').length,
  ).toBeGreaterThan(localReadsBefore);
  expect(
    calls.some((call) => call.url.includes(`/remote/machines/${a.id}/api/sessions/history`)),
  ).toBe(false);
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await page
    .locator(`.remote-task[data-machine-id="${b.id}"]`)
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toContainText('Current monitored message on PC B');
  await expect(page.getByRole('dialog').locator('.connection-route')).toHaveText(
    'PC B · Remote connection',
  );
  await page.getByRole('button', { name: 'Read previous conversation', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC B previous answer 24', {
    timeout: 15000,
  });
  await expect(page.getByRole('dialog')).not.toContainText('PC A previous answer');
  await page.getByRole('button', { name: 'Load older activity', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC B previous question 0', {
    timeout: 15000,
  });
  await page.goBack();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toHaveValue(
    'remote:' + a.id,
  );
  await page.goForward();
  await expect(page.getByRole('dialog')).toContainText('PC B previous question 0', {
    timeout: 15000,
  });
  let interruptHistory = true;
  await page.route(`**/remote/machines/${b.id}/api/sessions/history/*`, (route) =>
    interruptHistory
      ? route.fulfill({ status: 503, json: { error: 'Fixture history interruption' } })
      : route.continue(),
  );
  await page.getByRole('button', { name: 'Refresh history', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText(
    'Fixture history interruption',
  );
  await page.getByRole('button', { name: 'Retry history', exact: true }).click({ trial: true });
  interruptHistory = false;
  await page.getByRole('button', { name: 'Retry history', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh history', exact: true })).toBeEnabled({
    timeout: 15000,
  });
  await expect(page.getByRole('dialog')).toContainText('PC B previous answer 24');
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  new SessionStore(b.pc.store).ingest(
    'local',
    randomUUID(),
    [
      {
        id: sessionId,
        title: 'Saved conversation',
        preview: 'Earlier discussion',
        project: dir,
        machine: b.name,
        source: 'cli',
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    true,
  );
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('remote:' + b.id);
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page.locator('.account-sessions:visible .session-name').click();
  await expect(page.getByRole('dialog')).toContainText('PC B previous answer 24', {
    timeout: 15000,
  });
  await page.getByRole('button', { name: 'Load older activity', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('PC B previous question 0', {
    timeout: 15000,
  });
  expect(
    calls
      .filter((call) => call.url.includes('/remote/') && call.url.endsWith('/api/sessions/history'))
      .every(
        (call) =>
          call.url.includes(`/remote/machines/${b.id}/`) && call.body.sessionId === sessionId,
      ),
  ).toBe(true);
  expect(calls.some((call) => /\/api\/executions(?:\/|$)/.test(call.url))).toBe(false);
  for (const entry of pcs) {
    const methods = readFileSync(entry.rpcLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method);
    expect(methods.every((method) => ['initialize', 'thread/read'].includes(method))).toBe(true);
    expect(entry.pc.store.snapshot(35000).tasks).toHaveLength(1);
  }
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/remote-conversation-history.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  expect(collectorErrors).toEqual([]);
  console.log(
    'History browser PASS: local and remote task history before catalog sync, saved Sessions history, older conversation pages, identical IDs on two PCs, workspace restoration, retry, mobile layout, and read-only collection. Relay, collector HTTP, and catalog transport are real; Codex history is a fixture.',
  );
} finally {
  clearInterval(collector);
  await browser.close();
  await until(() => !busy, 'History collector did not settle');
  for (const entry of pcs) {
    entry.catalog.close();
    await entry.pc.app.close();
    entry.spool.close();
  }
  await relay.mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
