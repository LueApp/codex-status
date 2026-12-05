import { useEffect, useId, useState } from 'react';
import type { SessionRow } from '../shared/sessions.js';
import { useApiClient } from './ApiContext.js';
import { displayWorkerActivity } from './worker-activity.js';
import { SessionHistory } from './SessionHistory.js';
import { loadNativeWorkers, type CatalogPage } from './session-catalog.js';

export function NativeWorkers({ collector, parent }: { collector: string; parent: string }) {
  const { connectionScope } = useApiClient();
  return (
    <WorkerList
      key={JSON.stringify([connectionScope(), collector, parent])}
      collector={collector}
      parent={parent}
    />
  );
}

function WorkerList({ collector, parent }: { collector: string; parent: string }) {
  const { api, isAvailable } = useApiClient();
  const available = isAvailable();
  const titleId = useId();
  const [workers, setWorkers] = useState<SessionRow[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!workers.length) return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [workers.length]);
  const [selected, setSelected] = useState<SessionRow | null>(null);
  useEffect(() => {
    if (!available) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const rows = await loadNativeWorkers(collector, parent, (query) =>
          api<CatalogPage>('/api/sessions?' + query, { signal: abort.signal }),
        );
        if (!abort.signal.aborted) {
          setNow(Date.now());
          setWorkers(rows);
          setError('');
        }
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(load, 60000);
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, available, collector, parent, retry]);
  if (!workers.length && !error) return null;
  return (
    <section className="native-workers" aria-labelledby={titleId}>
      <h4 id={titleId}>Native workers{workers.length > 0 && ` (${workers.length})`}</h4>
      {workers.length > 0 && (
        <p className="muted">
          Open a name for saved history. Send follow-ups through the coordinator.
        </p>
      )}
      {error && (
        <p role="alert">
          {error}{' '}
          <button disabled={!available} onClick={() => setRetry((n) => n + 1)}>
            Retry worker list
          </button>
        </p>
      )}
      <ul>
        {workers.map((worker) => {
          const activity = worker.subagent?.activity;
          const { status, remaining } = displayWorkerActivity(activity, now);
          const timestamp = activity?.endedAt ?? activity?.checkedAt ?? worker.updatedAt;
          const descriptionId = titleId + '-' + worker.id;
          return (
            <li key={worker.id}>
              <button
                type="button"
                disabled={!available}
                onClick={() => setSelected(worker)}
                aria-label={'Open saved history for ' + worker.title}
                aria-describedby={descriptionId + '-state ' + descriptionId + '-eta'}
              >
                <strong>{worker.title}</strong>
                {worker.subagent?.path && <code>{worker.subagent.path}</code>}
                <span
                  id={descriptionId + '-state'}
                  className="worker-status"
                  data-state={activity?.state}
                >
                  {status}
                </span>
                <span
                  id={descriptionId + '-eta'}
                  className="worker-estimate"
                  title={
                    activity?.estimate
                      ? [activity.estimate.text, activity.estimate.reportedAt]
                          .filter(Boolean)
                          .join(' · ')
                      : undefined
                  }
                >
                  Time remaining: {remaining}
                </span>
                <small>
                  {worker.archived ? 'Archived · ' : ''}
                  {activity?.endedAt ? 'Ended' : activity ? 'Checked' : 'Updated'}{' '}
                  <time dateTime={timestamp}>{new Date(timestamp).toLocaleString()}</time>
                </small>
              </button>
            </li>
          );
        })}
      </ul>
      {selected && <SessionHistory session={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}
