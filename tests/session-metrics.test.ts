import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_METRICS_BYTES,
  SessionMetricsReader,
  parseSessionUsage,
} from '../src/collector/session-metrics.js';
import { SessionCatalog } from '../src/collector/catalog.js';
import { historyPageSchema, sessionMetricsSchema } from '../src/shared/sessions.js';

const tokenEvent = (input = 1000, overrides = {}) =>
  JSON.stringify({
    timestamp: '2026-10-22T01:02:03Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 800,
          output_tokens: 100,
          reasoning_output_tokens: 25,
          total_tokens: input + 100,
          ...overrides,
        },
        last_token_usage: { input_tokens: 90, total_tokens: 100 },
        model_context_window: 200000,
      },
      private_content: 'must-not-upload',
    },
  }) + '\n';

test('usage uses the latest cumulative snapshot without adding cache/reasoning or repeated events', () => {
  const result = parseSessionUsage(
    'null\nbroken\n' +
      tokenEvent() +
      tokenEvent(2000) +
      tokenEvent(2000) +
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }) +
      '\n{"incomplete":',
  );
  assert.deepEqual(result, {
    usage: {
      totalTokens: 2100,
      inputTokens: 2000,
      cachedInputTokens: 800,
      outputTokens: 100,
      reasoningOutputTokens: 25,
    },
    contextWindowTokens: 200000,
    recordedAt: '2026-10-22T01:02:03.000Z',
  });
  assert.ok(!JSON.stringify(result).includes('must-not-upload'));
});

test('missing and invalid counters remain unknown while recorded zero remains zero', () => {
  const result = parseSessionUsage(
    tokenEvent(0, {
      total_tokens: '100',
      cached_input_tokens: -1,
      output_tokens: 0,
      reasoning_output_tokens: Number.MAX_SAFE_INTEGER + 1,
    }),
  );
  assert.deepEqual(result.usage, {
    inputTokens: 0,
    cachedInputTokens: null,
    totalTokens: null,
    outputTokens: 0,
    reasoningOutputTokens: null,
  });
  const inconsistent = parseSessionUsage(tokenEvent(10, { reasoning_output_tokens: 101 }));
  assert.equal(inconsistent.usage!.cachedInputTokens, null);
  assert.equal(inconsistent.usage!.reasoningOutputTokens, null);
  assert.deepEqual(parseSessionUsage('{"type":"turn_context","payload":{"total_tokens":123}}'), {
    usage: null,
    contextWindowTokens: null,
    recordedAt: null,
  });
  assert.equal(sessionMetricsSchema.safeParse({ ...result, fileSizeBytes: -1 }).success, false);
});

test('file metrics cache invalidates on changes, stays bounded and never returns log content or paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-metrics-'));
  const path = join(dir, 'session.jsonl');
  const reader = new SessionMetricsReader();
  try {
    writeFileSync(path, tokenEvent());
    const first = reader.read({ path })!;
    assert.equal(first.fileSizeBytes, Buffer.byteLength(tokenEvent()));
    assert.equal(reader.read({ path }), first, 'unchanged files reuse normalized metrics');
    appendFileSync(path, tokenEvent(2000));
    assert.equal(reader.read({ path })!.usage!.totalTokens, 2100);
    assert.ok(!JSON.stringify(first).includes(path));
    writeFileSync(path, tokenEvent() + 'x'.repeat(MAX_METRICS_BYTES + 10));
    const bounded = reader.read({ path })!;
    assert.equal(bounded.usage, null, 'usage outside the tail is not guessed');
    assert.ok(bounded.fileSizeBytes! > MAX_METRICS_BYTES);
    appendFileSync(path, '\n' + tokenEvent(3000));
    assert.equal(reader.read({ path })!.usage!.totalTokens, 3100);
    symlinkSync(path, join(dir, 'link.jsonl'));
    assert.equal(reader.read({ path: join(dir, 'link.jsonl') }), null);
    assert.equal(reader.read({ path: dir }), null);
    assert.equal(reader.read({ path: 'relative.jsonl' }), null);
    rmSync(path);
    assert.equal(reader.read({ path }), null, 'a removed file must not return stale cached usage');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog summaries and refreshed history carry normalized metrics through shared schemas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-catalog-metrics-'));
  const path = join(dir, 'session.jsonl');
  const catalog = new SessionCatalog('machine', (value) => value);
  const thread = {
    id: 'test-session',
    path,
    cliVersion: '0.161.0',
    cwd: '/project',
    name: 'Test',
    source: 'cli',
    createdAt: 1700000000,
  };
  catalog.rpc.connect = async () => {};
  catalog.rpc.request = async (method, params: any) =>
    method === 'thread/list'
      ? { data: params.archived ? [] : [thread], nextCursor: null }
      : { thread: { ...thread, turns: [] } };
  try {
    writeFileSync(path, tokenEvent());
    const sessions = [];
    for await (const batch of catalog.scan()) sessions.push(...batch.sessions);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].metrics!.usage!.totalTokens, 1100);
    assert.ok(!JSON.stringify(sessions).includes(path));
    appendFileSync(path, tokenEvent(2000));
    const page = historyPageSchema.parse(
      await catalog.history(thread.id, { turn: 0, item: 0 }, false, 4000),
    );
    assert.equal(page.metrics!.usage!.totalTokens, 2100);
    assert.ok(!JSON.stringify(page).includes('must-not-upload'));
    assert.equal(
      historyPageSchema.parse({ entries: [], nextCursor: null, readAt: page.readAt }).metrics,
      undefined,
    );
  } finally {
    catalog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('execution counters subtract a single pre-turn baseline, including repeated, missing and reset snapshots', async () => {
  const { ExecutionUsage } = await import('../src/collector/session-metrics.js');
  const saved = { ...parseSessionUsage(tokenEvent()), fileSizeBytes: 100 };
  const acc = new ExecutionUsage(false, saved);
  const end = {
    totalTokens: 1250,
    inputTokens: 1120,
    cachedInputTokens: 550,
    outputTokens: 130,
    reasoningOutputTokens: 60,
  };
  const d = acc.update(end).counters;
  assert.equal(d.inputTokens, 120);
  assert.equal(d.outputTokens, 30);
  assert.equal(d.totalTokens, 150);
  assert.deepEqual(acc.update(end).counters, d);
  assert.equal(acc.update({ ...end, inputTokens: 5 }).counters.inputTokens, null);
  assert.equal(acc.update(end).counters.inputTokens, null);
  assert.equal(new ExecutionUsage(false, null).update(end).counters.totalTokens, null);
  assert.equal(
    new ExecutionUsage(true, null).update({ ...end, outputTokens: null }).counters.outputTokens,
    null,
  );
});
