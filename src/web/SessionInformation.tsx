import type { SessionMetrics, SessionRow } from '../shared/sessions.js';
import { ModelSettings } from './ModelSettings.js';

const number = (value: number | null | undefined) => value?.toLocaleString() ?? 'Unavailable';
function fileSize(bytes: number | null | undefined) {
  if (bytes == null) return 'Unavailable';
  if (bytes < 1024) return `${number(bytes)} B`;
  const unit = bytes < 1024 * 1024 ? 'KiB' : bytes < 1024 ** 3 ? 'MiB' : 'GiB';
  const divisor = unit === 'KiB' ? 1024 : unit === 'MiB' ? 1024 ** 2 : 1024 ** 3;
  return `${(bytes / divisor).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

export function SessionInformation({
  session,
  metrics,
}: {
  session: SessionRow;
  metrics: SessionMetrics | null | undefined;
}) {
  const usage = metrics?.usage;
  const cacheReuse =
    usage?.inputTokens != null && usage.inputTokens > 0 && usage.cachedInputTokens != null
      ? `${((usage.cachedInputTokens / usage.inputTokens) * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })}% of input`
      : 'Unavailable';
  return (
    <section className="session-information" aria-labelledby="session-information-title">
      <h3 id="session-information-title">Session information</h3>
      <dl className="session-metric-cards">
        <div>
          <dt>Total tokens</dt>
          <dd>{number(usage?.totalTokens)}</dd>
        </div>
        <div>
          <dt>Cached input tokens</dt>
          <dd>{number(usage?.cachedInputTokens)}</dd>
        </div>
        <div>
          <dt>Session file size</dt>
          <dd
            title={
              metrics?.fileSizeBytes == null ? undefined : `${number(metrics.fileSizeBytes)} bytes`
            }
          >
            {fileSize(metrics?.fileSizeBytes)}
          </dd>
        </div>
      </dl>
      <dl>
        <dt>Input tokens</dt>
        <dd>{number(usage?.inputTokens)}</dd>
        <dt>Output tokens</dt>
        <dd>{number(usage?.outputTokens)}</dd>
        <dt>Reasoning tokens</dt>
        <dd>{number(usage?.reasoningOutputTokens)}</dd>
        <dt>Cache reuse</dt>
        <dd>{cacheReuse}</dd>
        <dt>Context-window limit</dt>
        <dd>
          {metrics?.contextWindowTokens == null
            ? 'Unavailable'
            : `${number(metrics.contextWindowTokens)} tokens`}
        </dd>
      </dl>
      <p>
        Cumulative usage reported by Codex. Cached tokens are included in input; reasoning tokens
        are included in output. The context limit is per model request.
        {metrics?.recordedAt && (
          <>
            {' '}
            Usage recorded{' '}
            <time dateTime={metrics.recordedAt}>
              {new Date(metrics.recordedAt).toLocaleString()}
            </time>
            .
          </>
        )}
      </p>
      <ModelSettings saved={session.modelSettings} />
      <dl>
        <dt>Working directory</dt>
        <dd>
          <code>{session.cwd ?? 'Not provided'}</code>
        </dd>
        <dt>Created</dt>
        <dd>
          <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time>
        </dd>
        <dt>Last updated</dt>
        <dd>
          <time dateTime={session.updatedAt}>{new Date(session.updatedAt).toLocaleString()}</time>
        </dd>
      </dl>
    </section>
  );
}
