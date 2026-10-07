import {
  modelIdSchema,
  effortSchema,
  serviceTierSchema,
  type RunSettings,
} from '../shared/models.js';

export function takeModelFlag(flags: string[]) {
  let model: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '-m' || flag === '--model') model = modelIdSchema.parse(flags[++i]);
    else if (flag.startsWith('--model=')) model = modelIdSchema.parse(flag.slice(8));
    else if (flag.startsWith('-m') && flag.length > 2) model = modelIdSchema.parse(flag.slice(2));
    else rest.push(flag);
  }
  return { model, rest };
}
export function requestedModelSettings(flags: string[]): RunSettings {
  const { model } = takeModelFlag(flags);
  let configModel: string | null = null,
    reasoning: string | null = null;
  let serviceTier: RunSettings['requestedServiceTier'];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    const assignment =
      flag === '-c' || flag === '--config'
        ? flags[++i]
        : flag.startsWith('--config=')
          ? flag.slice(9)
          : flag.startsWith('-c') && flag.length > 2
            ? flag.slice(2)
            : '';
    if (!assignment) continue;
    const split = assignment.indexOf('=');
    const key = assignment.slice(0, split),
      raw = assignment.slice(split + 1).trim();
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      if (raw.startsWith("'") && raw.endsWith("'")) value = raw.slice(1, -1);
    }
    if (key === 'model')
      configModel = modelIdSchema.safeParse(value).success ? (value as string) : null;
    if (key === 'model_reasoning_effort')
      reasoning = effortSchema.safeParse(value).success ? (value as string) : null;
    if (key === 'service_tier') {
      // Codex's priority spelling is an alias for Fast mode.
      serviceTier = serviceTierSchema.parse(value === 'priority' ? 'fast' : value);
    }
  }
  return {
    requestedModel: model ?? configModel,
    requestedReasoningEffort: reasoning,
    ...(serviceTier ? { requestedServiceTier: serviceTier } : {}),
    observed: null,
  };
}
