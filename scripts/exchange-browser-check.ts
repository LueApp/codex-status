// Integration check with the installed Codex CLI. All threads are disposable,
// and the only model provider is this loopback Responses fixture.
import { chromium, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { buildApp } from '../src/server/app.js';
import { SessionStore } from '../src/server/sessions.js';
import { SessionCatalog } from '../src/collector/catalog.js';
import { Spool } from '../src/collector/spool.js';
import type { ExecutionRecord } from '../src/shared/execution.js';
import type { ExchangePreview, ExchangeResult } from '../src/shared/exchange-actions.js';

const dir = mkdtempSync(join(tmpdir(), 'exchange-check-'));
const profile = join(dir, 'profile'),
  cwd = join(dir, 'work');
mkdirSync(profile);
mkdirSync(cwd);
const inputs: string[] = [];
const provider = createServer(async (req, res) => {
  if (!req.url?.endsWith('/responses')) return res.writeHead(404).end();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const input = JSON.parse(
    (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(body) : body).toString(),
  ).input;
  inputs.push(JSON.stringify(input));
  const i = inputs.length;
  if (JSON.stringify(input.at(-1)).includes('INTERRUPT_TEST')) return;
  const item = {
    type: 'message',
    id: 'msg_' + i,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Fixture answer ' + i, annotations: [] }],
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const data of [
    { type: 'response.created', response: { id: 'resp_' + i, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_' + i,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
      },
    },
  ])
    res.write('event: ' + data.type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  res.end();
});
await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
writeFileSync(
  join(profile, 'config.toml'),
  `model_provider="fixture"
model="gpt-5.4"
check_for_update_on_startup=false
[model_providers.fixture]
name="Local fixture"
base_url="http://127.0.0.1:${(provider.address() as { port: number }).port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
[analytics]
enabled=false
`,
);
const browser = await chromium.launch({ headless: true });
Object.assign(process.env, {
  HOME: dir,
  CODEX_HOME: profile,
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1',
});
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
const password = randomUUID(),
  token = randomUUID(),
  spoolPath = join(dir, 'spool.sqlite');
const { app, store } = await buildApp({
  mode: 'local',
  webRoot: resolve('web-dist'),
  dbPath: join(dir, 'dashboard.sqlite'),
  sessionSecret: randomUUID(),
  viewerPassword: password,
  collectors: { local: token },
  execution: {
    enabled: true,
    collectorId: 'local',
    collectorToken: token,
    machine: 'test',
    spoolPath,
    backendUrl: 'http://127.0.0.1:1',
  },
});
const spool = new Spool(spoolPath);
const sessions = new SessionStore(store);
const catalog = new SessionCatalog('test', (s) => s, undefined, spool);
let loading = false;
const collector = setInterval(async () => {
  const batch = spool.batch();
  if (batch.length) {
    store.ingest('local', batch);
    spool.ack(batch.map((e) => e.id));
  }
  if (loading) return;
  loading = true;
  try {
    for (const job of sessions.poll('local')) {
      const page = await catalog.history(job.sessionId, job.cursor, false, 4000);
      sessions.finish('local', job.id, page, null);
    }
  } finally {
    loading = false;
  }
}, 80);
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password } });
  const headers = { authorization: 'Bearer ' + login.json().session };
  const post = async <T>(path: string, body: object) => {
    const reply = await app.inject({ method: 'POST', url: path, headers, payload: body });
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json<T>();
  };
  async function send(prompt: string, sessionId?: string) {
    const id = randomUUID();
    await post('/api/executions', {
      id,
      mode: sessionId ? 'resume' : 'new',
      sessionId,
      cwd,
      skipGitRepoCheck: true,
      sandbox: 'read-only',
      prompt,
    });
    const record = () =>
      JSON.parse(
        String(store.db.prepare('SELECT json FROM executions WHERE id=?').get(id)!.json),
      ) as ExecutionRecord;
    await expect
      .poll(() => record().status, { timeout: 15000 })
      .toBe(prompt === 'INTERRUPT_TEST' ? 'running' : 'ended');
    await expect
      .poll(() => store.task(record().taskId!)?.status)
      .toBe(prompt === 'INTERRUPT_TEST' ? 'running' : 'review');
    return record();
  }
  const first = await send('KEEP_ME');
  const sessionId = first.sessionId!,
    taskId = first.taskId!;
  const select = async (turnId: string) => {
    const selection = { collectorId: 'local', sessionId, turnId };
    const preview = await post<ExchangePreview>('/api/sessions/exchange', {
      ...selection,
      action: 'preview',
    });
    return {
      preview,
      apply: (action: string) =>
        post<ExchangeResult>('/api/sessions/exchange', {
          ...selection,
          action,
          id: randomUUID(),
          revision: preview.revision,
          stopExecution: preview.stopExecution,
        }),
    };
  };
  const starts = () =>
    store
      .timeline(taskId)
      .events.flatMap((e) => (e.data.kind === 'started' ? [e.data.turnId!] : []));
  await send('WRONG_REPLY', sessionId);
  await send('LATER_REPLY', sessionId);
  store.heartbeat('local', 'test', 0, 0);
  for await (const page of catalog.scan())
    sessions.ingest('local', page.scanId, page.sessions, page.final);
  const target = await select(starts()[1]);
  expect(target.preview.draft).toBe('WRONG_REPLY');
  expect(target.preview.count).toBe(2);
  console.log('Three monitored turns recorded. Preview confirmed.');
  const fork = await target.apply('forkBefore');
  await send('ON_FORK', fork.sessionId);
  expect(inputs.at(-1)).toContain('KEEP_ME');
  expect(inputs.at(-1)).not.toMatch(/WRONG_REPLY|LATER_REPLY/);
  expect(starts()).toHaveLength(3);
  await target.apply('revert');
  expect(starts()).toHaveLength(1);
  expect(store.task(taskId)?.outcome).toBe('Fixture answer 1');
  await send('AFTER_REVERT', sessionId);
  expect(inputs.at(-1)).toContain('KEEP_ME');
  expect(inputs.at(-1)).not.toMatch(/WRONG_REPLY|LATER_REPLY|ON_FORK/);
  console.log('Fork and in-place revert verified in subsequent model requests.');
  await send('INTERRUPT_TEST', sessionId);
  await expect.poll(() => inputs.at(-1)).toContain('INTERRUPT_TEST');
  const active = await select(starts()[0]);
  expect(active.preview.stopExecution).toBeTruthy();
  await active.apply('revert');
  expect(starts()).toHaveLength(2);
  await send('NEXT_TEST', sessionId);
  expect(inputs.at(-1)).not.toContain('INTERRUPT_TEST');
  console.log('Active turn stopped and reverted. No interrupted prompt in next request.');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const prompt = page.getByLabel('Your prompt', { exact: true });
  const openExchange = async (text: string) => {
    await page
      .locator('.request-exchange:visible')
      .filter({ hasText: text })
      .getByRole('button', { name: 'Revert / fork' })
      .click({ timeout: 8000 });
    await expect(page.locator('.exchange-dialog blockquote')).toHaveText(text);
  };
  // Let the live snapshot overtake the action response, as can happen on a remote PC.
  await page.route('**/api/sessions/exchange', async (route) => {
    if (route.request().postDataJSON().action !== 'revert') return route.continue();
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 700));
    await route.fulfill({ response });
  });
  await page.goto(origin);
  await page.getByLabel('Dashboard password').fill(password);
  await button('Open dashboard').click();
  page.setDefaultTimeout(8000);
  const openTask = () =>
    page
      .locator('.task-card')
      .filter({ hasText: 'KEEP_ME' })
      .filter({ hasNotText: 'Fork ·' })
      .first()
      .getByRole('button', { name: 'View details' })
      .click({ timeout: 8000 });
  await openTask();
  await openExchange('NEXT_TEST');
  await button('Cancel').click();
  expect(starts()).toHaveLength(3);
  await openExchange('NEXT_TEST');
  await button('Revert exchange').click();
  await expect(prompt).toHaveValue('NEXT_TEST');
  await expect(page.locator('.history-note')).toContainText('Conversation reverted');
  await button('Close run form').click();
  await openTask();
  await expect(page.locator('.request-exchange:visible')).toHaveCount(2);
  await expect(page.locator('.task-dialog:visible')).not.toContainText('NEXT_TEST');
  await button('Close details').click();
  await send('INTERRUPT_TEST', sessionId);
  await expect.poll(() => inputs.at(-1)).toContain('INTERRUPT_TEST');
  await openTask();
  await openExchange('INTERRUPT_TEST');
  await button('Stop and revert exchange').click();
  await expect(prompt).toHaveValue('INTERRUPT_TEST');
  await button('Close run form').click();
  await page.setViewportSize({ width: 320, height: 760 });
  await button('Sessions').click();
  const session = page
    .locator('.session-row')
    .filter({ hasText: 'KEEP_ME' })
    .filter({ hasNotText: 'Fork ·' })
    .first();
  await session.getByRole('button', { name: 'View session →' }).click({ timeout: 8000 });
  await openExchange('KEEP_ME');
  await expect(button('Revert 2 turns')).toBeVisible();
  expect(
    await page.locator('.exchange-dialog').evaluate((e) => e.scrollWidth <= e.clientWidth),
  ).toBe(true);
  await button('Fork through this exchange').click();
  await expect(prompt).toHaveValue('');
  await expect(page.locator('.history-note')).toContainText('Fork created');
  await button('Show conversation').click();
  await expect(page.locator('.run-dialog .request-exchange')).toHaveCount(1, { timeout: 8000 });
  await expect(page.locator('.run-dialog .request-exchange')).toContainText('KEEP_ME');
  await button('Close run form').click();
  await session.getByRole('button', { name: 'View session →' }).click();
  await openExchange('KEEP_ME');
  await button('Revert 2 turns').click();
  await expect(prompt).toHaveValue('KEEP_ME');
  expect(starts()).toHaveLength(0);
  expect(errors).toEqual([]);
  console.log(
    'Browser passed timeline, cancel, draft, session history, mobile fork, and full revert.',
  );
  const refreshed = await catalog.history(sessionId, { turn: 0, item: 0 }, false, 4000);
  expect(refreshed.entries).toHaveLength(0);
  for await (const batch of catalog.scan())
    sessions.ingest('local', batch.scanId, batch.sessions, batch.final);
  const saved = sessions
    .list('', 'local', 'all', null)
    .sessions.find((session) => session.id === sessionId);
  expect(saved?.preview ?? '').not.toContain('KEEP_ME');
  await send('RESTARTED', sessionId);
  expect(inputs.at(-1)).not.toContain('KEEP_ME');
  for await (const batch of catalog.scan())
    sessions.ingest('local', batch.scanId, batch.sessions, batch.final);
  expect(
    sessions.list('', 'local', 'all', null).sessions.find((s) => s.id === sessionId)?.preview,
  ).toBe('RESTARTED');
  console.log('New first prompt replaced the old preview on a fresh catalog scan.');
} finally {
  clearInterval(collector);
  await browser.close();
  catalog.close();
  spool.close();
  await app.close();
  provider.closeAllConnections();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}
