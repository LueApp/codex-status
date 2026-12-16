import type { OpenHistoryReply } from './ExchangeButton.js';
import { SessionHistory } from './SessionHistory.js';
import { EnrollmentButton } from './CoordinationPanel.js';
import { RenameSession } from './RenameSession.js';
import { useEffect, useState } from 'react';
import { useApiClient } from './ApiContext.js';
import type { Collector } from '../shared/events.js';
import type { SessionRow } from '../shared/sessions.js';
import { settingsSummary } from './ModelSettings.js';
import { LocationPicker } from './LocationPicker.js';
import {
  loadSessionCatalog,
  type CatalogPage,
  type CatalogCursor as Cursor,
} from './session-catalog.js';

function tokenUsage(total: number | null | undefined) {
  return total == null ? 'Unavailable' : total.toLocaleString();
}
export function Sessions({
  collectors,
  canCoordinate,
  onTask,
  onResume,
  onEdited,
  executionCollectorId,
  activeTaskIds = [],
}: {
  collectors: Collector[];
  canCoordinate?: boolean;
  onTask: (id: string) => void;
  onEdited?: OpenHistoryReply;
  onResume?: (session: SessionRow) => void;
  executionCollectorId?: string;
  activeTaskIds?: string[];
}) {
  const { api, machineName, connectionScope } = useApiClient();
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
  }, [api, search, machine, archived, folder, cursor, refresh]);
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
        Search titles, previews, folders or session IDs. Search “subagent” to find native workers,
        or use a worker’s nickname, agent path or parent thread ID.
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
              <div className="session-title-actions">
                <button className="session-name" onClick={() => setSelected(s)}>
                  {s.title}
                </button>
                {page.canRename && (
                  <RenameSession
                    disabled={loading}
                    session={s}
                    onSaved={() => setRefresh((v) => v + 1)}
                  />
                )}
              </div>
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
              <span title="Cumulative token usage reported by Codex">
                Tokens: {tokenUsage(s.metrics?.usage?.totalTokens)}
              </span>
              <span>
                {machineName ?? s.machine} / {s.project}
              </span>
              <span>
                {s.subagent
                  ? ['Native subagent', s.subagent.path].filter(Boolean).join(' · ')
                  : s.source}
              </span>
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
          onEdited={
            onEdited && selected.collectorId === executionCollectorId && !selected.subagent
              ? (target) => {
                  setSelected(null);
                  setRefresh((v) => v + 1);
                  onEdited(target);
                }
              : undefined
          }
          enrollment={
            canCoordinate &&
            selected.collectorId === executionCollectorId && (
              <EnrollmentButton
                key={connectionScope() + selected.id}
                session={{ thread: selected.id, title: selected.title }}
              />
            )
          }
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
