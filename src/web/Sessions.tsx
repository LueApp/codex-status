import { useEffect, useRef, useState } from 'react';
import { Markdown } from './Markdown.js';
import { FoldingControls, useExchangeFolding } from './ExchangeFolding.js';
import { RequestExchange } from './RequestExchange.js';
import { appendHistory, historyExchanges } from './exchanges.js';
import { useApiClient } from './ApiContext.js';
import type { Collector } from '../shared/events.js';
import type { SessionRow, HistoryCursor, HistoryPage } from '../shared/sessions.js';
import { settingsSummary } from './ModelSettings.js';
import { SessionInformation } from './SessionInformation.js';
import { LocationPicker } from './LocationPicker.js';
import {
  loadSessionCatalog,
  type CatalogPage,
  type CatalogCursor as Cursor,
} from './session-catalog.js';

function SessionHistory({
  session,
  onClose,
  onTask,
  onResume,
}: {
  session: SessionRow;
  onClose: () => void;
  onTask: (id: string) => void;
  onResume?: () => void;
}) {
  const { api } = useApiClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const [cursor, setCursor] = useState<HistoryCursor>({ turn: 0, item: 0 });
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const folding = useExchangeFolding();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (cursor.turn === 0 && cursor.item === 0) setPage(null);
    setError('');
    setPending(true);
    void (async () => {
      try {
        const job = await api<{ id: string }>('/api/sessions/history', {
          method: 'POST',
          signal: abort.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            collectorId: session.collectorId,
            sessionId: session.id,
            cursor,
            refresh: refresh > 0,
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
  }, [session.id, session.collectorId, cursor, refresh]);
  const exchanges = page ? historyExchanges(page) : [];
  const command = `npm run collector -- resume ${session.id} --prompt-file follow-up.txt`;
  return (
    <dialog
      ref={dialog}
      className="task-dialog"
      onCancel={onClose}
      aria-labelledby="session-title"
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
    >
      <div className="detail-shell">
        <header className="detail-header">
          <div className="detail-top">
            <span className="eyebrow">SAVED SESSION · {session.machine}</span>
            <button className="icon-button" onClick={onClose} aria-label="Close session">
              ✕
            </button>
          </div>
          <h2 id="session-title">{session.title}</h2>
          <span className="badge">
            {session.archived ? 'Archived' : 'Saved'} · {session.source}
          </span>
          <p>
            {session.project} · {session.id}
          </p>
        </header>
        <div className="detail-body">
          <section className="detail-summary">
            <SessionInformation
              session={session}
              metrics={page?.metrics === undefined ? session.metrics : page.metrics}
            />
            <p>
              Saved history is a snapshot. It does not establish whether another Codex terminal is
              active.
            </p>
            <div className="session-actions">
              {onResume && (
                <button
                  onClick={() => {
                    onClose();
                    onResume();
                  }}
                >
                  Resume from browser
                </button>
              )}
              {session.monitoredTaskId && (
                <button
                  onClick={() => {
                    onClose();
                    onTask(session.monitoredTaskId!);
                  }}
                >
                  Open monitored task
                </button>
              )}
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(command);
                    setCopied(true);
                  } catch {
                    setError('Clipboard unavailable. Copy the displayed command manually.');
                  }
                }}
              >
                {copied ? 'Copied' : 'Copy resume command'}
              </button>
            </div>
            <pre className="command">{command}</pre>
            <small>
              Run on {session.machine} with a follow-up prompt file. Add Codex flags after --,
              including --dangerously-bypass-approvals-and-sandbox when desired.
            </small>
          </section>
          <div className="history-toolbar">
            <span>Stored conversation · newest first</span>
            <button
              disabled={pending}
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
              <FoldingControls
                setAll={folding.setAll}
                disabled={pending || !page?.entries.length}
              />
            </div>
            {pending && (
              <p className="history-pending" role="status">
                Waiting for this machine’s collector to read the session…
              </p>
            )}
            {error && (
              <p className="warning" role="alert">
                {error}
              </p>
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
                    <p className="muted">
                      Earlier activity in this exchange has not been loaded yet.
                    </p>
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
                              ? { collectorId: session.collectorId, sessionId: session.id }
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
                      disabled={pending}
                      onClick={() => setCursor(page!.nextCursor!)}
                    >
                      Load earlier activity in this exchange
                    </button>
                  )}
                </RequestExchange>
              );
            })}
            {page?.entries.length === 0 && (
              <p className="empty-mini">
                No collected messages in this part of the stored session.
              </p>
            )}
            {page && (
              <>
                <div className="pagination">
                  <button
                    disabled={pending || !page.nextCursor}
                    onClick={() => setCursor(page.nextCursor!)}
                  >
                    Load older activity
                  </button>
                </div>
                <p className="muted">
                  Read {new Date(page.readAt).toLocaleString()}. Reasoning, tool arguments and raw
                  diffs are omitted.
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}
export function Sessions({
  collectors,
  onTask,
  onResume,
  executionCollectorId,
  activeTaskIds = [],
}: {
  collectors: Collector[];
  onTask: (id: string) => void;
  onResume?: (session: SessionRow) => void;
  executionCollectorId?: string;
  activeTaskIds?: string[];
}) {
  const { api } = useApiClient();
  const [page, setPage] = useState<CatalogPage | null>(null);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [search, setSearch] = useState('');
  const [machine, setMachine] = useState('');
  const [folder, setFolder] = useState('');
  const [archived, setArchived] = useState('all');
  const [selected, setSelected] = useState<SessionRow | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ search, collector: machine, archived, folder });
      if (cursor) params.set('cursor', JSON.stringify(cursor));
      loadSessionCatalog(params, (query) =>
        api<CatalogPage>(`/api/sessions?${query}`, { signal: abort.signal }),
      )
        .then((value) => {
          if (abort.signal.aborted) return;
          setPage(value);
          setError('');
        })
        .catch((cause) => {
          if (!abort.signal.aborted) setError(cause.message);
        })
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [search, machine, archived, folder, cursor, refresh]);
  const filtered = !!(search || folder || machine || archived !== 'all');
  const clearFilters = () => {
    setSearch('');
    setFolder('');
    setMachine('');
    setArchived('all');
    setCursor(null);
  };
  return (
    <section className="sessions-page">
      <div className="session-explanation">
        <strong>Every saved session, across your machines.</strong>
        <p>
          Includes sessions started directly in Codex, IDE sessions, exec runs, and archived
          sessions. Collectors refresh the catalog every minute. Ephemeral or deleted sessions have
          no saved history to list.
        </p>
      </div>
      <LocationPicker
        disabled={!page}
        locations={page?.folders ?? []}
        value={folder}
        onChange={(path) => {
          setFolder(path);
          setCursor(null);
        }}
      />
      <div className="tasks-toolbar">
        <div className="filters">
          <label className="search">
            <input
              aria-label="Search sessions"
              placeholder="Search titles, previews, folders, IDs…"
              aria-describedby="session-search-help"
              maxLength={200}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setCursor(null);
              }}
            />
          </label>
          <select
            aria-label="Session machine"
            value={machine}
            onChange={(e) => {
              setMachine(e.target.value);
              setFolder('');
              setCursor(null);
            }}
          >
            <option value="">All machines</option>
            {collectors
              .filter((c) => !c.id.startsWith('demo-'))
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.machine}
                </option>
              ))}
          </select>
          <select
            aria-label="Archived sessions"
            value={archived}
            onChange={(e) => {
              setArchived(e.target.value);
              setFolder('');
              setCursor(null);
            }}
          >
            <option value="all">Saved + archived</option>
            <option value="no">Saved</option>
            <option value="yes">Archived</option>
          </select>
          {filtered && <button onClick={clearFilters}>Clear filters</button>}
        </div>
        <button className="session-refresh" onClick={() => setRefresh((v) => v + 1)}>
          Refresh list
        </button>
      </div>
      <p className="muted" id="session-search-help">
        Search titles, previews, folder paths, and session IDs across all saved sessions.
      </p>
      <div className="list-caption">
        <span>{page ? `${page.total} sessions` : 'Loading sessions…'}</span>
        <span>
          {page?.syncs.length
            ? `${page.syncs.length} machine catalog(s) synced`
            : 'Waiting for the first collector sync'}
        </span>
      </div>
      {error && <p className="warning">{error}</p>}
      <div className="session-list" aria-busy={loading}>
        {page?.sessions.map((s) => (
          <article key={`${s.collectorId}:${s.id}`} className="session-row">
            <div className="session-row-top">
              <button className="session-name" onClick={() => setSelected(s)}>
                {s.title}
              </button>
              <span className="badge">
                {s.archived ? 'Archived' : s.monitoredTaskId ? 'Monitored' : 'Saved'}
              </span>
            </div>
            <p>{s.preview || 'No preview provided'}</p>
            <p className="session-folder-path" title={s.cwd || s.project}>
              {s.cwd || s.project}
            </p>
            <p className="model-summary">{settingsSummary(undefined, s.modelSettings)}</p>
            <div className="session-row-meta">
              <span>
                {s.machine} / {s.project}
              </span>
              <span>{s.source}</span>
              <time>Updated {new Date(s.updatedAt).toLocaleString()}</time>
              <button onClick={() => setSelected(s)}>View session →</button>
              {onResume && s.collectorId === executionCollectorId && (
                <button
                  className="session-reply"
                  disabled={!!s.monitoredTaskId && activeTaskIds.includes(s.monitoredTaskId)}
                  title={
                    s.monitoredTaskId && activeTaskIds.includes(s.monitoredTaskId)
                      ? 'Wait for the current run to finish'
                      : 'Send a reply in this session'
                  }
                  onClick={() => onResume(s)}
                >
                  Reply
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
      {!loading && page?.sessions.length === 0 && (
        <div className="empty-state">
          <h2>No saved sessions found</h2>
          {filtered ? (
            <p>Try another search or folder, or clear the filters to see all saved sessions.</p>
          ) : (
            <p>
              Keep the collector running with SYNC_SESSIONS=1, then refresh the list. A machine’s
              catalog becomes available after its first successful sync.
            </p>
          )}
        </div>
      )}
      <div className="pagination">
        <button disabled={!cursor || loading} onClick={() => setCursor(null)}>
          Newest sessions
        </button>
        <button disabled={!page?.nextCursor || loading} onClick={() => setCursor(page!.nextCursor)}>
          Older sessions
        </button>
      </div>
      <p className="overview-footnote">
        Codex runs on the connected machine. Saved history is separate from live task monitoring.
      </p>
      {selected && (
        <SessionHistory
          session={selected}
          onClose={() => setSelected(null)}
          onTask={onTask}
          onResume={
            onResume &&
            selected.collectorId === executionCollectorId &&
            !activeTaskIds.includes(selected.monitoredTaskId ?? '')
              ? () => onResume(selected)
              : undefined
          }
        />
      )}
    </section>
  );
}
