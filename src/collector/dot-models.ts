import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CatalogRpc, codexEnvironment } from './app-server.js';
import { configuredRedactor } from './redact.js';
import { effortSchema } from '../shared/models.js';
import { tierBlockers, type TierBlocker } from '../shared/execution.js';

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
export class TierRequestError extends SelectionError {
  constructor(readonly code: TierBlocker) {
    super(code + ': ' + tierBlockers[code] + ' No fallback.');
  }
}

// An ephemeral comparison only. Symbols are omitted from JSON, including
// the MCP capability response. Never store account identifiers in a receipt.
export const fastIdentity = Symbol('fast identity');

async function providerPolicy(rpc: Reader) {
  try {
    const { requirements: r } = await rpc.request('configRequirements/read', {});
    if (r === undefined) return 'unavailable';
    if (
      r?.allowLocal === false ||
      (r?.allowedModelProviders != null && !r.allowedModelProviders.includes('openai')) ||
      (r?.modelProvider != null && r.modelProvider !== 'openai') ||
      (r?.allowedLoginMethods != null && !r.allowedLoginMethods.includes('chatgpt'))
    )
      return 'disabled';
    if (
      r?.modelProviders?.openai ||
      r?.modelCatalogJson ||
      (r?.chatgptBaseUrl && !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(r.chatgptBaseUrl))
    )
      return 'unavailable';
    return r?.featureRequirements?.fast_mode === false ? 'fast-disabled' : null;
  } catch {
    return 'unavailable';
  }
}

async function fastPolicy(rpc: Reader, threadId?: string): Promise<TierBlocker | null> {
  try {
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const page = await rpc.request('experimentalFeature/list', { limit: 500, cursor, threadId });
      const fast = page.data.find((f: { name: string }) => f.name === 'fast_mode');
      if (fast?.enabled === false) return 'fast-disabled';
      if (fast?.enabled === true) return null;
      if (!page.nextCursor || typeof page.nextCursor !== 'string') break;
      cursor = page.nextCursor;
    }
  } catch {
    /* An unavailable effective config cannot authorize Fast. */
  }
  return 'fast-policy-unavailable';
}

