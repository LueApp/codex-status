import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CatalogRpc, codexEnvironment } from './app-server.js';
import { configuredRedactor } from './redact.js';
import { effortSchema } from '../shared/models.js';
import { paidFastBlockers, type PaidFastBlocker } from '../shared/execution.js';

export type Workload = 'routine' | 'balanced' | 'complex';
type Reader = Pick<CatalogRpc, 'request'>;
type Model = {
  model: string;
  efforts: string[];
  defaultEffort: string | null;
  isDefault: boolean;
  fastTier: 'priority' | null;
};
export class SelectionError extends Error {}
export class PaidFastError extends SelectionError {
  constructor(readonly code: PaidFastBlocker) {
    super(code + ': ' + paidFastBlockers[code] + ' No fallback.');
  }
}

// Internal provider boundary, never a Dot input, CLI setting or field guessed
// from an RPC response. CLI 0.177.4 has no such verifier. In particular,
// ordinaryUsageAllowed only describes included usage. A future adapter must
// verify both priority access and a route limited to existing credits on the
// same signed-in account. The mock in tests exercises that contract.
type VerifyPaidFast = (
  rpc: Reader,
  cwd: string,
) => Promise<
  | 'denied'
  | {
      accountId: string;
      tier: 'priority';
      billing: 'existing-credits-only';
      models: string[];
      validUntil: number;
    }
  | null
>;

export function validatePaidIntent(
  until: number,
  input: {
    serviceTier?: string;
    model?: string;
    reasoningEffort?: string;
    workload?: string;
  },
) {
  const now = Date.now();
  if (
    input.serviceTier !== 'fast' ||
    input.model ||
    input.reasoningEffort ||
    input.workload ||
    !Number.isSafeInteger(until) ||
    until <= now ||
    until > now + 600_000
  )
    throw new PaidFastError('paid-fast-consent-invalid');
}

export function publicSetting(
  value: unknown,
  redact: (v: string) => string = configuredRedactor(),
) {
  return typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value) &&
    !/^(?:sk-|gh[pousr]_|github_pat_|[A-Za-z0-9_-]{43}$|[a-f0-9-]{32,}$)/i.test(value) &&
    redact(value) === value
    ? value
    : null;
}

export function profileSettings(
  p: { model?: string; reasoningEffort?: string; serviceTier?: string },
  redact = configuredRedactor(),
) {
  return {
    model: publicSetting(p.model, redact),
    reasoningEffort: publicSetting(p.reasoningEffort, redact),
    serviceTier: publicSetting(p.serviceTier, redact),
  };
}

