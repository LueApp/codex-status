import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readSelection,
  selectSettings,
  selectionPolicy,
  turnSpeed,
  capabilities,
  publicSetting,
} from '../src/collector/dot-models.js';
import { turnMetrics } from '../src/server/dot/usage.js';
import { ExecutionUsage } from '../src/collector/session-metrics.js';
import type { ExecutionRecord } from '../src/shared/execution.js';
import { codexEnvironment } from '../src/collector/app-server.js';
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
          return { account: { type, email: 'private', planType: 'pro' } };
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

test('Fast requires paired intent, a fresh supported turn field, a listed native tier and no paid fallback', async () => {
  const args = {
    target: 'x',
    prompt: 'check',
    key: 'one',
    serviceTier: 'fast',
    fastIntent: 'user-requested',
  };
  assert.ok(sessionArgs.start_session.safeParse(args).success);
  for (const change of [
    { serviceTier: 'default' },
    { serviceTier: undefined },
    { fastIntent: undefined },
    { fastIntent: true },
    { serviceTier: 'priority' },
    { allowCredits: true },
  ])
    assert.ok(!sessionArgs.start_session.safeParse({ ...args, ...change }).success);
  const capped = { ...bucket, planType: 'pro', individualLimit: { limit: '0', unit: 'credit' } };
  const verified = { ...allowance, rateLimits: capped, rateLimitsByLimitId: { codex: capped } };
  const catalog = await readSelection(fixture(verified), '.');
  const eligible = selectionPolicy(catalog, true);
  assert.equal(eligible.canSelectFast, true);
  assert.equal(turnSpeed(eligible, 'primary', 'fast'), 'priority');
  assert.deepEqual(selectSettings(eligible, { mode: 'resume', serviceTier: 'fast' }), {
    serviceTier: 'fast',
  });
  assert.equal(
    selectSettings(eligible, { mode: 'new', workload: 'routine' }).serviceTier,
    'default',
  );
  assert.throws(() => turnSpeed(eligible, 'missing', 'fast'));
  const unsupported = selectionPolicy(
    {
      ...catalog,
      models: catalog.models.map((m) => (m.model === 'small' ? { ...m, fastTier: null } : m)),
    },
    true,
  );
  assert.throws(() => turnSpeed(unsupported, 'small', 'fast'));
  assert.throws(() =>
    selectSettings(unsupported, { mode: 'new', model: 'small', serviceTier: 'fast' }),
  );
  assert.equal(turnSpeed(unsupported, 'small', 'default'), 'default');
  assert.throws(() => turnSpeed(selectionPolicy(catalog, false), 'primary', 'fast'));
  const misleading = fixture(verified);
  const provider = await readSelection(
    {
      async request(method, p) {
        const result = await misleading.request(method, p);
        if (method === 'model/list')
          return {
            data: [
              {
                ...model('primary', ['low']),
                serviceTiers: [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast' }],
                additionalSpeedTiers: ['priority'],
              },
            ],
          };
        return result;
      },
    },
    '.',
  );
  assert.equal(selectionPolicy(provider, true).fastReason, 'fast-not-advertised');
  for (const limits of [
    null,
    allowance,
    { ...verified, ordinaryUsageAllowed: null },
    { ...verified, rateLimitsByLimitId: null },
    { ...verified, rateLimitsByLimitId: { codex: capped, other: bucket } },
    ...[
      { planType: 'unknown' },
      { credits: { hasCredits: true, unlimited: false } },
      { spendControlReached: true },
      { individualLimit: { limit: '0' } },
      { individualLimit: { limit: 'unlimited', unit: 'credit' } },
      { individualLimit: null },
    ].map((override) => ({ ...verified, rateLimits: { ...capped, ...override } })),
  ]) {
    const denied = selectionPolicy(await readSelection(fixture(limits), '.'), true);
    assert.equal(denied.canSelectFast, false);
    assert.ok(denied.fastReason);
    assert.throws(() => selectSettings(denied, { mode: 'new', serviceTier: 'fast' }));
  }
});

const paid = {
  target: 'demo',
  key: 'urgent',
  prompt: 'check',
  serviceTier: 'fast',
  fastIntent: 'user-requested',
  paidFastConsent: {
    use: 'existing-credits-this-turn',
    key: 'urgent',
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  },
};
test('paid Fast intent is separate, scoped to the key and incompatible with sticky settings', () => {
  assert.equal(
    codexEnvironment({ CODEX_STATUS_PAID_FAST_UNTIL: 'private' }).CODEX_STATUS_PAID_FAST_UNTIL,
    undefined,
  );
  for (const schema of [sessionArgs.start_session, sessionArgs.resume_session]) {
    const launch =
      schema === sessionArgs.start_session ? paid : { ...paid, session: 'l-' + 'a'.repeat(32) };
    assert.ok(schema.safeParse(launch).success);
    for (const change of [
      { key: 'other' },
      { fastIntent: undefined },
      { serviceTier: undefined },
      { serviceTier: 'default' },
      { model: 'primary' },
      { reasoningEffort: 'low' },
      { settingsScope: 'thread' },
      { workload: 'routine' },
      { paidFastConsent: true },
      { paidFastConsent: { ...paid.paidFastConsent, use: 'always' } },
      { paidFastConsent: { ...paid.paidFastConsent, expiresAt: 'next week' } },
      { paidFastConsent: { ...paid.paidFastConsent, allowPurchase: true } },
    ])
      assert.ok(!schema.safeParse({ ...launch, ...change }).success);
  }
});

const creditBucket = {
  ...bucket,
  planType: 'pro',
  credits: { hasCredits: true, unlimited: false, balance: 'private-balance' },
};
const creditLimits = {
  accountId: 'private-account',
  ordinaryUsageAllowed: true,
  rateLimits: creditBucket,
  rateLimitsByLimitId: { codex: creditBucket },
  // Unrecognized wire extensions can never grant access.
  paidFastAllowed: true,
  canSelectPaidFast: true,
};
const proof = () => ({
  accountId: 'private-account',
  tier: 'priority' as const,
  billing: 'existing-credits-only' as const,
  validUntil: Date.now() + 15000,
  models: ['primary', 'not-listed'],
});
const paidLaunch = () => ({
  mode: 'resume',
  serviceTier: 'fast',
  paidFastUntil: Date.now() + 60000,
});

test('paid Fast needs independently verified existing-credit entitlement at dispatch, never a balance or advertised tier', async () => {
  const rpc = fixture(creditLimits);
  const actual = selectionPolicy(await readSelection(rpc, '.'), true);
  assert.equal(actual.more, false);
  assert.equal(actual.paidFastReason, 'paid-fast-unverified');
  assert.equal(actual.canSelectPaidFast, false);
  assert.throws(() => selectSettings(actual, paidLaunch()), /paid-fast-unverified/);
  assert.doesNotMatch(JSON.stringify(actual), /private|balance|accountId|hasCredits|not-listed/);
  const verified = await readSelection(rpc, '.', async (reader, cwd) => {
    assert.equal(reader, rpc);
    assert.equal(cwd, '.');
    return proof();
  });
  const c = selectionPolicy(verified, true);
  assert.equal(c.canSelectPaidFast, true);
  assert.equal(c.canSelectFast, false);
  assert.equal(c.canSelect, false);
  assert.deepEqual(c.paidFastModels, ['primary']);
  assert.doesNotMatch(JSON.stringify(c), /private|balance|accountId|hasCredits|not-listed/);
  for (const mode of ['new', 'resume']) {
    const input = { ...paidLaunch(), mode };
    assert.deepEqual(selectSettings(c, input), { serviceTier: 'fast' });
    assert.equal(turnSpeed(c, 'primary', 'fast', input.paidFastUntil), 'priority');
    assert.throws(() => turnSpeed(c, 'small', 'fast', input.paidFastUntil), /tier-unavailable/);
    assert.throws(() => turnSpeed(c, 'primary', 'default', input.paidFastUntil), /consent-invalid/);
    assert.throws(
      () => turnSpeed(selectionPolicy(verified, false), 'primary', 'fast', input.paidFastUntil),
      /tier-unavailable/,
    );
    assert.throws(() => turnSpeed(c, 'primary', 'fast'), /Included-only/);
    assert.throws(() => selectSettings(c, { ...input, paidFastUntil: undefined }), /included-only/);
    for (const paidFastUntil of [NaN, 0, Date.now() - 1, Date.now() + 900000])
      assert.throws(() => selectSettings(c, { ...input, paidFastUntil }), /consent-invalid/);
    assert.throws(
      () => turnSpeed({ ...c, paidFastValidUntil: 1 }, 'primary', 'fast', input.paidFastUntil),
      /stale/,
    );
    // Grant disappeared between catalog lookup and turn/start.
    assert.throws(() => turnSpeed(actual, 'primary', 'fast', input.paidFastUntil), /unverified/);
  }
});

test('paid Fast rejects provider denials, stale or mismatched grants and conflicting spend controls without fallback', async () => {
  const policy = async (limits: unknown, check: Parameters<typeof readSelection>[2]) =>
    selectionPolicy(await readSelection(fixture(limits), '.', check), true);
  const allow = async () => proof();
  const cases = [
    await policy(creditLimits, async () => 'denied'),
    await policy(creditLimits, async () => {
      throw Error('private-account');
    }),
    await policy(creditLimits, async () => ({ ...proof(), accountId: 'different' })),
    await policy(creditLimits, async () => ({ ...proof(), validUntil: Date.now() - 1 })),
    await policy(creditLimits, async () => ({ ...proof(), models: ['not-listed'] })),
    await policy(
      creditLimits,
      async () => ({ ...proof(), billing: 'other' }) as unknown as ReturnType<typeof proof>,
    ),
    await policy({ ...creditLimits, rateLimitsByLimitId: null }, allow),
    ...(await Promise.all(
      [
        { spendControlReached: true },
        { spendControlReached: null },
        { rateLimitReachedType: 'rate_limit_reached' },
        { individualLimit: { limit: '0.00', unit: 'credit' } },
        { individualLimit: { limit: '1', unit: 'usd' } },
      ].map((overrides) =>
        policy(
          {
            ...creditLimits,
            rateLimitsByLimitId: { codex: creditBucket, other: { ...creditBucket, ...overrides } },
          },
          allow,
        ),
      ),
    )),
    await policy({ ...creditLimits, rateLimits: { ...creditBucket, credits: null } }, allow),
  ];
  assert.equal(cases[0].paidFastReason, 'paid-fast-denied');
  assert.equal(cases[3].paidFastReason, 'paid-fast-stale');
  for (const denied of cases) {
    assert.equal(denied.canSelectPaidFast, false);
    assert.throws(() => selectSettings(denied, paidLaunch()), /paid-fast-/);
    assert.doesNotMatch(JSON.stringify(denied), /private-account|private-balance/);
  }
});

test('confirmed Fast submission and requested billing policy never imply observed spend', () => {
  const record = {
    standaloneDot: true,
    turnStarted: true,
    turnMetrics: {
      billingPolicy: 'existing-credits-only',
      requested: { serviceTier: 'fast' },
      submitted: { serviceTier: 'fast' },
      serviceTierForTurn: 'priority',
    },
  } as ExecutionRecord;
  const m = turnMetrics(record).settings!;
  assert.equal(m.billingPolicy, 'existing-credits-only');
  assert.equal(m.admittedSpeed, 'fast');
  assert.equal(m.observedSpeed, null);
  assert.equal(m.observedBilling, null);
  assert.equal(turnMetrics({ ...record, turnStarted: false }).settings?.admittedSpeed, null);
});
