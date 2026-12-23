import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CatalogRpc, codexEnvironment } from './app-server.js';
import { configuredRedactor } from './redact.js';
import { effortSchema } from '../shared/models.js';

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

export async function readSelection(rpc: Reader, cwd: string) {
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
    return { models, defaults, included, more, fastIncluded };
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
  return {
    ...catalog,
    serviceTierForTurn: standard,
    canSelect: !reason,
    reason,
    canSelectFast: !fastReason,
    fastReason,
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
export function capabilities(cwd: string, scope: string) {
  const key = JSON.stringify([cwd, scope, process.env.PATH, configuredRedactor().policyHash()]);
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.delete(key);
  const value = discover(cwd);
  cache.set(key, { until: Date.now() + 30000, value });
  return value;
}

export function selectSettings(
  catalog: Pick<
    Awaited<ReturnType<typeof discover>>,
    'models' | 'defaults' | 'canSelect' | 'reason'
  > & { canSelectFast?: boolean; fastReason?: string | null },
  input: {
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    workload?: Workload;
    mode: string;
  },
) {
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
) {
  if (!catalog.canSelect) throw new SelectionError('Included-only selection unavailable.');
  const entry = catalog.models.find((m) => m.model === model);
  if (!entry) throw new SelectionError('Current model unavailable.');
  if (tier === 'default') return 'default';
  if (tier === 'fast' && catalog.canSelectFast && entry.fastTier) return entry.fastTier;
  throw new SelectionError('Fast unavailable for this model. No fallback.');
}
