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
          return { userId: 'private-user', account: { type, email: 'private', planType: 'pro' } };
        case 'account/rateLimits/read':
          assert.equal(p.excludeResetCreditDetails, true);
          return limits;
        case 'configRequirements/read':
          return { requirements: null };
        case 'experimentalFeature/list':
          return { data: [{ name: 'fast_mode', enabled: true }] };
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
    'configRequirements/read',
  ]);
  assert.deepEqual(
    c.models.map((m) => m.model),
    ['primary', 'small'],
  );
  assert.ok(!JSON.stringify(c).includes('private'));
  const select = (overrides: Partial<Parameters<typeof selectSettings>[1]>) =>
    selectSettings(selectionPolicy(c, true), { mode: 'new', ...overrides });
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
  const verified = {
    accountId: 'private-account',
    ...allowance,
    rateLimits: capped,
    rateLimitsByLimitId: { codex: capped },
  };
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
  fastConsent: {
    usage: 'metered',
    key: 'urgent',
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  },
};
test('Fast usage consent is separate, scoped to the key and incompatible with sticky settings', () => {
  assert.equal(
    codexEnvironment({ CODEX_STATUS_METERED_UNTIL: 'private' }).CODEX_STATUS_METERED_UNTIL,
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
      { fastConsent: true },
      {
        paidFastConsent: {
          use: 'existing-credits-this-turn',
          key: 'urgent',
          expiresAt: paid.fastConsent.expiresAt,
        },
        fastConsent: undefined,
      },
      { fastConsent: { ...paid.fastConsent, use: 'always' } },
      { fastConsent: { ...paid.fastConsent, expiresAt: 'next week' } },
      { fastConsent: { ...paid.fastConsent, allowPurchase: true } },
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
};
const metered = () => ({ mode: 'resume', serviceTier: 'fast', meteredUntil: Date.now() + 60000 });
test('Standard alone uses ordinary permission even with credits and Fast disabled', async () => {
  const rpc = fixture(creditLimits, { features: { fast_mode: false } });
  const c = selectionPolicy(await readSelection(rpc, '.'), true);
  assert.equal(c.canRequestStandard, true);
  assert.equal(c.standardReason, null);
  assert.equal(c.canSelect, false);
  assert.equal(c.canRequestFast, false);
  const input = { mode: 'resume', serviceTier: 'default' };
  assert.deepEqual(selectSettings(c, input), { serviceTier: 'default' });
  assert.equal(turnSpeed(c, 'primary', 'default'), 'default');
  assert.throws(() => turnSpeed(c, 'missing', 'default'));
  for (const override of [
    { model: 'primary' },
    { reasoningEffort: 'high' },
    { workload: 'routine' as const },
    { serviceTier: 'fast' },
  ])
    assert.throws(() => selectSettings(c, { ...input, ...override }), /included-only-unverified/);
});

test('Standard respects provider limits, policy, missing evidence and absent one-turn support', async () => {
  const cases: [unknown, string, boolean?, object?][] = [
    [creditLimits, 'standard-tier-unavailable', false],
    [creditLimits, 'standard-disabled', true, { allowLocal: false }],
    [null, 'standard-usage-unverified'],
    [{ ...creditLimits, ordinaryUsageAllowed: null }, 'standard-usage-unverified'],
    [{ ...creditLimits, ordinaryUsageAllowed: false }, 'standard-usage-denied'],
    [
      { ...creditLimits, rateLimits: { ...bucket, spendControlReached: null } },
      'standard-usage-unverified',
    ],
    [
      { ...creditLimits, rateLimits: { ...bucket, spendControlReached: true } },
      'standard-spend-blocked',
    ],
    [
      {
        ...creditLimits,
        rateLimitsByLimitId: { other: { ...bucket, rateLimitReachedType: 'rate_limit_reached' } },
      },
      'standard-limit-reached',
    ],
  ];
  for (const [limits, reason, turnField = true, requirements = null] of cases) {
    const rpc = fixture(limits);
    const catalog = await readSelection(
      {
        request: async (method, p) =>
          method === 'configRequirements/read' ? { requirements } : rpc.request(method, p),
      },
      '.',
    );
    const c = selectionPolicy(catalog, turnField);
    assert.equal(c.canRequestStandard, false);
    assert.equal(c.standardReason, reason);
    assert.throws(
      () => selectSettings(c, { mode: 'new', serviceTier: 'default' }),
      new RegExp(reason),
    );
    assert.throws(() => turnSpeed(c, 'primary', 'default'), new RegExp(reason));
  }
});

test('Fast requests use official priority even with unknown cost, without weakening included-only selection', async () => {
  for (const limits of [
    creditLimits,
    {
      ...creditLimits,
      ordinaryUsageAllowed: false,
      rateLimits: { ...bucket, credits: null },
      rateLimitsByLimitId: null,
    },
    {
      ...creditLimits,
      ordinaryUsageAllowed: null,
      rateLimits: { ...bucket, credits: null, spendControlReached: null },
    },
    {
      ...creditLimits,
      rateLimits: { ...creditBucket, individualLimit: { limit: '20', unit: 'credit' } },
    },
  ]) {
    const rpc = fixture(limits);
    const c = selectionPolicy(await readSelection(rpc, '.'), true);
    assert.equal(c.canRequestFast, true);
    assert.equal(c.canSelectFast, false);
    assert.equal(c.canSelect, false);
    assert.equal(c.more, false);
    assert.equal(c.fastRequestReason, null);
    assert.doesNotMatch(JSON.stringify(c), /private|balance|accountId|hasCredits|userId/);
    assert.throws(
      () => selectSettings(c, { mode: 'resume', serviceTier: 'fast' }),
      /included-only/,
    );
    for (const mode of ['new', 'resume']) {
      const input = { ...metered(), mode };
      assert.deepEqual(selectSettings(c, input), { serviceTier: 'fast' });
      assert.equal(turnSpeed(c, 'primary', 'fast', input.meteredUntil), 'priority');
      assert.throws(() => turnSpeed(c, 'missing', 'fast', input.meteredUntil), /tier-unavailable/);
      assert.throws(
        () => turnSpeed(c, 'primary', 'default', input.meteredUntil),
        /consent-invalid/,
      );
      assert.throws(() => turnSpeed(c, 'primary', 'fast'), /Included-only/);
      for (const meteredUntil of [NaN, 0, Date.now() - 1, Date.now() + 900000])
        assert.throws(() => selectSettings(c, { ...input, meteredUntil }), /consent-invalid/);
    }
  }
});
test('Fast rejects identity gaps, policy prohibitions, unsupported priority and spend or usage limits', async () => {
  const check = async (overrides: Record<string, any>, reason: string, turnField = true) => {
    const rpc = fixture(creditLimits);
    const c = selectionPolicy(
      await readSelection(
        {
          async request(method, p) {
            return Object.hasOwn(overrides, method) ? overrides[method] : rpc.request(method, p);
          },
        },
        '.',
      ),
      turnField,
    );
    assert.equal(c.canRequestFast, false);
    assert.equal(c.fastRequestReason, reason);
    assert.throws(() => selectSettings(c, metered()), new RegExp(reason));
  };
  await check({}, 'fast-tier-unavailable', false);
  await check(
    {
      'model/list': {
        data: [
          {
            ...model('primary', ['low']),
            serviceTiers: [{ id: 'ultrafast' }],
            additionalSpeedTiers: ['priority'],
          },
        ],
      },
    },
    'fast-tier-unavailable',
  );
  await check({ 'account/read': { account: { type: 'chatgpt' } } }, 'fast-identity-unverified');
  await check(
    { 'account/rateLimits/read': { ...creditLimits, accountId: null } },
    'fast-identity-unverified',
  );
  for (const restrictions of [
    { allowLocal: false },
    { allowedModelProviders: [] },
    { allowedLoginMethods: [] },
    { featureRequirements: { fast_mode: false } },
  ]) {
    await check({ 'configRequirements/read': { requirements: restrictions } }, 'fast-disabled');
  }
  await check(
    { 'experimentalFeature/list': { data: [{ name: 'fast_mode', enabled: false }] } },
    'fast-disabled',
  );
  await check({ 'experimentalFeature/list': { data: [] } }, 'fast-policy-unavailable');
  await check({ 'config/read': { config: { features: { fast_mode: false } } } }, 'fast-disabled');
  for (const change of [
    { spendControlReached: true },
    { individualLimit: { limit: '0.00', unit: 'credit' } },
    { rateLimitReachedType: 'workspace_member_credits_depleted' },
  ]) {
    await check(
      {
        'account/rateLimits/read': {
          ...creditLimits,
          rateLimitsByLimitId: { codex: creditBucket, other: { ...creditBucket, ...change } },
        },
      },
      change.rateLimitReachedType ? 'fast-limit-reached' : 'fast-spend-blocked',
    );
  }
});
test('confirmed Fast submission and requested billing policy never imply observed spend', () => {
  const record = {
    standaloneDot: true,
    turnStarted: true,
    turnMetrics: {
      billingPolicy: 'metered-authorized',
      fastAccepted: true,
      requested: { serviceTier: 'fast' },
      submitted: { serviceTier: 'fast' },
      serviceTierForTurn: 'priority',
    },
  } as ExecutionRecord;
  const m = turnMetrics(record).settings!;
  assert.equal(m.billingPolicy, 'metered-authorized');
  assert.equal(m.admittedSpeed, 'fast');
  assert.equal(m.observedSpeed, null);
  assert.equal(m.observedBilling, null);
  assert.equal(turnMetrics({ ...record, turnStarted: false }).settings?.admittedSpeed, null);
});
