import type { RunSettings, UsedSettings } from '../shared/models.js';

export function settingsSummary(settings?: RunSettings, saved?: UsedSettings | null) {
  const observed = saved ?? settings?.observed;
  if (observed)
    return `Recorded: ${observed.model ?? 'model unknown'} · Reasoning: ${observed.reasoningEffort ?? 'unknown'}`;
  if (settings)
    return `Requested: ${settings.requestedModel ?? 'Codex default'} · Reasoning: ${settings.requestedReasoningEffort ?? 'Codex default'}`;
  return 'Model: unknown · Reasoning: unknown';
}
export function ModelSettings({
  settings,
  saved,
}: {
  settings?: RunSettings;
  saved?: UsedSettings | null;
}) {
  const observed = saved ?? settings?.observed;
  return (
    <dl className="model-details">
      {settings && (
        <>
          <dt>Requested model</dt>
          <dd>{settings.requestedModel ?? 'Codex default (no override)'}</dd>
          <dt>Requested reasoning</dt>
          <dd>{settings.requestedReasoningEffort ?? 'Codex default (no override)'}</dd>
          <dt>Requested Fast mode</dt>
          <dd>
            {settings.requestedServiceTier === 'fast'
              ? 'On'
              : settings.requestedServiceTier === 'default'
                ? 'Off'
                : 'Codex default (no override)'}
          </dd>
        </>
      )}
      <dt>Last recorded model</dt>
      <dd>{observed?.model ?? 'Not available'}</dd>
      <dt>Last recorded reasoning</dt>
      <dd>{observed?.reasoningEffort ?? 'Not available'}</dd>
      <dt>Last recorded service tier</dt>
      <dd>
        {observed?.serviceTier === null ? 'Standard' : (observed?.serviceTier ?? 'Not available')}
      </dd>
      <dt>Settings source</dt>
      <dd>
        {observed
          ? `${observed.source === 'session-metadata' ? 'Saved turn metadata' : 'Codex API'}${observed.at ? ` · ${new Date(observed.at).toLocaleString()}` : ''}`
          : 'No recorded settings available; machine defaults are not evidence of what this run used.'}
      </dd>
    </dl>
  );
}
