import { chromium, expect, type Locator } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/server/app.js';
import { seedDemo } from '../src/server/demo-data.js';
import type { TaskEvent } from '../src/shared/events.js';
import { SessionStore } from '../src/server/sessions.js';
import { historyPage } from '../src/collector/catalog.js';
import { preferenceFormula, qpFormula } from '../tests/fixtures/math.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-browser-'));
const password = randomUUID();
const usageDirectory = join(dir, 'usage');
mkdirSync(usageDirectory);
process.env.CODEX_HOME = join(dir, 'cli-profile');
mkdirSync(process.env.CODEX_HOME);
writeFileSync(join(process.env.CODEX_HOME, 'signed-in'), 'chatgpt');
writeFileSync(
  join(usageDirectory, 'config.json'),
  JSON.stringify({ codexBin: resolve('tests/fixtures/usage-codex.cjs') }),
);
const watch = { config: join(dir, 'watch.json'), data: join(dir, 'watch-accounts') };
mkdirSync(join(watch.data, 'legacy'), { recursive: true });
writeFileSync(
  watch.config,
  JSON.stringify({ accounts: [{ id: 'legacy', alias: 'Existing account' }] }),
);
writeFileSync(
  join(watch.data, 'legacy', 'usage-cache.json'),
  JSON.stringify({
    lastSuccessAt: Date.now() / 1000 - 480,
    limits: {
      rateLimits: { limitName: 'Codex', primary: { usedPercent: 42, windowDurationMins: 90 } },
    },
    resetCredits: { availableCount: 2 },
  }),
);
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: password,
  sessionSecret: randomUUID(),
  collectors: { test: randomUUID() },
  dbPath: join(dir, 'test.sqlite'),
  webRoot: resolve('web-dist'),
  usage: {
    directory: usageDirectory,
    watch,
    configureWidget: async (action) => ({
      ok: true,
      message: action === 'enable' ? 'Fixture widget connected.' : 'Fixture widget disabled.',
    }),
  },
});
seedDemo(store);
const previewId = 'd0000000-0000-4000-8000-000000000001';
store.db
  .prepare("UPDATE tasks SET json=json_set(json,'$.workingDirectory',?) WHERE id=?")
  .run('/work/overview-location-fixture', previewId);
store.ingest('demo-studio', [
  {
    version: 1,
    id: randomUUID(),
    taskId: previewId,
    seq: store.task(previewId)!.lastSeq + 1,
    at: new Date().toISOString(),
    data: {
      kind: 'progress',
      text:
        '**Cache ready.** Checking `thumbnails` before the regression suite.\nTime remaining: 15–25 minutes\nNext checkpoint in: 5–10 minutes\n\n' +
        preferenceFormula,
    },
  },
]);
const nativeThread = randomUUID();
store.db
  .prepare("UPDATE tasks SET json=json_set(json,'$.threadId',?) WHERE id=?")
  .run(nativeThread, previewId);
const blockedId = 'd0000000-0000-4000-8000-000000000002';
store.ingest('demo-studio', [
  {
    version: 1,
    id: randomUUID(),
    taskId: blockedId,
    seq: store.task(blockedId)!.lastSeq + 1,
    at: new Date().toISOString(),
    data: {
      kind: 'progress',
      text: 'Waiting for the duplicate preference.\nTime remaining: unknown — awaiting your choice\nNext checkpoint in: 1–2 minutes after your choice',
    },
  },
]);
store.db
  .prepare("UPDATE tasks SET json=json_set(json,'$.timeRemaining',?) WHERE id=?")
  .run(
    'unknown — the code paths are mapped; validating the numeric ranges and assembling the file references before the next checkpoint.',
    'd0000000-0000-4000-8000-000000000004',
  );
