import { useEffect, useRef, useState, type ReactNode } from 'react';
import { attention, type Collector, type Task } from '../shared/events.js';
import { isOpenTask } from './task-actions.js';
import {
  AccountError,
  accountApi,
  loadAccountOverview,
  type AccountOverview,
  type MachineOverview,
} from './remote-account.js';
import { selectRemoteMachine, type AuthState } from './transport.js';

export interface OverviewCard {
  task: Task;
  collector?: Collector;
  now: number;
  timeout: number;
  onOpen: () => void;
  disabled: boolean;
}

export function RemoteOverview({
  onConnected,
  onManage,
  renderTask,
}: {
  onConnected: (auth: AuthState, taskId?: string) => void;
  onManage: () => void;
  renderTask: (card: OverviewCard) => ReactNode;
}) {
  const [overview, setOverview] = useState<AccountOverview>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [feed, setFeed] = useState('Loading PCs…');
  const [machineFilter, setMachineFilter] = useState('all');
  const [view, setView] = useState('active');
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const current = useRef<AccountOverview>(undefined);
  const openingRequest = useRef<AbortController | null>(null);
  useEffect(() => () => openingRequest.current?.abort(), []);
  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: AbortController | undefined;
    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      active = new AbortController();
      let delay = 10000;
      try {
        const next = await loadAccountOverview(current.current, active.signal);
        if (stopped || active.signal.aborted) return;
        current.current = next;
        setOverview(next);
        setError('');
        if (next.machines.some((machine) => machine.limited)) delay = 60000;
        setFeed(
          delay === 60000
            ? 'Update limit reached · retrying in 1 minute'
            : 'Updates every 10 seconds',
        );
      } catch (cause) {
        if (stopped || active.signal.aborted) return;
        if (cause instanceof AccountError && [401, 403].includes(cause.status)) {
          current.current = undefined;
          setOverview(undefined);
          setFeed('Sign-in required');
        } else {
          if (cause instanceof AccountError && cause.status === 429) delay = 60000;
          setFeed(delay === 60000 ? 'Update limit reached · retrying in 1 minute' : 'Reconnecting');
        }
        setError((cause as Error).message);
      } finally {
        inFlight = false;
        if (!stopped && !document.hidden) timer = setTimeout(poll, delay);
      }
    };
    const wake = () => {
      clearTimeout(timer);
      if (document.hidden) {
        active?.abort();
        setFeed('Updates paused while hidden');
      } else void poll();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      active?.abort();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [refresh]);

  const open = async (machine: MachineOverview, taskId?: string) => {
    if (opening || error || machine.error || !machine.online) return;
    setOpening(true);
    setActionError('');
    const abort = new AbortController();
    openingRequest.current = abort;
    try {
      const auth = await accountApi<AuthState>(
        `/remote/machines/${machine.id}/api/auth`,
        undefined,
        abort.signal,
      );
      if (abort.signal.aborted) return;
      if (!auth.authenticated || !auth.remote)
        throw new Error('The machine connection could not be verified.');
      selectRemoteMachine(machine.id);
      onConnected(auth, taskId);
    } catch (cause) {
      if (!abort.signal.aborted) setActionError((cause as Error).message);
    } finally {
      if (!abort.signal.aborted) setOpening(false);
    }
  };
  const machines = overview?.machines ?? [];
  const entries = machines.flatMap((machine) =>
    (machine.snapshot?.tasks ?? []).map((task) => {
      const snapshot = machine.snapshot!;
      const now = Date.parse(snapshot.now) + Date.now() - (machine.receivedAt ?? Date.now());
      const collector = snapshot.collectors.find((item) => item.id === task.collectorId);
      return { machine, task, collector, now, timeout: snapshot.heartbeatTimeoutMs };
    }),
  );
  const active = entries.filter(({ task }) => isOpenTask(task));
  const needs = entries.filter(
    ({ task, collector, now, timeout, machine }) =>
      !!machine.error || attention(task, collector, now, timeout),
  );
  const finished = entries.filter(({ task }) =>
    ['completed', 'failed', 'interrupted'].includes(task.status),
  );
  const visible = (
    view === 'active'
      ? active
      : view === 'attention'
        ? needs
        : view === 'finished'
          ? finished
          : entries
  )
    .filter(
      ({ machine, task }) =>
        (machineFilter === 'all' || machine.id === machineFilter) &&
        `${machine.name} ${task.title} ${task.objective} ${task.project} ${task.workingDirectory ?? ''}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    .sort(
      (a, b) =>
        a.task.startedAt.localeCompare(b.task.startedAt) ||
        a.machine.id.localeCompare(b.machine.id) ||
        a.task.id.localeCompare(b.task.id),
    );

  return (
    <div className="app-shell account-overview">
      <aside className="sidebar">
        <a className="brand" href="/">
          <span className="brand-mark">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              aria-hidden="true"
            >
              <path d="M2 12h5l3-8 4 16 3-8h5" />
            </svg>
          </span>
          codex<span className="brand-light">status</span>
        </a>
        <div className="workspace-label">ALL YOUR PCS</div>
        <nav>
          <button className="nav-active">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
            </svg>
            Overview <span className="nav-count">{entries.length}</span>
          </button>
          <button onClick={onManage}>
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="12" rx="2" />
              <path d="M8 21h8m-4-5v5" />
            </svg>
            Manage PCs
          </button>
        </nav>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <strong>All PCs</strong>
            <span>/</span>Overview
          </div>
          <span
            className={`feed-status ${overview && !error ? 'polling' : 'reconnecting'}`}
            role="status"
          >
            {feed}
          </span>
        </header>
        <main>
          <div className="page-heading">
            <div>
              <div className="eyebrow">CODEX ACROSS YOUR PCS</div>
              <h1>Your work, across PCs.</h1>
              <p>Monitored sessions together. Open a session to control it on its PC.</p>
            </div>
            <button className="machine-switch" onClick={onManage}>
              Manage and rename PCs
            </button>
          </div>
          {(error || actionError) && (
            <div className="banner warning" role="alert">
              {error || actionError}
            </div>
          )}
          {error && (
            <button onClick={() => setRefresh((value) => value + 1)}>Retry connection</button>
          )}
          {machines.some((machine) => machine.error) && (
            <p className="warning">
              Some PCs are unavailable. Their last received sessions are marked below; current
              activity cannot be confirmed.
            </p>
          )}
          <div className="overview-machines" aria-label="PC connections">
            {machines.map((machine) => (
              <article className="info-card" key={machine.id}>
                <strong>{machine.name}</strong>
                <span>{error ? 'Connection not verified' : (machine.error ?? 'Online')}</span>
                <button
                  disabled={opening || !!error || !!machine.error || !machine.online}
                  onClick={() => void open(machine)}
                >
                  Open {machine.name}
                </button>
              </article>
            ))}
          </div>
          <div className="tasks-toolbar">
            <div className="view-tabs" aria-label="Task views">
              {[
                ['active', 'Active', active.length],
                ['attention', 'Needs attention', needs.length],
                ['finished', 'Finished', finished.length],
                ['all', 'All tasks', entries.length],
              ].map(([key, label, count]) => (
                <button
                  key={key}
                  aria-pressed={view === key}
                  className={view === key ? 'selected' : ''}
                  onClick={() => setView(String(key))}
                >
                  {label}
                  <span>{count}</span>
                </button>
              ))}
            </div>
            <div className="filters">
              <label className="search">
                <input
                  aria-label="Search tasks"
                  placeholder="Search tasks…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <select
                aria-label="Filter by PC"
                value={machineFilter}
                onChange={(event) => setMachineFilter(event.target.value)}
              >
                <option value="all">All PCs</option>
                {machines.map((machine) => (
                  <option value={machine.id} key={machine.id}>
                    {machine.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="list-caption">
            <span>
              {visible.length} monitored sessions across {machines.length} PCs
            </span>
          </div>
          {machines.some((machine) => machine.snapshot?.tasksTruncated) && (
            <p className="warning">
              Each PC shows up to its 500 most recently started tasks. Open that PC’s Sessions page
              for older history.
            </p>
          )}
          <div className="task-grid">
            {visible.map(({ machine, task, collector, now, timeout }) => (
              <div
                className="remote-task"
                key={`${machine.id}:${task.id}`}
                data-machine-id={machine.id}
              >
                <div className="remote-task-origin">
                  <strong>{machine.name}</strong>
                  {(error || machine.error) && (
                    <span>
                      {machine.error ?? 'Connection interrupted'} · Last received{' '}
                      {machine.receivedAt
                        ? new Date(machine.receivedAt).toLocaleTimeString()
                        : 'unknown'}
                    </span>
                  )}
                </div>
                {renderTask({
                  task: { ...task, machine: machine.name },
                  collector: machine.error || error ? undefined : collector,
                  now,
                  timeout,
                  disabled: opening || !!error || !!machine.error || !machine.online,
                  onOpen: () => void open(machine, task.id),
                })}
              </div>
            ))}
          </div>
          {overview && visible.length === 0 && (
            <div className="empty-state">
              <h2>No matching monitored sessions</h2>
              <p>
                Start a monitored task on a paired PC, or change the filters. Saved conversation
                history is available on each PC’s Sessions page.
              </p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
