import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readSelection,
  selectSettings,
  capabilities,
  publicSetting,
} from '../src/collector/dot-models.js';
import { turnMetrics } from '../src/server/dot/usage.js';
import { ExecutionUsage } from '../src/collector/session-metrics.js';
import type { ExecutionRecord } from '../src/shared/execution.js';
import { sessionArgs } from '../src/server/dot/binding.js';

function model(model: string, efforts: string[], isDefault = false) {
  return {
    model,
    defaultReasoningEffort: efforts[0],
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
    isDefault,
    serviceTiers: [{ id: 'priority' }],
  };
}
const bucket = {
  credits: { hasCredits: false, unlimited: false },
  spendControlReached: false,
  rateLimitReachedType: null,
};
const allowance = { ordinaryUsageAllowed: true, rateLimits: bucket };
function fixture(limits: unknown = allowance, config: object = {}, type = 'chatgpt') {
  const calls: string[] = [];
  return {
    calls,
    async request(method: string, p: any) {
      calls.push(method);
      switch (method) {
        case 'account/read':
          assert.equal(p.refreshToken, false);
          return { account: { type, email: 'private' } };
        case 'account/rateLimits/read':
          assert.equal(p.excludeResetCreditDetails, true);
          return limits;
        case 'config/read':
          return {
            config: {
              model: 'primary',
              model_reasoning_effort: 'high',
              privateData: 'private',
              ...config,
            },
          };
        case 'model/list':
          return p.cursor
            ? { data: [model('small', ['low', 'medium']), model('primary', ['other'])] }
            : {
                data: [
                  model('primary', ['medium', 'high'], true),
                  { ...model('private', ['other']), hidden: true },
                  model('/private/path', ['other']),
                ],
                nextCursor: 'next',
              };
        default:
          throw Error('unexpected mutation');
      }
    },
  };
}
test('Dot selection follows visible catalog efforts and chooses a supported model for the workload', async () => {
  const rpc = fixture();
  const c = await readSelection(rpc, '.');
  assert.equal(c.included, true);
  assert.deepEqual(rpc.calls, [
    'config/read',
    'account/read',
    'model/list',
    'model/list',
    'account/rateLimits/read',
  ]);
  assert.deepEqual(
    c.models.map((m) => m.model),
    ['primary', 'small'],
  );
  assert.ok(!JSON.stringify(c).includes('private'));
  const select = (overrides: Partial<Parameters<typeof selectSettings>[1]>) =>
    selectSettings({ ...c, canSelect: true, reason: null }, { mode: 'new', ...overrides });
  assert.deepEqual(select({ workload: 'routine' }), {
    model: 'small',
    reasoningEffort: 'low',
    serviceTier: 'default',
  });
  assert.equal(select({ workload: 'complex' }).reasoningEffort, 'high');
  assert.equal(select({ workload: 'balanced' }).reasoningEffort, 'medium');
  assert.equal(select({ model: 'small', workload: 'complex' }).reasoningEffort, 'low');
  assert.deepEqual(select({ mode: 'resume', serviceTier: 'default' }), { serviceTier: 'default' });
  for (const option of [
    { model: 'private' },
    { reasoningEffort: 'other' },
    { model: 'small', reasoningEffort: 'high' },
    { mode: 'resume', reasoningEffort: 'medium' },
    { serviceTier: 'priority' },
  ])
    assert.throws(() => select(option));
  for (const serviceTier of ['fast', 'priority', 'ultrafast', 'auto'])
    assert.ok(
      !sessionArgs.start_session.safeParse({ target: 'x', prompt: 'check', key: 'k', serviceTier })
        .success,
    );
});
test('Dot selection denies API, unknown or credit-backed usage and never substitutes balances or reset times', async () => {
  for (const limits of [
    null,
    {},
    { ...allowance, ordinaryUsageAllowed: null },
    { ...allowance, ordinaryUsageAllowed: false },
    ...[
      {},
      { credits: null },
      { credits: { hasCredits: true, unlimited: false } },
      { credits: { hasCredits: false, unlimited: true } },
      { spendControlReached: true },
      { rateLimitReachedType: 'limit' },
    ].map((b) => ({ ...allowance, rateLimits: Object.keys(b).length ? { ...bucket, ...b } : b })),
  ]) {
    const c = await readSelection(fixture(limits), '.');
    assert.ok(!c.included);
    assert.throws(() =>
      selectSettings(
        { ...c, canSelect: c.included, reason: 'included-only-unverified' },
        { mode: 'new', model: 'primary' },
      ),
    );
  }
  for (const provider of [
    fixture(allowance, {}, 'apiKey'),
    fixture(allowance, { model_provider: 'other' }),
    fixture(allowance, { openai_base_url: 'other' }),
  ])
    await assert.rejects(readSelection(provider, '.'));
  for (const unsafe of ['secret/dir', 'sk-' + 'x'.repeat(16), 'y'.repeat(43), null])
    assert.equal(publicSetting(unsafe), null);
});
test('Dot discovery fails closed and coalesces an unavailable catalog by target', async () => {
  const path = process.env.PATH;
  try {
    process.env.PATH = '';
    const one = capabilities('.', 'first');
    assert.equal(one, capabilities('.', 'first'));
    assert.notEqual(one, capabilities('.', 'second'));
    const c = await one;
    assert.equal(c.status, 'unknown');
    assert.equal(c.canSelect, false);
    assert.equal(c.defaults, null);
    assert.throws(() => selectSettings(c, { mode: 'new', workload: 'balanced' }));
  } finally {
    process.env.PATH = path;
  }
});
test('Dot metrics withhold missing counters, drops and invalid durations without guessing observed settings', () => {
  const record = {
    turnStarted: true,
    completionObserved: true,
    status: 'ended',
    createdAt: new Date(105).toISOString(),
    turnMetrics: { requested: { model: 'primary' }, thread: { model: 'different' }, runMs: 0 },
  } as ExecutionRecord;
  const counters = {
    totalTokens: 20,
    inputTokens: 16,
    cachedInputTokens: 12,
    outputTokens: 4,
    reasoningOutputTokens: 2,
  };
  const usage = new ExecutionUsage(true, null);
  record.usage = usage.update(counters);
  assert.equal(turnMetrics(record, 100).queueMs, 5);
  assert.equal(turnMetrics(record, 100).runMs, 0);
  assert.equal(turnMetrics(record).usage?.uncachedInputTokens, 4);
  assert.equal(turnMetrics(record).settings?.observed, null);
  record.usage = usage.update({ ...counters, cachedInputTokens: 1 });
  assert.equal(turnMetrics(record).usage?.uncachedInputTokens, null);
  record.usage = usage.update(counters);
  assert.equal(turnMetrics(record).usage?.cachedInputTokens, null);
  assert.equal(turnMetrics(record, 106).queueMs, null);
  record.completionObserved = false;
  assert.equal(turnMetrics(record, 0).runMs, null);
  assert.equal(turnMetrics(record, 0).queueMs, null);
  assert.equal(turnMetrics({} as ExecutionRecord).settings, null);
});