const catalog = new SessionStore(store);
const sessionMetrics = {
  usage: {
    totalTokens: 125000,
    inputTokens: 120000,
    cachedInputTokens: 96000,
    outputTokens: 5000,
    reasoningOutputTokens: 2000,
  },
  contextWindowTokens: 200000,
  fileSizeBytes: 2621440,
  recordedAt: '2026-10-22T01:02:03.000Z',
};
let historyMetrics = sessionMetrics;
store.heartbeat('test', 'fixture-laptop', 0, 0);
catalog.ingest(
  'test',
  randomUUID(),
  Array.from({ length: 75 }, (_, i) => ({
    id: randomUUID(),
    title: `Session ${String(i).padStart(3, '0')}`,
    preview: 'A saved conversation from a normal Codex terminal.',
    project: 'fixture-project',
    cwd: i < 50 ? '/work/fixture-project' : '/archive/fixture-project',
    machine: 'fixture-laptop',
    source: i % 2 ? 'cli' : 'exec',
    archived: i % 3 === 0,
    createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    updatedAt: new Date(1700000000000 + i * 1000).toISOString(),
    metrics: i === 5 ? sessionMetrics : undefined,
  })),
  true,
);
const metricsSessionId = catalog.list('Session 005', 'test', 'all', null).sessions[0]!.id;
const requestItem = (id: string, text: string) => ({
  id,
  type: 'userMessage',
  content: [{ type: 'text', text }],
});
const historyFixture: {
  thread: {
    turns: {
      id: string;
      status: string;
      completedAt: number;
      items: Record<string, unknown>[];
    }[];
  };
} = {
  thread: {
    turns: [
      {
        id: 'old-turn',
        status: 'completed',
        completedAt: 1699999990,
        items: [
          requestItem('old-request', 'Check the original layout.'),
          {
            id: 'old-command',
            type: 'commandExecution',
            command: 'verify-old-block --summary',
            status: 'completed',
          },
        ],
      },
      {
        id: 'fixture-turn',
        status: 'completed',
        completedAt: 1700000000,
        items: [
          requestItem('long-request', 'Check the historical messages, commands and changed files.'),
          ...Array.from({ length: 85 }, (_, i) => ({
            id: `history-${i}`,
            type: i === 83 ? 'commandExecution' : i === 82 ? 'fileChange' : 'agentMessage',
            command: i === 83 ? 'fixture history command' : undefined,
            changes: i === 82 ? [{ path: 'src/history.ts', kind: 'update' }] : undefined,
            text:
              `Historical message ${i} <script>window.__historyExecuted=true</script>` +
              (i === 84
                ? '\n\n## Verified result\n\n**Readable Markdown** and `inline code`.\n\n- [x] One check\n- Another item\n\n| Check | Result |\n| --- | --- |\n| Rendering | OK |\n\n```js\nconst message = "safe";\n```\n\n[Unsafe](javascript:alert%281%29) ![No remote request](https://tracker.invalid/pixel)\n\n' +
                  preferenceFormula
                : ''),
          })),
        ],
      },
      {
        id: 'latest-turn',
        status: 'completed',
        completedAt: 1700000010,
        items: [
          requestItem('latest-request', 'Summarize the changes.'),
          { id: 'latest-reply', type: 'agentMessage', text: 'The changes are ready for review.' },
        ],
      },
    ],
  },
};
const historyWorker = setInterval(() => {
  for (const job of catalog.poll('test'))
    catalog.finish(
      'test',
      job.id,
      {
        ...historyPage(historyFixture, job.cursor, (s) => s, false),
        metrics: job.sessionId === metricsSessionId ? historyMetrics : null,
      },
      null,
    );
}, 300);
await app.listen({ host: '127.0.0.1', port: 0 });
const { port } = app.server.address() as { port: number };
const browser = await chromium.launch({ headless: true });
mkdirSync('artifacts', { recursive: true });

