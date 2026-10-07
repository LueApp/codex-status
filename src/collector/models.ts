import { CatalogRpc } from './app-server.js';
import { SessionSettingsReader } from './session-settings.js';
import {
  modelIdSchema,
  effortSchema,
  type ModelOptions,
  type ModelOption,
} from '../shared/models.js';
import { configuredRedactor, sanitize } from './redact.js';

export async function modelOptions(input: {
  cwd?: string;
  sessionId?: string;
}): Promise<ModelOptions> {
  const rpc = new CatalogRpc(),
    reader = new SessionSettingsReader();
  const result: ModelOptions = {
    models: [],
    configured: { model: null, reasoningEffort: null },
    saved: null,
    warning: null,
  };
  try {
    await rpc.connect();
    let cwd = input.cwd;
    if (input.sessionId) {
      const response = await rpc.request('thread/read', {
        threadId: input.sessionId,
        includeTurns: false,
      });
      result.saved = reader.read(response?.thread);
      cwd ||= response?.thread?.cwd;
    }
    const config = await rpc.request('config/read', {
      includeLayers: false,
      ...(cwd ? { cwd } : {}),
    });
    result.configured.model = modelIdSchema.safeParse(config?.config?.model).success
      ? config.config.model
      : null;
    result.configured.reasoningEffort = effortSchema.safeParse(
      config?.config?.model_reasoning_effort,
    ).success
      ? config.config.model_reasoning_effort
      : null;
    result.configured.serviceTier =
      typeof config?.config?.service_tier === 'string'
        ? config.config.service_tier.slice(0, 32)
        : null;
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const response = await rpc.request('model/list', {
        limit: 100,
        includeHidden: false,
        cursor,
      });
      if (!Array.isArray(response?.data)) throw new Error('Model list unavailable');
      for (const raw of response.data) {
        if (!modelIdSchema.safeParse(raw?.model).success) continue;
        const option: ModelOption = {
          model: raw.model,
          displayName:
            typeof raw.displayName === 'string' ? raw.displayName.slice(0, 200) : raw.model,
          defaultReasoningEffort: effortSchema.safeParse(raw.defaultReasoningEffort).success
            ? raw.defaultReasoningEffort
            : null,
          supportedReasoningEfforts: Array.isArray(raw.supportedReasoningEfforts)
            ? raw.supportedReasoningEfforts
                .map((v: any) => v?.reasoningEffort)
                .filter((v: unknown) => effortSchema.safeParse(v).success)
                .slice(0, 20)
            : [],
        };
        if (!result.models.some((m) => m.model === option.model)) result.models.push(option);
      }
      cursor = typeof response.nextCursor === 'string' ? response.nextCursor : null;
      if (cursor && seen.has(cursor)) throw new Error('Repeated model cursor');
      if (cursor) seen.add(cursor);
      if (result.models.length >= 200) break;
    } while (cursor);
  } catch {
    result.warning =
      'Some Codex settings could not be read. You can use defaults or enter an explicit model and reasoning level.';
  } finally {
    rpc.close();
  }
  return sanitize(result, configuredRedactor());
}
