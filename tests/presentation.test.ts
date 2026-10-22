import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { randomUUID } from 'node:crypto';
import { Markdown } from '../src/web/Markdown.js';
import { promptTitle, userPrompt } from '../src/shared/titles.js';
import { monitoredPrompt } from '../src/collector/progress-instructions.js';
import { sessionSummary, historyPage } from '../src/collector/catalog.js';
import { SessionStore } from '../src/server/sessions.js';
import { Store } from '../src/server/store.js';
import { execArguments } from '../src/collector/exec-runner.js';
import { SessionInformation } from '../src/web/SessionInformation.js';
import type { SessionMetrics, SessionRow } from '../src/shared/sessions.js';

test('session information distinguishes cumulative totals, cache reuse, storage and unavailable metrics', () => {
  const session: SessionRow = {
    ...sessionSummary({ id: 'session', cwd: '/work/project' }, false, 'Machine', (s) => s),
    collectorId: 'collector',
    syncedAt: '2026-10-22T01:02:03.000Z',
    monitoredTaskId: null,
  };
  const metrics: SessionMetrics = {
    usage: {
      totalTokens: 1100,
      inputTokens: 1000,
      cachedInputTokens: 800,
      outputTokens: 100,
      reasoningOutputTokens: 25,
    },
    contextWindowTokens: 200000,
    fileSizeBytes: 2621440,
    recordedAt: '2026-10-22T01:02:03.000Z',
  };
  const render = (metrics: SessionMetrics | null | undefined) =>
    renderToStaticMarkup(createElement(SessionInformation, { session, metrics }));
  const html = render(metrics);
  assert.ok(html.includes(`<dt>Total tokens</dt><dd>${(1100).toLocaleString()}</dd>`));
  assert.ok(html.includes(`<dt>Cached input tokens</dt><dd>${(800).toLocaleString()}</dd>`));
  assert.match(html, /80% of input/);
  assert.match(html, /2\.5 MiB/);
  assert.ok(html.includes(`${(200000).toLocaleString()} tokens`));
  assert.match(html, /Cached tokens are included in input/);
  assert.equal(html.match(/Last recorded model/g)?.length, 1);
  assert.doesNotMatch(html, /Latest request|last_token_usage/);
  for (const missing of [null, undefined]) {
    const unavailable = render(missing);
    assert.match(unavailable, /<dt>Total tokens<\/dt><dd>Unavailable<\/dd>/);
    assert.doesNotMatch(unavailable, /NaN|Infinity/);
  }
  const zero = render({
    ...metrics,
    usage: {
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    },
    fileSizeBytes: 0,
  });
  assert.match(zero, /<dt>Total tokens<\/dt><dd>0<\/dd>/);
  assert.match(zero, /0 B/);
  assert.match(zero, /<dt>Cache reuse<\/dt><dd>Unavailable<\/dd>/);
});

test('unnamed tasks use their own prompt and previews exclude only the launcher footer', () => {
  assert.equal(
    promptTitle('\n# Fix the login failure\nKeep existing settings.'),
    'Fix the login failure',
  );
  assert.notEqual(promptTitle('Fix login'), promptTitle('Improve gallery performance'));
  assert.ok(promptTitle('🙂'.repeat(200)).endsWith('…'));
  const wrapped = monitoredPrompt('Fix the login failure', true, randomUUID());
  const raw = {
    id: randomUUID(),
    name: null,
    preview: wrapped,
    cwd: '/tmp/project',
    source: 'exec',
  };
  const summary = sessionSummary(raw, false, 'PC', (s) => s);
  assert.equal(summary.title, 'Fix the login failure');
  assert.equal(summary.preview, 'Fix the login failure');
  assert.equal(
    sessionSummary({ ...raw, name: 'My chosen title' }, false, 'PC', (s) => s).title,
    'My chosen title',
  );
  const history = historyPage(
    {
      thread: {
        turns: [
          {
            id: 'turn',
            items: [
              { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: wrapped }] },
            ],
          },
        ],
      },
    },
    { turn: 0, item: 0 },
    (s) => s,
    false,
  );
  assert.equal(history.entries[0].text, 'Fix the login failure');
  const quoted =
    'Example:\n\n<codex_status_reporting>\nCodex Status reporting instructions for the user request above:\nexample\n</codex_status_reporting>\nKeep this example visible.';
  assert.equal(userPrompt(quoted), quoted);
  assert.equal(userPrompt(monitoredPrompt(quoted)), quoted);
  const secret = 'fixture-secret-that-must-not-be-cut-before-redaction';
  const clean = sessionSummary({ ...raw, preview: 'A'.repeat(80) + secret }, false, 'PC', (s) =>
    s.replaceAll(secret, '[REDACTED]'),
  );
  assert.ok(!clean.title.includes('fixture-secret'));
  assert.ok(clean.title.includes('[REDACTED]'));
});

