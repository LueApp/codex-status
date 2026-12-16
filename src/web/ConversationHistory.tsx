import { useEffect, useState } from 'react';
import { useApiClient } from './ApiContext.js';
import { Markdown } from './Markdown.js';
import { FoldingControls, useExchangeFolding } from './ExchangeFolding.js';
import { RequestExchange } from './RequestExchange.js';
import { appendHistory, historyExchanges } from './exchanges.js';
import type { HistoryCursor, HistoryPage } from '../shared/sessions.js';

export function ConversationHistory({
  collectorId,
  sessionId,
  onPage,
  exchangeButton,
}: {
  collectorId: string;
  sessionId: string;
  exchangeButton?: (turnId: string) => React.ReactNode;
  onPage?: (page: HistoryPage | null) => void;
}) {
  const { api, isAvailable } = useApiClient();
  const available = isAvailable();
  const [cursor, setCursor] = useState<HistoryCursor>({ turn: 0, item: 0 });
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [retry, setRetry] = useState(0);
  const folding = useExchangeFolding();
  useEffect(() => {
    onPage?.(page);
  }, [page, onPage]);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!available) {
      setPending(false);
      setError('This PC is unavailable. Reconnect to load its saved conversation.');
      return;
    }
    setError('');
    setPending(true);
    void (async () => {
      try {
        const job = await api<{ id: string }>('/api/sessions/history', {
          method: 'POST',
          signal: abort.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            collectorId: collectorId,
            sessionId: sessionId,
            cursor,
            refresh: refresh > 0 || retry > 0,
          }),
        });
        const poll = async () => {
          if (abort.signal.aborted) return;
          try {
            const result = await api<{
              status: string;
              page: HistoryPage | null;
              error: string | null;
            }>(`/api/sessions/history/${job.id}`, { signal: abort.signal });
            if (result.status === 'ready') {
              setPage((current) =>
                result.page
                  ? cursor.turn === 0 && cursor.item === 0
                    ? result.page
                    : appendHistory(current, result.page)
                  : current,
              );
              setPending(false);
            } else if (result.status === 'pending')
              timer = setTimeout(() => {
                void poll();
              }, 1500);
            else {
              setError(
                result.error ?? 'Collector did not respond. Check its connection and try again.',
              );
              setPending(false);
            }
          } catch (cause) {
            if (!abort.signal.aborted) {
              setError((cause as Error).message);
              setPending(false);
            }
          }
        };
        await poll();
      } catch (cause) {
        if (!abort.signal.aborted) {
          setError((cause as Error).message);
          setPending(false);
        }
      }
    })();
    return () => {
      abort.abort();
      if (timer) clearTimeout(timer);
    };
  }, [api, available, sessionId, collectorId, cursor, refresh, retry]);
  const exchanges = page ? historyExchanges(page) : [];
  return (
    <section className="conversation-history" aria-label="Conversation history">
      <div className="history-toolbar">
        <span>Stored conversation · newest first</span>
        <button
          disabled={pending || !available}
          onClick={() => {
            setCursor({ turn: 0, item: 0 });
            setRefresh((v) => v + 1);
          }}
        >
          Refresh history
        </button>
      </div>
      <div className="timeline" aria-busy={pending}>
        <div className="timeline-toolbar">
          <FoldingControls setAll={folding.setAll} disabled={pending || !page?.entries.length} />
        </div>
        {pending && (
          <p className="history-pending" role="status">
            Waiting for this machine’s collector to read the session…
          </p>
        )}
        {error && (
          <div className="warning" role="alert">
            <p>{error}</p>
            <button disabled={pending || !available} onClick={() => setRetry((value) => value + 1)}>
              Retry history
            </button>
          </div>
        )}
        {exchanges.map((exchange) => {
          const replies = exchange.entries.filter((entry) => entry.kind === 'assistant');
          const lastActivity = exchange.entries.findLast((entry) => entry.kind !== 'user');
          const partial = page?.nextCursor?.turnId === exchange.id;
          const counts = `${replies.length} replies · ${exchange.entries.filter((entry) => entry.kind === 'command').length} commands · ${exchange.entries.filter((entry) => entry.kind === 'files').length} file updates${partial ? ' · more activity available' : ''}`;
          const requestTruncated = page?.requests?.find(
            (request) => request.turnId === exchange.id,
          )?.truncated;
          return (
            <RequestExchange
              key={exchange.id}
              actions={exchange.entries[0]?.turnId && exchangeButton?.(exchange.id)}
              request={exchange.request}
              at={exchange.at}
              summary={replies.at(-1)?.text}
              hasActivity={!!lastActivity}
              counts={counts}
              folded={folding.isFolded(exchange.id)}
              onToggle={() => folding.toggle(exchange.id)}
            >
              {exchange.request &&
                !exchange.entries.some(
                  (entry) => entry.kind === 'user' && entry.text === exchange.request,
                ) && (
                  <article className="timeline-event user">
                    <div className="event-meta">
                      <span>You · request</span>
                    </div>
                    <Markdown>{exchange.request}</Markdown>
                    {requestTruncated && <small>Request truncated by collection limits.</small>}
                  </article>
                )}
              {partial && (
                <p className="muted">Earlier activity in this exchange has not been loaded yet.</p>
              )}
              {exchange.entries.map((entry) => (
                <article
                  className={`timeline-event ${entry.kind}`}
                  key={entry.id}
                  data-last-activity={entry === lastActivity || undefined}
                  tabIndex={entry === lastActivity ? -1 : undefined}
                >
                  <div className="event-meta">
                    <span>
                      {entry.kind === 'user'
                        ? 'You'
                        : entry.kind === 'assistant'
                          ? 'Codex'
                          : entry.kind}
                      {entry.status ? ` · ${entry.status}` : ''}
                    </span>
                  </div>
                  {entry.kind === 'command' ? (
                    <pre className="command">{entry.text}</pre>
                  ) : ['user', 'assistant', 'plan'].includes(entry.kind) ? (
                    <Markdown
                      response={entry.kind === 'assistant'}
                      imageScope={
                        entry.kind === 'assistant'
                          ? { collectorId: collectorId, sessionId: sessionId }
                          : undefined
                      }
                    >
                      {entry.text}
                    </Markdown>
                  ) : (
                    <p className="preserve-text">{entry.text}</p>
                  )}
                  {entry.output && <pre className="output">{entry.output}</pre>}
                  {entry.truncated && (
                    <small>Content omitted or truncated by collection limits.</small>
                  )}
                </article>
              ))}
              {partial && (
                <button
                  className="exchange-load"
                  disabled={pending || !available}
                  onClick={() => setCursor(page!.nextCursor!)}
                >
                  Load earlier activity in this exchange
                </button>
              )}
            </RequestExchange>
          );
        })}
        {page?.entries.length === 0 && (
          <p className="empty-mini">No collected messages in this part of the stored session.</p>
        )}
        {page && (
          <>
            <div className="pagination">
              <button
                disabled={pending || !available || !page.nextCursor}
                onClick={() => setCursor(page.nextCursor!)}
              >
                Load older activity
              </button>
            </div>
            <p className="muted">
              Read {new Date(page.readAt).toLocaleString()}. Reasoning, tool arguments and raw diffs
              are omitted.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