async function checkBlockNavigation(exchange: Locator) {
  await exchange
    .getByRole('button', { name: 'Jump to bottom of this exchange', exact: true })
    .click();
  await expect(exchange.locator('.exchange-toggle')).toHaveAttribute('aria-expanded', 'true');
  const latest = exchange.locator('[data-last-activity]');
  await expect(latest).toBeFocused();
  // The last action in this block must remain readable below the sticky controls.
  await expect
    .poll(() =>
      latest.evaluate((element) => {
        const reply = element.getBoundingClientRect();
        const navigation = element
          .closest('.request-exchange')!
          .querySelector('.exchange-navigation')!
          .getBoundingClientRect();
        const viewport = element.closest('.detail-body')!.getBoundingClientRect();
        const tabs = element.closest('.detail-body')!.querySelector('.detail-tabs');
        return (
          navigation.top >= (tabs?.getBoundingClientRect().bottom ?? viewport.top) - 1 &&
          reply.top >= navigation.bottom &&
          reply.top < viewport.bottom - 20
        );
      }),
    )
    .toBe(true);
  await expect(exchange.getByRole('group', { name: 'Exchange navigation' })).toBeInViewport();
  await exchange.getByRole('button', { name: 'Jump to top of exchange', exact: true }).click();
  await expect(exchange.locator('.exchange-toggle')).toBeFocused();
  await expect(exchange.locator('.exchange-toggle')).toBeInViewport();
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: `http://127.0.0.1:${port}`,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let imageRequests = 0;
  await page.route('https://tracker.invalid/**', (route) => {
    imageRequests++;
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${port}`);
  await expect(
    page.getByText('Account sign-in is not configured on this website yet.'),
  ).toBeVisible();
  await page.getByLabel('Dashboard password').fill(password);
  await page.getByRole('button', { name: 'Open dashboard' }).click();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await page.getByRole('button', { name: 'Usage', exact: true }).click();
  const usage = page.locator('.usage-page:visible');
  const machineAccount = usage.locator('article').filter({ hasText: 'This PC’s Codex account' });
  await expect(machineAccount).toContainText('28% left');
  await expect(machineAccount.getByRole('button')).toHaveCount(0);
  await expect(usage.getByRole('heading', { name: 'Existing account' })).toBeVisible();
  await expect(usage).toContainText('Stale reading');
  await expect(usage).toContainText('58% left');
  await usage.getByText('Linux desktop mini ball', { exact: true }).click();
  await usage.getByRole('button', { name: 'Enable mini ball' }).click();
  await expect(usage).toContainText('Fixture widget connected.');
  await usage.getByRole('button', { name: 'Disable mini ball' }).click();
  await expect(usage).toContainText('Fixture widget disabled.');
  await usage.getByText('Linux desktop mini ball', { exact: true }).click();
  await page.setViewportSize({ width: 320, height: 790 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.setViewportSize({ width: 1440, height: 1050 });
  await usage.getByLabel('Additional account name', { exact: true }).fill('New account');
  await usage.getByRole('button', { name: 'Add account' }).click();
  const newAccount = usage
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'New account', exact: true }) });
  await expect(newAccount).toBeVisible();
  await usage.getByRole('button', { name: 'Pause polling' }).click();
  await expect(usage).toContainText('Codex Status polling is paused.');
  await newAccount.getByRole('button', { name: 'Sign in' }).click();
  await expect(usage.getByText('FIXTURE-CODE')).toBeVisible();
  await usage.getByRole('button', { name: 'Cancel sign-in' }).click();
  await expect(usage.getByText('FIXTURE-CODE')).toHaveCount(0);
  await newAccount.getByText('Manage account', { exact: true }).click();
  await newAccount.getByRole('button', { name: 'Remove', exact: true }).click();
  await newAccount.getByRole('button', { name: 'Confirm remove' }).click();
  await expect(newAccount).toHaveCount(0);
  await page.getByRole('button', { name: /^Overview/ }).click();
  await page.getByText('Reading preferences', { exact: true }).click();
  const focusReading = page.getByRole('checkbox', { name: 'Focus reading for responses' });
  await expect(focusReading).toBeChecked();
  await expect(page.locator('.app-shell')).toHaveClass(/focus-reading/);
  await focusReading.uncheck();
  await expect(page.locator('.app-shell')).not.toHaveClass(/focus-reading/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await page.getByText('Reading preferences', { exact: true }).click();
  await expect(focusReading).not.toBeChecked();
  await focusReading.check();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your work, in view.' })).toBeVisible();
  await page.getByText('Reading preferences', { exact: true }).click();
  await expect(focusReading).toBeChecked();
  await expect(page.locator('.task-card')).toHaveCount(4);
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Choose a task location' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'All locations 4 tasks', exact: true }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Search locations' }).fill('overview-location-fixture');
  await expect(page.locator('.location-options .location-option')).toHaveCount(1);
  await page.locator('.location-options .location-option').click();
  await expect(page.locator('.task-card')).toHaveCount(1);
  await expect(page.locator(`[data-task-id="${previewId}"]`)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/overview-location-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('button', { name: /^Finished/ }).click();
  await expect(page.locator('.task-card')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No matching tasks' })).toBeVisible();
  await page.getByRole('button', { name: /^Active/ }).click();
  await page.getByRole('textbox', { name: 'Search tasks' }).fill('/work/overview-location-fixture');
  await expect(page.locator('.task-card')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search tasks' }).fill('no matching task');
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.locator('.task-card')).toHaveCount(4);
  // Wrapped time reports must leave every card's footer and actions inside its border.
  await page.evaluate(() => document.fonts.ready);
  for (const width of [2048, 1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 1050 });
    for (const taskCard of await page.locator('.task-card').all()) {
      const cardBox = (await taskCard.boundingBox())!;
      const footerBox = (await taskCard.locator('.card-footer').boundingBox())!;
      expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
      for (const button of await taskCard.locator('.card-footer button').all()) {
        const actionCardBox = (await taskCard.boundingBox())!;
        const buttonBox = (await button.boundingBox())!;
        expect(buttonBox.x).toBeGreaterThan(actionCardBox.x);
        expect(buttonBox.x + buttonBox.width).toBeLessThan(actionCardBox.x + actionCardBox.width);
        expect(buttonBox.y + buttonBox.height).toBeLessThan(actionCardBox.y + actionCardBox.height);
        if (await button.isEnabled()) await button.click({ trial: true });
      }
    }
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    if (!fits) {
      console.log(
        'Overflow elements',
        await page.evaluate(() =>
          [...document.querySelectorAll('body *')]
            .filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
            .map((element) => ({
              tag: element.tagName,
              class: element.className,
              right: element.getBoundingClientRect().right,
            }))
            .slice(0, 16),
        ),
      );
      await page.screenshot({ path: 'artifacts/switching-layout-overflow.png', fullPage: true });
    }
    expect(fits, `page must fit a ${width}px viewport`).toBe(true);
    if (width === 2048 || width === 390)
      await page.locator('.task-grid').screenshot({ path: `artifacts/card-layout-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.screenshot({ path: 'artifacts/dashboard-desktop.png', fullPage: true });
  const card = page.locator('[data-task-id="d0000000-0000-4000-8000-000000000001"]');
  const initial = await card.boundingBox();
  await expect(card.locator('.progress-text strong')).toHaveText('Cache ready.');
  await expect(card.locator('.time-remaining')).toContainText('15–25 minutes');
  await expect(card.locator('.next-checkpoint')).toContainText('5–10 minutes');
  const blockedCard = page.locator(`[data-task-id="${blockedId}"]`);
  await expect(blockedCard.locator('.time-remaining')).toContainText(
    'unknown — awaiting your choice',
  );
  await expect(blockedCard.locator('.next-checkpoint')).toContainText(
    '1–2 minutes after your choice',
  );
  await blockedCard.getByRole('button', { name: 'View details' }).click();
  await expect(page.getByText('Not available yet', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy Codex thread ID' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Copy coordinator reference' })).toBeDisabled();
  await page.getByRole('button', { name: 'Close details' }).click();
  const id = 'd0000000-0000-4000-8000-000000000001';
  const startSeq = store.task(id)!.lastSeq;
  const output =
    '<script>window.__logExecuted=true</script><img src=x onerror="window.__logExecuted=true">\n' +
    'Large output line\n'.repeat(350);
  const events: TaskEvent[] = Array.from({ length: 95 }, (_, i) => ({
    version: 1,
    id: randomUUID(),
    taskId: id,
    seq: startSeq + i + 1,
    at: new Date().toISOString(),
    data: {
      kind: 'command',
      itemId: `browser-${i}`,
      command: `fixture command ${i}`,
      output,
      truncated: true,
      status: 'completed',
      exitCode: 0,
    },
  }));
  store.ingest('demo-studio', events);
  await expect(card.locator('.card-meta')).toContainText(/\d+s since activity/, { timeout: 5000 });
  const activityText = await card.locator('.card-meta').innerText();
  const activitySeconds = Number(/(\d+)s since activity/.exec(activityText)?.[1]);
  expect(activitySeconds).toBeLessThanOrEqual(30);
  const after = await card.boundingBox();
  expect(after?.y).toBe(initial?.y);
  expect(after?.height).toBe(initial?.height);
  await card.getByRole('button', { name: 'View details' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Copy Codex thread ID' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(nativeThread);
  await page.getByRole('button', { name: 'Copy coordinator reference' }).click();
  expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toMatchObject({
    threadId: nativeThread,
    machine: 'studio-mac',
    collector: 'demo-studio',
    cwd: '/work/overview-location-fixture',
  });
  await expect(page.getByRole('dialog')).toContainText('Time remaining (Codex report)');
  await expect(page.getByRole('dialog')).toContainText('15–25 minutes');
  await expect(page.getByRole('dialog')).toContainText('Next checkpoint in (Codex report)');
  await expect(page.getByRole('dialog')).toContainText('5–10 minutes');
  await expect(page.locator('.detail-summary > .response-reading p').first()).toHaveCSS(
    'font-size',
    '15px',
  );
  await expect(page.locator('.detail-summary > .response-reading strong').first()).toHaveText(
    'Cache ready.',
  );
  await expect(page.locator('.detail-summary > .response-reading strong').first()).toHaveCSS(
    'background-color',
    'rgb(224, 241, 232)',
  );
  await expect(page.locator('.detail-summary > .response-reading p').first()).toHaveCSS(
    'color',
    'rgb(41, 62, 55)',
  );
  await expect(page.locator('.detail-summary > .response-reading code').first()).toHaveText(
    'thumbnails',
  );
  const summaryFormula = page.locator('.detail-summary > .markdown-body .katex-display');
  await expect(summaryFormula).toHaveCount(1);
  await expect(page.locator('.detail-summary dd .katex-display')).toHaveCount(1);
  await expect(summaryFormula.locator('.katex-html')).toBeVisible();
  await expect(
    page.locator('.detail-summary .markdown-body h1, .detail-summary .katex-error'),
  ).toHaveCount(0);
  await summaryFormula.screenshot({ path: 'artifacts/preference-formula-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await summaryFormula.scrollIntoViewIfNeeded();
  expect(
    await page
      .locator('.detail-body')
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: 'artifacts/preference-formula-mobile.png' });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('tab', { name: 'commands', exact: true }).click();
  await expect(page.locator('.timeline-event')).toHaveCount(40);
  await expect(page.locator('.output').first()).toContainText('<script>');
  expect(await page.evaluate(() => (window as any).__logExecuted)).toBeUndefined();
  await page.getByRole('button', { name: 'Older events' }).click();
  await expect(page.locator('pre.command').first()).toContainText('fixture command 54');
  await expect(page.locator('.timeline-event')).toHaveCount(40);
  await page.getByRole('tab', { name: 'timeline', exact: true }).click();
  await expect(page.locator('.request-exchange')).toHaveCount(1);
  await expect(page.locator('.exchange-prompt')).toContainText('Reduce load time');
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy latest reply', exact: true })).toHaveCount(0);
  const taskExchange = page.locator('.request-exchange');
  await checkBlockNavigation(taskExchange);
  // Bottom must reach the final command, even when it follows the last text reply.
  await expect(taskExchange.locator('[data-last-activity]')).toContainText('fixture command 94');
  await taskExchange.getByRole('button', { name: 'Fold exchange', exact: true }).click();
  await expect(taskExchange.locator('.exchange-toggle')).toBeFocused();
  await page.locator('.exchange-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('pre.command').filter({ hasText: 'fixture command' })).toHaveCount(95);
  await expect(page.locator('.timeline-event.request')).toContainText('Reduce load time');
  await page.locator('.exchange-toggle').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  store.ingest('demo-studio', [
    {
      version: 1,
      id: randomUUID(),
      taskId: id,
      seq: store.task(id)!.lastSeq + 1,
      at: new Date().toISOString(),
      data: { kind: 'progress', text: 'A new Codex response inside the folded exchange.' },
    },
  ]);
  await expect(page.locator('.exchange-reply')).toContainText(
    'A new Codex response inside the folded exchange.',
    { timeout: 15000 },
  );
  await expect(page.locator('.request-exchange')).toHaveCount(1);
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  await checkBlockNavigation(taskExchange);
  await expect(taskExchange.locator('[data-last-activity]')).toHaveText(
    /A new Codex response inside the folded exchange\./,
  );
  await taskExchange.getByRole('button', { name: 'Fold exchange', exact: true }).click();
  const commandSnippet = 'npm run build';
  const scriptSnippet =
    'for path in "文件.txt" "another file.txt"; do\n  printf \'%s\\n\' "$path"\ndone';
  const followUpReply = [
    '## Result',
    'Run this command, then the script. The inline `path` is just an example.',
    '```bash\n' + commandSnippet + '\n```',
    'This second block is a separate script.',
    '```\n' + scriptSnippet + '\n```',
    'An indented code block also works:',
    '    echo "indented"',
    '```mermaid\nflowchart LR\n  A[Build] --> B[Test]\n```',
    '```mermaid\nflowchart LR\n  ' +
      Array.from({ length: 18 }, (_, i) => `S${i}[Stage ${i}]`).join(' --> ') +
      '\n```',
    String.raw`The step is \(\Delta q\). The QP solved at each iteration is:`,
    qpFormula,
    '完成 ✓',
  ].join('\n\n');
  const followUpData: TaskEvent['data'][] = [
    { kind: 'turn-ended', failed: false },
    { kind: 'run-ended', exitCode: 0, interrupted: false },
    { kind: 'started', request: 'Check the follow-up request separately.' },
    { kind: 'files', changes: [{ path: 'src/follow-up.ts', kind: 'update' }], status: 'completed' },
    { kind: 'progress', text: followUpReply },
  ];
  const followUpSeq = store.task(id)!.lastSeq;
  store.ingest(
    'demo-studio',
    followUpData.map((data, index) => ({
      version: 1,
      id: randomUUID(),
      taskId: id,
      seq: followUpSeq + index + 1,
      at: new Date().toISOString(),
      data,
    })),
  );
  await expect(page.locator('.request-exchange')).toHaveCount(2, { timeout: 15000 });
  await expect(page.locator('.exchange-prompt').first()).toHaveText(
    'Check the follow-up request separately.',
  );
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  // A finished older block must jump past both end markers to its last Codex content.
  const completedExchange = page.locator('.request-exchange').last();
  await checkBlockNavigation(completedExchange);
  await expect(completedExchange.locator('.timeline-event.turn-ended')).toHaveCount(1);
  await expect(completedExchange.locator('.timeline-event.run-ended')).toHaveCount(1);
  await expect(completedExchange.locator('[data-last-activity]')).toHaveClass(/progress/);
  await expect(completedExchange.locator('[data-last-activity]')).toContainText(
    'A new Codex response inside the folded exchange.',
  );
  await expect(
    page.locator('.request-exchange').first().locator('.exchange-toggle'),
  ).toHaveAttribute('aria-expanded', 'false');
  await completedExchange.getByRole('button', { name: 'Fold exchange', exact: true }).click();
  await page.getByRole('button', { name: 'Expand all', exact: true }).click();
  await expect(page.locator('.exchange-toggle[aria-expanded="true"]')).toHaveCount(2);
  await expect(page.locator('.request-exchange').first()).toContainText('src/follow-up.ts');
  const reply = page.locator('.request-exchange').first().locator('.timeline-event.progress');
  const codeCopies = reply.getByRole('button', { name: 'Copy code', exact: true });
  await expect(codeCopies).toHaveCount(3);
  await codeCopies.first().focus();
  await page.keyboard.press('Enter');
  await expect(codeCopies.first()).toHaveText('Copied!');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(commandSnippet);
  await expect(codeCopies.first()).toHaveText('Copy');
  await codeCopies.nth(1).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(scriptSnippet);
  await codeCopies.nth(2).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('echo "indented"');
  const diagrams = reply.locator('.mermaid-block');
  const smallTrigger = diagrams.first().getByRole('button', { name: 'Enlarge diagram' });
  const wideTrigger = diagrams.nth(1).getByRole('button', { name: 'Enlarge diagram' });
  const diagramViewer = page.getByRole('dialog', { name: 'Mermaid diagram' });
  const diagramImage = diagramViewer.getByRole('img');
  const displayWidth = () => diagramImage.evaluate((img) => img.getBoundingClientRect().width);
  await smallTrigger.click();
  const smallWidth = await displayWidth();
  expect(smallWidth).toBeGreaterThan(0);
  await diagramViewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(displayWidth).toBeGreaterThan(smallWidth);
  await diagramViewer.getByRole('button', { name: 'Zoom out' }).click();
  await expect.poll(displayWidth).toBeCloseTo(smallWidth, 0);
  await page.keyboard.press('Escape');
  await expect(smallTrigger).toBeFocused();
  await expect(reply.locator('pre .mermaid-block')).toHaveCount(0);
  const formula = reply.getByRole('region', { name: 'Math formula', exact: true });
  await expect(formula).toHaveCount(1);
  await expect(formula.locator('.katex-html')).toBeVisible();
  await expect(formula.locator('math mtable')).toHaveCount(1);
  await expect(reply.locator('.katex-error')).toHaveCount(0);
  expect(
    await page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.check('16px KaTeX_Main');
    }),
  ).toBe(true);
  await formula.screenshot({ path: 'artifacts/math-formula-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await wideTrigger.click();
  const fit = diagramViewer.getByRole('button', { name: 'Fit', exact: true });
  await expect(fit).toHaveAttribute('aria-pressed', 'true');
  const fittedWidth = await displayWidth();
  const nativeWidth = await diagramImage.evaluate((img: HTMLImageElement) => img.naturalWidth);
  expect(fittedWidth).toBeLessThan(nativeWidth / 4);
  await expect(diagramViewer.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
  await diagramViewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(displayWidth).toBeCloseTo(nativeWidth / 4, 0);
  await diagramViewer.getByRole('button', { name: '100%' }).click();
  await expect.poll(displayWidth).toBe(nativeWidth);
  const canvas = diagramViewer.locator('.image-viewer-canvas');
  await canvas.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  expect(await canvas.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await fit.click();
  await expect.poll(displayWidth).toBe(fittedWidth);
  expect(await canvas.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await diagramViewer.getByRole('button', { name: 'Close enlarged image' }).click();
  await expect(wideTrigger).toBeFocused();
  await formula.scrollIntoViewIfNeeded();
  expect(await formula.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await formula.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => formula.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/math-formula-mobile.png' });
  await checkBlockNavigation(completedExchange);
  await expect(completedExchange.locator('[data-last-activity]')).toHaveClass(/progress/);
  await codeCopies.nth(1).scrollIntoViewIfNeeded();
  await expect(codeCopies.nth(1)).toBeVisible();
  expect(
    await page
      .locator('.detail-body')
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: 'artifacts/copy-script-mobile.png' });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await expect(page.locator('.timeline-event.request .copy-button')).toHaveCount(0);
  await expect(page.locator('.request-exchange').first().locator('pre.command')).toHaveCount(0);
  await expect(
    page
      .locator('.request-exchange')
      .last()
      .locator('pre.command')
      .filter({ hasText: 'fixture command' }),
  ).toHaveCount(95);
  await page.getByRole('button', { name: 'Fold all', exact: true }).click();
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/folded-task-exchanges.png' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: /^Needs attention/ }).click();
  await expect(page.locator('.task-card')).toHaveCount(3);
  await expect(
    page.getByRole('button', { name: 'Give the reading list a fresh start' }),
  ).toBeVisible();
  await page.getByRole('button', { name: /^Finished/ }).click();
  await expect(page.locator('.task-card')).toHaveCount(1);
  await page.getByRole('button', { name: /^All tasks/ }).click();
  await page.getByRole('textbox', { name: 'Search tasks' }).fill('backup');
  await expect(page.locator('.task-card')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search tasks' }).fill('');
  await page.getByRole('button', { name: /^Active/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'artifacts/dashboard-mobile.png', fullPage: true });
  await page.locator('.task-card').first().getByRole('button', { name: 'View details' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Close details' }).click();
  await page.getByRole('button', { name: 'Machines', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Every machine, connected.' })).toBeVisible();
  await page.getByRole('button', { name: 'Connection guide', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Launch a monitored task' })).toBeVisible();
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'All your Codex sessions.' })).toBeVisible();
  await expect(page.locator('.session-row')).toHaveCount(40);
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.screenshot({ path: 'artifacts/sessions-desktop.png', fullPage: true });
  await page.getByRole('button', { name: 'Older sessions', exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(35);
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Choose a session location' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Search locations' })).toBeFocused();
  await page.getByRole('textbox', { name: 'Search locations' }).fill('no-such-folder');
  await expect(page.getByText('No locations match your search.')).toBeVisible();
  await page.getByRole('textbox', { name: 'Search locations' }).fill('/work/');
  await expect(page.locator('.location-options .location-option')).toHaveCount(1);
  await page.locator('.location-options .location-option').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.session-row')).toHaveCount(40);
  await expect(page.locator('.list-caption:visible')).toContainText('50 sessions');
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await expect(page.locator('.location-options [aria-pressed="true"]')).toContainText(
    '/work/fixture-project',
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose location', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Older sessions', exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(10);
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('Session 005');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('no match');
  await expect(
    page.getByText('Try another search or folder, or clear the filters to see all saved sessions.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(40);
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('/archive/');
  await expect(page.locator('.session-row')).toHaveCount(25);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Choose location', exact: true }).click();
  await expect(page.locator('.location-options .location-option')).toHaveCount(2);
  await page.screenshot({ path: 'artifacts/session-location-picker-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: 'Close location picker' }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'artifacts/session-filters-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('Session 005');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'View session →', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Copy Codex thread ID' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(metricsSessionId);
  const information = page.getByRole('region', { name: 'Session information', exact: true });
  await expect(information).toBeVisible();
  await expect(information.locator('.session-metric-cards')).toContainText('125,000');
  await expect(information.locator('.session-metric-cards')).toContainText('96,000');
  await expect(information.locator('.session-metric-cards')).toContainText('2.5 MiB');
  await expect(information).toContainText('80% of input');
  await expect(information).toContainText('200,000 tokens');
  await expect(information.getByText('Latest request', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/session-information-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await information.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'artifacts/session-information-mobile.png' });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await expect(page.locator('.request-exchange')).toHaveCount(2);
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  await expect(page.locator('.exchange-prompt').first()).toHaveText('Summarize the changes.');
  await expect(page.locator('.exchange-prompt').last()).toHaveText(
    'Check the historical messages, commands and changed files.',
  );
  const longExchange = page.locator('.request-exchange').filter({
    has: page.locator('.exchange-prompt', { hasText: 'Check the historical messages' }),
  });
  await expect(longExchange.locator('.copy-button')).toHaveCount(0);
  await expect(longExchange.locator('.timeline-event')).toHaveCount(0);
  await checkBlockNavigation(longExchange);
  await expect(longExchange.locator('[data-last-activity]')).toContainText('Historical message 84');
  await expect(
    page.locator('.request-exchange').first().locator('.exchange-toggle'),
  ).toHaveAttribute('aria-expanded', 'false');
  await longExchange.getByRole('button', { name: 'Fold exchange', exact: true }).click();
  await longExchange.locator('.exchange-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(longExchange.locator('.timeline-event.user')).toContainText(
    'Check the historical messages',
  );
  await expect(
    longExchange.locator('.timeline-event.assistant .response-reading').first(),
  ).toHaveCount(1);
  await expect(longExchange.locator('.timeline-event.user .response-reading')).toHaveCount(0);
  await expect(
    longExchange.locator('.timeline-event.assistant .response-reading p').first(),
  ).toHaveCSS('font-size', '15px');
  await expect(longExchange.locator('strong')).toHaveText('Readable Markdown');
  await expect(longExchange.locator('.timeline-event.assistant strong').first()).toHaveCSS(
    'background-color',
    'rgb(224, 241, 232)',
  );
  await expect(longExchange.locator('.katex-display')).toHaveCount(1);
  await expect(longExchange.locator('.katex-error')).toHaveCount(0);
  await expect(longExchange.locator('table')).toContainText('Rendering');
  await expect(longExchange.locator('pre code')).toContainText('const message');
  await expect(longExchange.locator('pre.command')).toHaveText('fixture history command');
  await expect(longExchange.locator('.timeline-event.files')).toContainText('src/history.ts');
  await expect(page.locator('.timeline-event img')).toHaveCount(0);
  await expect(page.locator('.timeline-event a[href^=javascript]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__historyExecuted)).toBeUndefined();
  expect(imageRequests).toBe(0);
  const historyCopy = longExchange.locator('.timeline-event.assistant').last().getByRole('button', {
    name: 'Copy code',
    exact: true,
  });
  // Clipboard fallback must work inside a modal and restore keyboard focus.
  await page.evaluate(`(async () => {
    await navigator.clipboard.writeText('Before fallback copy');
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => new Promise((_, reject) => {
        setTimeout(() => reject(new DOMException('Permission denied', 'NotAllowedError')), 50);
      }),
    });
  })()`);
  await historyCopy.click();
  await expect(historyCopy).toHaveText('Copied!');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const message = "safe";');
  await expect(historyCopy).toBeFocused();
  await expect(page.locator('textarea[readonly]')).toHaveCount(0);
  // A blocked fallback must report failure, allow retry, and never claim success.
  await page.evaluate(`(() => {
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => false,
    });
  })()`);
  await historyCopy.click();
  await expect(longExchange.getByRole('alert')).toHaveText(
    'Couldn’t copy. Select the code and copy it manually.',
  );
  await expect(historyCopy).toHaveText('Copy');
  await expect(historyCopy).toBeFocused();
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'execCommand');
    Reflect.deleteProperty(navigator.clipboard, 'writeText');
  });
  await historyCopy.click();
  await expect(historyCopy).toHaveText('Copied!');
  await expect(longExchange.getByRole('alert')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await historyCopy.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/copy-code-mobile.png' });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.screenshot({ path: 'artifacts/expanded-session-exchange.png' });
  await longExchange
    .getByRole('button', { name: 'Load earlier activity in this exchange', exact: true })
    .click();
  await expect(longExchange.locator('.timeline-event')).toHaveCount(79, { timeout: 15000 });
  await expect(page.locator('.request-exchange')).toHaveCount(2);
  await longExchange
    .getByRole('button', { name: 'Load earlier activity in this exchange', exact: true })
    .click();
  await expect(page.locator('.request-exchange')).toHaveCount(3, { timeout: 15000 });
  await expect(longExchange.locator('.timeline-event')).toHaveCount(86);
  await expect(longExchange.locator('.timeline-event').first()).toHaveClass(/user/);
  await expect(longExchange.locator('.timeline-event').last()).toContainText(
    'Historical message 84',
  );
  // Loading older pages must leave the destination at this exchange's last activity.
  await checkBlockNavigation(longExchange);
  await expect(longExchange.locator('[data-last-activity]')).toContainText('Historical message 84');
  const oldestExchange = page.locator('.request-exchange').filter({
    has: page.locator('.exchange-prompt', { hasText: 'Check the original layout.' }),
  });
  // This older block has no text reply; Bottom must still open its final command.
  await expect(oldestExchange.locator('.exchange-reply')).toHaveCount(0);
  await checkBlockNavigation(oldestExchange);
  await expect(oldestExchange.locator('[data-last-activity]')).toContainText(
    'verify-old-block --summary',
  );
  await expect(
    page.locator('.request-exchange').first().locator('.exchange-toggle'),
  ).toHaveAttribute('aria-expanded', 'false');
  await expect(longExchange.locator('.exchange-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page.getByRole('button', { name: 'Load older activity', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Fold all', exact: true }).click();
  await expect(page.locator('.timeline-event')).toHaveCount(0);
  await expect(page.locator('.exchange-toggle[aria-expanded="false"]')).toHaveCount(3);
  await page.screenshot({ path: 'artifacts/folded-session-exchanges-desktop.png' });
  await page.getByRole('button', { name: 'Expand all', exact: true }).click();
  await expect(page.locator('.exchange-toggle[aria-expanded="true"]')).toHaveCount(3);
  await page.getByRole('button', { name: 'Fold all', exact: true }).click();
  await longExchange.locator('.exchange-toggle').click();
  historyFixture.thread.turns[2]!.items.push({
    id: 'new-latest-reply',
    type: 'agentMessage',
    command: undefined,
    changes: undefined,
    text: 'An updated summary.',
  });
  historyMetrics = {
    ...sessionMetrics,
    usage: {
      ...sessionMetrics.usage,
      totalTokens: 126000,
      inputTokens: 121000,
      cachedInputTokens: 96800,
    },
  };
  await page.getByRole('button', { name: 'Refresh history', exact: true }).click();
  await expect(page.locator('.exchange-reply').first()).toContainText('An updated summary.', {
    timeout: 15000,
  });
  await expect(longExchange.locator('.exchange-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(information.locator('.session-metric-cards')).toContainText('126,000');
  await expect(longExchange.locator('table')).toBeVisible();
  await page.getByRole('button', { name: 'Fold all', exact: true }).click();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('.exchange-toggle').first().scrollIntoViewIfNeeded();
    expect(
      await page
        .locator('.detail-body')
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    await expect(page.locator('.timeline-event')).toHaveCount(0);
    await page.screenshot({ path: `artifacts/folded-session-exchanges-${width}.png` });
    await checkBlockNavigation(longExchange);
    await longExchange
      .getByRole('button', { name: 'Jump to bottom of this exchange', exact: true })
      .focus();
    await page.keyboard.press('Enter');
    await expect(longExchange.locator('[data-last-activity]')).toBeFocused();
    expect(
      await page
        .locator('.detail-body')
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: `artifacts/session-block-navigation-${width}.png` });
    await longExchange.getByRole('button', { name: 'Fold exchange', exact: true }).click();
    await expect(longExchange.locator('.exchange-toggle')).toBeFocused();
    await expect(longExchange.locator('.timeline-event')).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Close session', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('Session 006');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await expect(page.locator('.session-row')).toContainText('Session 006');
  await page.getByRole('button', { name: 'View session →', exact: true }).click();
  await expect(page.locator('.request-exchange')).toHaveCount(2);
  await expect(information.locator('.session-metric-cards dd')).toHaveText([
    'Unavailable',
    'Unavailable',
    'Unavailable',
  ]);
  await page.getByRole('button', { name: 'Close session', exact: true }).click();
  // Display projection fixture. The coordination service tests supply these fields
  // from actual monitored assignments; this view has no execution service enabled.
  const groupId = randomUUID();
  const due = Date.now();
  const groupIds = [previewId, blockedId, 'd0000000-0000-4000-8000-000000000004'];
  const workerThread = randomUUID();
  for (const [index, id] of groupIds.entries()) {
    const task = store.task(id)!;
    if (index > 0) task.threadId = index === 1 ? workerThread : randomUUID();
    task.coordination = {
      group: groupId,
      coordinator: nativeThread,
      role: (['coordinator', 'worker', 'integration'] as const)[index],
    };
    if (index === 0) {
      task.status = 'waiting_for_workers';
      task.timeRemaining = 'complete';
      task.reportTiming = {
        pending: 1,
        queued: 0,
        blocked: 0,
        missing: 0,
        earliest: due + 5 * 60000,
        latest: due + 10 * 60000,
        firstExpiry: due + 10 * 60000,
      };
    } else if (index === 2) task.status = 'completed';
    store.db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(task), id);
  }
  store.changed();
  await page.getByRole('button', { name: /^Overview/ }).click();
  await page.getByRole('button', { name: /^Active/ }).click();
  const group = page.locator(`.coordination-group[data-group-id="${groupId}"]`);
  await expect(group.locator('.participant-card')).toHaveCount(2);
  const workerCard = group.locator('[data-participant-role="worker"]');
  const integrationCard = group.locator('[data-participant-role="integration"]');
  await expect(workerCard.getByText('Session tokens: Unavailable', { exact: true })).toBeVisible();
  for (const totalTokens of [0, 125000]) {
    catalog.ingest(
      'demo-studio',
      randomUUID(),
      [
        {
          id: workerThread,
          title: 'Worker token fixture',
          preview: '',
          project: 'fixture',
          machine: 'fixture-laptop',
          source: 'exec',
          archived: false,
          createdAt: new Date(due).toISOString(),
          updatedAt: new Date().toISOString(),
          metrics: {
            ...sessionMetrics,
            usage: {
              ...sessionMetrics.usage,
              inputTokens: totalTokens,
              cachedInputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
              totalTokens,
            },
          },
        },
      ],
      false,
    );
    await expect(
      workerCard.getByText('Session tokens: ' + totalTokens.toLocaleString(), { exact: true }),
    ).toBeVisible();
  }
  await expect(
    integrationCard.getByText('Session tokens: Unavailable', { exact: true }),
  ).toBeVisible();
  await expect(group.locator('[data-participant-role="integration"] .badge')).toHaveText(
    'Completed',
  );
  await expect(group.locator('.report-timing')).toHaveText('TIME TO WORKER REPORTSAbout 5–10 min');
  await group.locator('.group-lead').getByRole('button', { name: 'View details' }).click();
  await expect(page.getByRole('dialog').getByText('About 5–10 min', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close details' }).click();
  await page.getByRole('button', { name: /^Finished/ }).click();
  await expect(group.locator('.task-card')).toHaveCount(1);
  await context.setOffline(true);
  await expect(page.getByRole('status')).toContainText('Reconnecting', { timeout: 20000 });
  await context.setOffline(false);
  await expect(page.getByRole('status')).toHaveText('Live updates', { timeout: 15000 });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByLabel('Dashboard password')).toBeVisible();
  expect(errors).toEqual([]);
  console.log(
    'Browser PASS: card footer/action containment at 320–2048px, task flow, session catalog pagination/search, session information metrics/refresh/unavailable values, stored-history pages, request-level exchange folding, per-block sticky top/bottom navigation including older command-only blocks and completed runs that skip turn/run-end markers with keyboard focus and pagination/live updates at desktop/320–390px, commands/files/replies grouped across pages, code-block copying with exact command/script contents and clipboard fallback/retry, Mermaid rendering, keyboard controls and refresh/live-update persistence, text-only logs, desktop/mobile, offline/reconnect and logout. Screenshots in artifacts/.',
  );
} finally {
  clearInterval(historyWorker);
  await browser.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