test('existing generic cards use saved session names without rewriting task history; named tasks remain searchable', () => {
  const store = new Store(':memory:'),
    sessions = new SessionStore(store),
    taskId = randomUUID(),
    thread = randomUUID();
  try {
    store.ingest('pc', [
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 1,
        at: new Date().toISOString(),
        data: {
          kind: 'created',
          title: 'Codex task',
          objective: 'Unknown',
          project: 'project',
          machine: 'PC',
          demo: false,
        },
      },
      {
        version: 1,
        id: randomUUID(),
        taskId,
        seq: 2,
        at: new Date().toISOString(),
        data: { kind: 'thread', threadId: thread },
      },
    ]);
    const wrapped = monitoredPrompt('Repair account login');
    sessions.ingest(
      'pc',
      randomUUID(),
      [
        sessionSummary(
          { id: thread, preview: wrapped, cwd: '/tmp/project' },
          false,
          'PC',
          (s) => s,
        ),
      ],
      true,
    );
    assert.equal(sessions.displayTask(store.task(taskId)!).title, 'Repair account login');
    assert.equal(store.task(taskId)!.title, 'Codex task');
    assert.equal(
      sessions.list('Repair account', '', 'all', null).sessions[0].title,
      'Repair account login',
    );
    const task = { ...store.task(taskId)!, title: 'Chosen dashboard title' };
    store.db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(task), taskId);
    assert.equal(
      sessions.list('Chosen dashboard', '', 'all', null).sessions[0].title,
      'Chosen dashboard title',
    );
  } finally {
    store.close();
  }
});

test('Markdown renders readable structure without executable HTML, unsafe links, or image requests', () => {
  const text =
    '# Results\n\n**Passed** and `code`.\n\n- [x] Verified\n- Next\n\n| Check | Result |\n|---|---|\n| Test | OK |\n\n```js\nconst x = "<script>";\n```\n\n[Docs](https://example.com/docs) [Bad](javascript:alert%281%29) [Local](file:///etc/passwd)\n\n![tracking](https://tracker.invalid/pixel)\n\n<img src="x" onerror="alert(1)"><script>alert(1)</script>';
  const html = renderToStaticMarkup(createElement(Markdown, { children: text }));
  assert.match(html, /<h1>Results<\/h1>/);
  assert.match(html, /<strong>Passed<\/strong>/);
  assert.match(html, /<table>/);
  assert.match(html, /<pre>/);
  assert.match(html, /href="https:\/\/example.com\/docs"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /<(?:img|script|iframe)\b/);
  assert.doesNotMatch(html, /href="(?:javascript:|file:|data:)/);
  assert.doesNotMatch(html, /src="https:\/\/tracker/);
  const compact = renderToStaticMarkup(
    createElement(Markdown, { inline: true, children: '# **Summary**\n\n- First\n- Second' }),
  );
  assert.match(compact, /<strong>Summary<\/strong>/);
  assert.doesNotMatch(compact, /<(?:h1|p|ul|li|div)\b/);
});

test('non-Git override is explicit, stays separate from sandbox bypass, and follows resume', () => {
  const thread = randomUUID(),
    normal = execArguments('/tmp/plain', ['--sandbox', 'read-only'], thread);
  assert.ok(!normal.includes('--skip-git-repo-check'));
  const args = execArguments(
    '/tmp/plain',
    ['--sandbox', 'read-only', '--skip-git-repo-check'],
    thread,
  );
  assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'));
  assert.ok(args.indexOf('--skip-git-repo-check') > args.indexOf('resume'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
});
