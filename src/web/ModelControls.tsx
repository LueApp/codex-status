import { useEffect, useState } from 'react';
import { useApiClient } from './ApiContext.js';
import { fallbackEfforts, type ModelOptions, type RunSettings } from '../shared/models.js';

export function ModelControls({
  model,
  effort,
  serviceTier,
  onServiceTierChange,
  cwd,
  sessionId,
  disabled,
  onChange,
}: {
  model: string;
  effort: string;
  serviceTier: NonNullable<RunSettings['requestedServiceTier']> | '';
  onServiceTierChange: (value: NonNullable<RunSettings['requestedServiceTier']> | '') => void;
  cwd: string;
  sessionId?: string;
  disabled: boolean;
  onChange: (model: string, effort: string) => void;
}) {
  const { api } = useApiClient();
  const [options, setOptions] = useState<ModelOptions | null>(null),
    [error, setError] = useState('');
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    setOptions(null);
    setError('');
    const timer = setTimeout(() => {
      api<ModelOptions>('/api/execution-options', {
        method: 'POST',
        signal: abort.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: cwd || undefined, sessionId }),
      })
        .then((result) => {
          if (!abort.signal.aborted) setOptions(result);
        })
        .catch((cause) => {
          if (!abort.signal.aborted) setError((cause as Error).message);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [cwd, sessionId]);
  const known = options?.models.find((m) => m.model === model);
  const efforts = known?.supportedReasoningEfforts ?? fallbackEfforts;
  const extraModels = [
    ...new Set(
      [options?.configured.model, options?.saved?.model, model].filter(
        (v): v is string => !!v && !options?.models.some((m) => m.model === v),
      ),
    ),
  ];
  return (
    <fieldset className="model-controls" disabled={disabled}>
      <legend>Model, reasoning and speed</legend>
      <div className="model-inputs">
        <label>
          Model
          <select
            aria-label="Model"
            value={custom ? '__custom' : model}
            onChange={(e) => {
              if (e.target.value === '__custom') {
                setCustom(true);
                onChange('', '');
              } else {
                setCustom(false);
                const selected = options?.models.find((m) => m.model === e.target.value);
                onChange(e.target.value, selected?.defaultReasoningEffort ?? '');
              }
            }}
          >
            <option value="">Codex defaults</option>
            {extraModels.map((value) => (
              <option key={value} value={value}>
                {value} (
                {value === options?.configured.model
                  ? 'configured'
                  : value === options?.saved?.model
                    ? 'saved'
                    : 'selected'}
                )
              </option>
            ))}
            {options?.models.map((m) => (
              <option key={m.model} value={m.model}>
                {m.displayName}
              </option>
            ))}
            <option value="__custom">Custom model…</option>
          </select>
        </label>
        <label>
          Reasoning level
          <select
            aria-label="Reasoning level"
            value={effort}
            onChange={(e) => onChange(model, e.target.value)}
          >
            <option value="">Codex defaults</option>
            {effort && !efforts.includes(effort) && (
              <option value={effort}>{effort} (previous selection)</option>
            )}
            {efforts.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Fast mode
        <select
          aria-label="Fast mode"
          value={serviceTier}
          onChange={(e) => onServiceTierChange(e.target.value as typeof serviceTier)}
        >
          <option value="">Codex defaults</option>
          <option value="fast">On</option>
          <option value="default">Off</option>
        </select>
      </label>
      <small>
        Fast mode requests faster processing and may use more credits. Availability depends on your
        model and account.
      </small>
      {custom && (
        <label>
          Custom model ID
          <input
            aria-label="Custom model ID"
            required
            maxLength={200}
            value={model}
            onChange={(e) => onChange(e.target.value, effort)}
            placeholder="Model ID supported by your Codex provider"
          />
        </label>
      )}
      <p className="muted">
        {options
          ? `Configured here: ${options.configured.model ?? 'model unspecified'} · reasoning ${options.configured.reasoningEffort ?? 'unspecified'} · Fast mode ${options.configured.serviceTier === 'fast' || options.configured.serviceTier === 'priority' ? 'on' : options.configured.serviceTier ? options.configured.serviceTier : 'default'}.`
          : error
            ? 'Codex defaults remain available.'
            : 'Reading this machine’s Codex settings…'}
      </p>
      {options?.saved && (
        <p className="muted">
          Last recorded in this session: {options.saved.model ?? 'model unknown'} · reasoning{' '}
          {options.saved.reasoningEffort ?? 'unknown'}.
        </p>
      )}
      <small>Changes apply to this submitted run. Active runs keep their current settings.</small>
      <small>
        Catalog entries can still be restricted by your Codex account. Codex checks availability
        when the run starts.
      </small>
      {model && options && !known && (
        <small>
          This model is outside the catalog. Codex will validate its ID and reasoning level when the
          run starts.
        </small>
      )}
      {known && effort && !efforts.includes(effort) && (
        <p className="warning">Choose a supported reasoning level for this model.</p>
      )}
      {(error || options?.warning) && (
        <p className="muted">{error || options?.warning} You can still enter a custom model.</p>
      )}
    </fieldset>
  );
}