// Capability probe only. A persistent serviceTier is never a fallback for a
// missing one-turn field. Do not infer API support from CLI version numbers.
export async function turnTier() {
  const dir = await mkdtemp(join(tmpdir(), 'codex-status-schema-'));
  try {
    await promisify(execFile)('codex', ['app-server', 'generate-ts', '--out', dir], {
      env: codexEnvironment(),
      timeout: 6000,
      maxBuffer: 65536,
    });
    const schema = await readFile(join(dir, 'v2', 'TurnStartParams.ts'), 'utf8');
    return /\bserviceTierForTurn\?\s*:\s*string\b/.test(schema);
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function readSelection(rpc: Reader, cwd: string, verifyPaidFast?: VerifyPaidFast) {
  const redact = configuredRedactor();
  const { config } = await rpc.request('config/read', { includeLayers: false, cwd });
  if (
    !config ||
    (config.model_provider != null && config.model_provider !== 'openai') ||
    config.openai_base_url ||
    config.api_key ||
    (config.chatgpt_base_url &&
      !['https://chatgpt.com/backend-api/', 'https://chatgpt.com/backend-api'].includes(
        config.chatgpt_base_url,
      )) ||
    config.model_providers?.openai ||
    process.env.OPENAI_BASE_URL ||
    process.env.OPENAI_API_KEY ||
    process.env.CODEX_API_KEY
  )
    throw new SelectionError('Included provider unverified.');
  const { account } = await rpc.request('account/read', { refreshToken: false });
  if (account?.type !== 'chatgpt') throw new SelectionError('ChatGPT account required.');
  const models: Model[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await rpc.request('model/list', { limit: 100, includeHidden: false, cursor });
    if (!Array.isArray(page?.data)) throw new SelectionError();
    for (const [index, raw] of page.data.slice(0, 100).entries()) {
      const model = publicSetting(raw?.model, redact);
      if (!model || raw.hidden || models.some((m) => m.model === model)) continue;
      const efforts: string[] = [];
      for (const option of raw.supportedReasoningEfforts ?? []) {
        const effort = publicSetting(option?.reasoningEffort, redact);
        if (effort && effortSchema.safeParse(effort).success && !efforts.includes(effort))
          efforts.push(effort);
        if (efforts.length >= 16) break;
      }
      models.push({
        model,
        // The wire identifier comes from model/list. Neither display text
        // nor the deprecated additionalSpeedTiers establishes support.
        fastTier:
          Array.isArray(raw.serviceTiers) &&
          raw.serviceTiers.some(
            (t: unknown) => t && typeof t === 'object' && 'id' in t && t.id === 'priority',
          )
            ? 'priority'
            : null,
        efforts,
        defaultEffort: efforts.includes(raw.defaultReasoningEffort)
          ? raw.defaultReasoningEffort
          : null,
        isDefault: raw.isDefault === true,
      });
      if (models.length >= 32) return finish(index + 1 < page.data.length || !!page.nextCursor);
    }
    if (page.data.length > 100) return finish(true);
    cursor = page.nextCursor;
    if (cursor && (typeof cursor !== 'string' || seen.has(cursor))) throw new SelectionError();
    if (cursor) seen.add(cursor);
  } while (cursor && seen.size < 4 && models.length < 32);
  if (!models.length) throw new SelectionError();
  return finish(!!cursor);
  async function finish(more: boolean) {
    const configured = models.find((m) => m.model === config.model);
    const defaults = {
      model: configured?.model ?? null,
      reasoningEffort: configured?.efforts.includes(config.model_reasoning_effort)
        ? String(config.model_reasoning_effort)
        : null,
      serviceTier:
        config.service_tier == null
          ? null
          : config.service_tier === 'default'
            ? 'default'
            : 'nonstandard',
    };
    // Ordinary allowance alone cannot rule out automatic credit fallback.
    const limits = await rpc
      .request('account/rateLimits/read', { excludeResetCreditDetails: true })
      .catch(() => null);
    const bucket = limits?.rateLimits;
    const included =
      limits?.ordinaryUsageAllowed === true &&
      bucket?.spendControlReached === false &&
      bucket.rateLimitReachedType === null &&
      (bucket.individualLimit == null || bucket.individualLimit.limit === '0') &&
      bucket.credits?.hasCredits === false &&
      bucket.credits.unlimited === false;
    // Fast is a separate, more restrictive decision. A catalog entry, a
    // positive allowance or a balance alone is not a no-spend guarantee.
    // Require a provider-reported zero spend limit and no fallback in any
    // additional metered bucket. Never expose balances, account or limit IDs.
    const noFallback = (b: typeof bucket) =>
      b?.spendControlReached === false &&
      b.rateLimitReachedType === null &&
      b.credits?.hasCredits === false &&
      b.credits.unlimited === false &&
      b.individualLimit?.limit === '0' &&
      ['credit', 'usd'].includes(b.individualLimit.unit);
    const extra = limits?.rateLimitsByLimitId;
    const fastIncluded =
      included &&
      ['plus', 'pro', 'prolite', 'promax'].includes(account.planType) &&
      bucket.planType === account.planType &&
      noFallback(bucket) &&
      extra != null &&
      typeof extra === 'object' &&
      !Array.isArray(extra) &&
      Object.keys(extra).length > 0 &&
      Object.values(extra).every(noFallback);
    async function paidAccess(): Promise<{
      paidFastReason: PaidFastBlocker | null;
      paidFastModels: string[];
      paidFastValidUntil: number | null;
    }> {
      const deny = (paidFastReason: PaidFastBlocker) => ({
        paidFastReason,
        paidFastModels: [],
        paidFastValidUntil: null,
      });
      if (!models.some((m) => m.fastTier)) return deny('paid-fast-tier-unavailable');
      const other =
        extra && typeof extra === 'object' && !Array.isArray(extra) ? Object.values(extra) : [];
      const all = [bucket, ...other];
      if (
        all.some(
          (b) =>
            b?.spendControlReached === true ||
            b?.rateLimitReachedType != null ||
            /^0+(?:\.0+)?$/.test(b?.individualLimit?.limit),
        )
      )
        return deny('paid-fast-blocked');
      if (
        !other.length ||
        all.some(
          (b) =>
            b?.spendControlReached !== false ||
            b.rateLimitReachedType !== null ||
            (b.individualLimit != null &&
              (b.individualLimit.unit !== 'credit' ||
                typeof b.individualLimit.limit !== 'string' ||
                !/^(?:unlimited|[0-9]+(?:\.[0-9]+)?)$/.test(b.individualLimit.limit))),
        )
      )
        return deny('paid-fast-controls-unverified');
      const proof = await verifyPaidFast?.(rpc, cwd).catch(() => null);
      if (proof === 'denied') return deny('paid-fast-denied');
      if (
        !proof ||
        typeof limits.accountId !== 'string' ||
        !limits.accountId ||
        proof.accountId !== limits.accountId ||
        proof.tier !== 'priority' ||
        proof.billing !== 'existing-credits-only' ||
        bucket.credits?.hasCredits !== true ||
        bucket.credits.unlimited !== false ||
        !Array.isArray(proof.models)
      )
        return deny('paid-fast-unverified');
      if (!Number.isSafeInteger(proof.validUntil) || proof.validUntil <= Date.now())
        return deny('paid-fast-stale');
      const paidFastModels = models
        .filter((m) => m.fastTier && proof.models.includes(m.model))
        .map((m) => m.model);
      if (!paidFastModels.length) return deny('paid-fast-tier-unavailable');
      return { paidFastReason: null, paidFastModels, paidFastValidUntil: proof.validUntil };
    }
    return { models, defaults, included, more, fastIncluded, ...(await paidAccess()) };
  }
}

export function selectionPolicy(
  catalog: Awaited<ReturnType<typeof readSelection>>,
  standard: boolean,
) {
  const reason = !standard
    ? 'turn-tier-unavailable'
    : !catalog.included
      ? 'included-only-unverified'
      : null;
  const fastReason =
    reason ??
    (!catalog.models.some((m) => m.fastTier)
      ? 'fast-not-advertised'
      : !catalog.fastIncluded
        ? 'fast-included-only-unverified'
        : null);
  const paidFastReason = !standard
    ? 'paid-fast-tier-unavailable'
    : (catalog.paidFastReason ??
      (catalog.paidFastValidUntil && catalog.paidFastValidUntil > Date.now()
        ? null
        : 'paid-fast-stale'));
  return {
    ...catalog,
    serviceTierForTurn: standard,
    canSelect: !reason,
    reason,
    canSelectFast: !fastReason,
    fastReason,
    paidFastReason,
    paidFastModels: paidFastReason ? [] : catalog.paidFastModels,
    paidFastValidUntil: paidFastReason ? null : catalog.paidFastValidUntil,
    canSelectPaidFast: paidFastReason === null,
  };
}

async function discover(cwd: string) {
  const rpc = new CatalogRpc();
  // Account and allowance reads can each take several seconds. Keep the
  // catalog bound below the bridge deadline and never retry on a timeout.
  const timer = setTimeout(() => rpc.close(), 12000);
  try {
    await rpc.connect(cwd);
    const [catalog, standard] = await Promise.all([readSelection(rpc, cwd), turnTier()]);
    return { ...selectionPolicy(catalog, standard), status: 'available' };
  } catch {
    return {
      models: [] as Model[],
      defaults: null,
      status: 'unknown',
      canSelect: false,
      canSelectFast: false,
      canSelectPaidFast: false,
      paidFastModels: [] as string[],
      paidFastValidUntil: null,
      paidFastReason: 'paid-fast-unverified' as const,
      fastReason: 'catalog-unavailable',
      serviceTierForTurn: false,
      reason: 'catalog-unavailable',
    };
  } finally {
    clearTimeout(timer);
    rpc.close();
  }
}
const cache = new Map<string, { until: number; value: ReturnType<typeof discover> }>();
export function capabilities(cwd: string, scope: string, fresh = false) {
  if (fresh) return discover(cwd);
  const key = JSON.stringify([cwd, scope, process.env.PATH, configuredRedactor().policyHash()]);
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.delete(key);
  const value = discover(cwd);
  // Do not retain positive paid access across calls. A launch always
  // performs its own fresh discovery, including on the runner.
  void value.then((c) => {
    if (c.canSelectPaidFast && cache.get(key)?.value === value) cache.delete(key);
  });
  cache.set(key, { until: Date.now() + 30000, value });
  return value;
}

type Discovery = Awaited<ReturnType<typeof discover>>;
export function selectSettings(
  catalog: Pick<Discovery, 'models' | 'defaults' | 'canSelect' | 'reason'> & Partial<Discovery>,
  input: {
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    workload?: Workload;
    mode: string;
    paidFastUntil?: number;
  },
) {
  if (input.paidFastUntil !== undefined) {
    validatePaidIntent(input.paidFastUntil, input);
    if (
      catalog.paidFastReason !== null ||
      catalog.canSelectPaidFast !== true ||
      !catalog.paidFastModels?.length
    )
      throw new PaidFastError(catalog.paidFastReason ?? 'paid-fast-unverified');
    if (
      !catalog.paidFastValidUntil ||
      !Number.isSafeInteger(catalog.paidFastValidUntil) ||
      catalog.paidFastValidUntil <= Date.now()
    )
      throw new PaidFastError('paid-fast-stale');
    return { serviceTier: 'fast' as const };
  }
  if (!catalog.canSelect)
    throw new SelectionError(
      'Selection unavailable: ' + catalog.reason + '. Do not retry with a different tier.',
    );
  if (input.serviceTier && input.serviceTier !== 'default' && input.serviceTier !== 'fast')
    throw new SelectionError('Unsupported speed.');
  const serviceTier = input.serviceTier === 'fast' ? ('fast' as const) : ('default' as const);
  if (serviceTier === 'fast' && !catalog.canSelectFast)
    throw new SelectionError(
      'Fast unavailable: ' + (catalog.fastReason ?? 'unverified') + '. No fallback.',
    );
  if (!input.model && !input.reasoningEffort && !input.workload) return { serviceTier };
  if (input.workload && input.reasoningEffort)
    throw new SelectionError('Choose workload or reasoningEffort.');
  if (input.mode === 'resume' && !input.model)
    throw new SelectionError('Name the exact model to change thread settings on resume.');
  const preferred =
    input.workload === 'routine' ? 'low' : input.workload === 'complex' ? 'high' : null;
  const configured = catalog.models.find((m) => m.model === catalog.defaults?.model);
  const fallback = configured ?? catalog.models.find((m) => m.isDefault);
  // Do not guess price or quality from a model name. For routine work
  // favor a model that advertises low as its normal effort.
  const option = input.model
    ? catalog.models.find((m) => m.model === input.model)
    : ((preferred === 'low' ? catalog.models.find((m) => m.defaultEffort === 'low') : undefined) ??
      (preferred && !fallback?.efforts.includes(preferred)
        ? catalog.models.find((m) => m.efforts.includes(preferred))
        : undefined) ??
      fallback);
  if (!option) throw new SelectionError('Choose a listed model.');
  if (serviceTier === 'fast' && !option.fastTier)
    throw new SelectionError('Fast unavailable for the selected model.');
  const effort =
    input.reasoningEffort ??
    (preferred && option.efforts.includes(preferred) ? preferred : option.defaultEffort);
  if (!effort || !option.efforts.includes(effort))
    throw new SelectionError('Unsupported reasoning effort for this model.');
  return { model: option.model, reasoningEffort: effort, serviceTier };
}

// A speed-only request must not copy a default model or effort into a
// resumed thread. Check its actual model again after thread/resume.
export function turnSpeed(
  catalog: ReturnType<typeof selectionPolicy>,
  model: unknown,
  tier: unknown,
  paidFastUntil?: number,
) {
  if (paidFastUntil !== undefined) {
    if (tier !== 'fast') throw new PaidFastError('paid-fast-consent-invalid');
    selectSettings(catalog, { mode: 'resume', serviceTier: tier, paidFastUntil });
    const entry = catalog.models.find((m) => m.model === model);
    if (!entry?.fastTier || !catalog.paidFastModels.includes(entry.model))
      throw new PaidFastError('paid-fast-tier-unavailable');
    return entry.fastTier;
  }
  if (!catalog.canSelect) throw new SelectionError('Included-only selection unavailable.');
  const entry = catalog.models.find((m) => m.model === model);
  if (!entry) throw new SelectionError('Current model unavailable.');
  if (tier === 'default') return 'default';
  if (tier === 'fast' && catalog.canSelectFast && entry.fastTier) return entry.fastTier;
  throw new SelectionError('Fast unavailable for this model. No fallback.');
}
