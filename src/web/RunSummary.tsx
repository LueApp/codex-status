import { Fragment, useEffect, useState } from 'react';
import type { SummaryState } from '../shared/run-summary.js';
import { useApiClient } from './ApiContext.js';

export function RunSummary({ taskId, seq }: { taskId: string; seq: number }) {
  const { api, isAvailable } = useApiClient();
  const path = '/api/tasks/' + taskId + '/summary?seq=' + seq;
  const [state, setState] = useState<SummaryState | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const available = isAvailable();
  useEffect(() => {
    if (!available) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const value = await api<SummaryState>(path, { signal: abort.signal });
        if (abort.signal.aborted) return;
        setState(value);
        setError('');
        if (value.status === 'generating') timer = setTimeout(read, 1500);
      } catch (e) {
        if (!abort.signal.aborted) setError((e as Error).message);
      }
    }
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, available, path, refresh]);

  async function generate() {
    setError('');
    setState({ status: 'generating' });
    try {
      setState(
        await api<SummaryState>(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      );
      setRefresh((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function claim(item: { text: string; events: number[] }) {
    if (state?.status !== 'ready') return null;
    return (
      <div className="run-summary-claim">
        {item.text}
        {[...new Set(item.events)].map((seq) => {
          const event = state.evidence.find((e) => e.seq === seq)!;
          return (
            <details key={seq}>
              <summary>
                Event #{seq} · {event.kind}
              </summary>
              <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
              <pre>{event.excerpt}</pre>
            </details>
          );
        })}
      </div>
    );
  }

  return (
    <section className="detail-summary run-summary" aria-label="Run summary">
      <h3>Run summary</h3>
      {state?.status === 'ready' ? (
        <>
          {state.partial && <p className="muted">Based on partial or shortened event history.</p>}
          <dl>
            <dt>Suggested title</dt>
            <dd>{claim(state.handoff.title)}</dd>
            <dt>Outcome</dt>
            <dd>{claim(state.handoff.outcome)}</dd>
            {(
              [
                ['Changes', state.handoff.changes],
                ['Checks', state.handoff.checks],
                ['Next action', state.handoff.nextAction],
              ] as const
            ).map(([label, items]) => (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd>
                  {items.length
                    ? items.map((c, i) => <div key={i}>{claim(c)}</div>)
                    : 'None identified in the supplied events.'}
                </dd>
              </Fragment>
            ))}
          </dl>
        </>
      ) : (
        <>
          <p className="muted">
            Generate a handoff with OpenAI using redacted excerpts from this run’s recorded events.
          </p>
          {error ? (
            <button onClick={() => setRefresh((n) => n + 1)} disabled={!available}>
              Reload summary
            </button>
          ) : (
            <button
              className="review-button"
              disabled={!available || !state || state.status === 'generating'}
              onClick={() => void generate()}
            >
              {state?.status === 'generating' ? 'Summarizing…' : 'Summarize this run'}
            </button>
          )}
          {state?.status === 'failed' && (
            <p className="warning" role="alert">
              {state.message}{' '}
              <a
                href="https://codex-status.lue-app.com/guide.html#run-summaries"
                target="_blank"
                rel="noreferrer"
              >
                Setup guide
              </a>
            </p>
          )}
        </>
      )}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