export function validateFastConsent(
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
    throw new TierRequestError('fast-consent-invalid');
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

export async function readSelection(rpc: Reader, cwd: string, threadId?: string) {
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
  const { account, userId } = await rpc.request('account/read', { refreshToken: false });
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
      .request('account/rateLimits/read', {
        excludeResetCreditDetails: true,
        ...(threadId ? { threadId } : {}),
      })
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
    // The official priority request is the admission point. Quota snapshots
    // can veto a request but neither balances nor ordinaryUsageAllowed prove
    // entitlement, cost or execution at a particular speed.
    const identity =
      typeof userId === 'string' &&
      userId.trim() &&
      typeof limits?.accountId === 'string' &&
      limits.accountId.trim()
        ? createHash('sha256')
            .update(JSON.stringify([userId, limits.accountId]))
            .digest('hex')
        : null;
    const all = [bucket, ...Object.values(extra ?? {})];
    const provider = await providerPolicy(rpc);
    // Ordinary usage is provider-authorized independently of whether an
    // account has credits. Do not infer it from a balance, reset or percentage.
    const standardReason = (): TierBlocker | null => {
      if (provider === 'disabled' || config.forced_login_method === 'api')
        return 'standard-disabled';
      if (provider === 'unavailable' || config.model_catalog_json)
        return 'standard-policy-unavailable';
      if (all.some((b) => b?.spendControlReached === true)) return 'standard-spend-blocked';
      if (all.some((b) => b?.rateLimitReachedType != null)) return 'standard-limit-reached';
      if (limits?.ordinaryUsageAllowed === false) return 'standard-usage-denied';
      if (
        limits?.ordinaryUsageAllowed !== true ||
        bucket?.spendControlReached !== false ||
        bucket.rateLimitReachedType !== null
      )
        return 'standard-usage-unverified';
      return null;
    };
    const requestReason = async (): Promise<TierBlocker | null> => {
      if (!models.some((m) => m.fastTier)) return 'fast-tier-unavailable';
      if (!identity) return 'fast-identity-unverified';
      if (
        provider === 'disabled' ||
        provider === 'fast-disabled' ||
        config.features?.fast_mode === false ||
        config.forced_login_method === 'api'
      )
        return 'fast-disabled';
      if (
        provider === 'unavailable' ||
        config.model_catalog_json ||
        !bucket ||
        typeof bucket !== 'object' ||
        Array.isArray(bucket)
      )
        return 'fast-policy-unavailable';
      const policy = await fastPolicy(rpc, threadId);
      if (policy) return policy;
      if (
        all.some(
          (b) => b?.spendControlReached === true || /^0+(?:\.0+)?$/.test(b?.individualLimit?.limit),
        )
      )
        return 'fast-spend-blocked';
      if (all.some((b) => b?.rateLimitReachedType != null)) return 'fast-limit-reached';
      return null;
    };
    const fastRequestReason = await requestReason();
    return {
      models,
      defaults,
      included,
      more,
      fastIncluded,
      standardReason: standardReason(),
      fastRequestReason,
      [fastIdentity]: identity,
    };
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
      : catalog.fastRequestReason && catalog.fastRequestReason !== 'fast-spend-blocked'
        ? catalog.fastRequestReason
        : !catalog.fastIncluded
          ? 'fast-included-only-unverified'
          : null);
  const fastRequestReason = standard ? catalog.fastRequestReason : 'fast-tier-unavailable';
  const standardReason = standard ? catalog.standardReason : 'standard-tier-unavailable';
  return {
    ...catalog,
    serviceTierForTurn: standard,
    standardReason,
    canRequestStandard: standardReason === null,
    canSelect: !reason,
    reason,
    canSelectFast: !fastReason,
    fastReason,
    fastRequestReason,
    canRequestFast: fastRequestReason === null,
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
      standardReason: 'standard-policy-unavailable' as const,
      canRequestStandard: false,
      canSelect: false,
      canSelectFast: false,
      canRequestFast: false,
      [fastIdentity]: null,
      fastRequestReason: 'fast-policy-unavailable' as const,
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
  // Display only. Metered launches bypass this cache and recheck immediately before dispatch.
  cache.set(key, { until: Date.now() + 30000, value });
  return value;
}

type Discovery = Awaited<ReturnType<typeof discover>>;
export function standardOnly(input: {
  serviceTier?: string;
  model?: string;
  reasoningEffort?: string;
  workload?: string;
}) {
  return (
    input.serviceTier === 'default' && !input.model && !input.reasoningEffort && !input.workload
  );
}

function requireStandard(catalog: Partial<Discovery>) {
  if (catalog.canRequestStandard !== true || catalog.standardReason !== null)
    throw new TierRequestError(catalog.standardReason ?? 'standard-policy-unavailable');
}

export function selectSettings(
  catalog: Pick<Discovery, 'models' | 'defaults' | 'canSelect' | 'reason'> & Partial<Discovery>,
  input: {
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    workload?: Workload;
    mode: string;
    meteredUntil?: number;
  },
) {
  if (input.meteredUntil !== undefined) {
    validateFastConsent(input.meteredUntil, input);
    if (
      catalog.fastRequestReason !== null ||
      catalog.canRequestFast !== true ||
      !catalog[fastIdentity]
    )
      throw new TierRequestError(catalog.fastRequestReason ?? 'fast-policy-unavailable');
    return { serviceTier: 'fast' as const };
  }
  if (standardOnly(input)) {
    requireStandard(catalog);
    return { serviceTier: 'default' as const };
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
  meteredUntil?: number,
) {
  if (meteredUntil !== undefined) {
    if (tier !== 'fast') throw new TierRequestError('fast-consent-invalid');
    selectSettings(catalog, { mode: 'resume', serviceTier: tier, meteredUntil });
    const entry = catalog.models.find((m) => m.model === model);
    if (entry?.fastTier !== 'priority') throw new TierRequestError('fast-tier-unavailable');
    return entry.fastTier;
  }
  if (tier === 'default') requireStandard(catalog);
  else if (!catalog.canSelect) throw new SelectionError('Included-only selection unavailable.');
  const entry = catalog.models.find((m) => m.model === model);
  if (!entry) throw new SelectionError('Current model unavailable.');
  if (tier === 'default') return 'default';
  if (tier === 'fast' && catalog.canSelectFast && entry.fastTier) return entry.fastTier;
  throw new SelectionError('Fast unavailable for this model. No fallback.');
}
