import { Activity, useEffect, useMemo, useRef, useState } from 'react';
import { attention, compareTaskAttention, type Snapshot, type Task } from '../shared/events.js';
import { followUpAction, isOpenTask, reviewAction } from './task-actions.js';
import {
  AccountError,
  limitMessage,
  machinePollDelay,
  type AccountOverview,
  type MachineOverview,
} from './remote-account.js';
import { pollAccount } from './account-polling.js';
import { ApiProvider } from './ApiContext.js';
import { EnrollmentButton } from './CoordinationPanel.js';
import { remoteApiClient, localMachineClient, type ApiClient } from './api-client.js';
import { directClient } from './transport.js';
import { localMachineAddresses } from './local-machines.js';
import { GroupedTasks, withGroupContext } from './GroupedTasks.js';
import { Icon, TaskCard, TaskDetail } from './TaskViews.js';
import { RunForm, taskResumeTarget, type ResumeTarget } from './RunForm.js';
import { Usage } from './Usage.js';
import { Sessions } from './Sessions.js';
import { LocationPicker } from './LocationPicker.js';
import { DesktopNotifications } from './DesktopNotifications.js';
import { notificationsEnabled } from './task-notifications.js';
import { WorkspaceSwitcher, type WorkspaceNavigation } from './WorkspaceSwitcher.js';

export function RemoteOverview({
  onManage,
  focusReading,
  onFocusReadingChange,
  navigation,
  machineFilter,
  onMachineFilterChange: setMachineFilter,
}: {
  onManage: () => void;
  focusReading: boolean;
  onFocusReadingChange: (enabled: boolean) => void;
  navigation: WorkspaceNavigation;
  machineFilter: string;
  onMachineFilterChange: (id: string) => void;
}) {
  const [desktopNotifications, setDesktopNotifications] = useState(notificationsEnabled);
  const [overview, setOverview] = useState<AccountOverview>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [feed, setFeed] = useState('Loading PCs…');
  const [view, setView] = useState('active');
  const [query, setQuery] = useState('');
  const [section, setSection] = useState('tasks');
  const [taskLocation, setTaskLocation] = useState('');
  const previousFilter = useRef(machineFilter);
  useEffect(() => {
    if (previousFilter.current !== machineFilter) setTaskLocation('');
    previousFilter.current = machineFilter;
  }, [machineFilter]);
  const [selected, setSelected] = useState<{ machineId: string; task: Task } | null>(null);
  const [launch, setLaunch] = useState<{ machineId: string; target: ResumeTarget } | null>(null);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<{ key: string; text: string } | null>(null);
  const [notice, setNotice] = useState('');
  const [noticeView, setNoticeView] = useState<string | null>(null);
  const reviewRequests = useRef(
    new Map<string, { id: string; action: 'done' | 'reopen'; expectedSeq: number }>(),
  );
  const [refresh, setRefresh] = useState(0);
  const current = useRef<AccountOverview>(undefined);
  const clients = useRef(
    new Map<string, { owner: string; route: string; client: ApiClient; abort: AbortController }>(),
  );
  const unavailable = useRef(false);
  const notificationRevision = useRef(0);
  const notificationSnapshot = useMemo<Snapshot | null>(
    () =>
      overview
        ? {
            now: new Date().toISOString(),
            revision: ++notificationRevision.current,
            heartbeatTimeoutMs: 35000,
            tasksTruncated: overview.machines.some((machine) => machine.snapshot?.tasksTruncated),
            tasks: overview.machines.flatMap((machine) =>
              (machine.snapshot?.tasks ?? []).map((task) => ({
                ...task,
                id: `${machine.id}:${task.id}`,
                collectorId: `${machine.id}:${task.collectorId}`,
                machine: machine.name,
              })),
            ),
            collectors: overview.machines.flatMap((machine) =>
              (machine.snapshot?.collectors ?? []).map((collector) => ({
                ...collector,
                id: `${machine.id}:${collector.id}`,
                machine: machine.name,
              })),
            ),
          }
        : null,
    [overview],
  );
  const clientFor = (machine: MachineOverview) => {
    const owner = overview!.user.id;
    const route = machine.connection === 'local' ? machine.localAddress! : 'remote';
    let entry = clients.current.get(machine.id);
    if (!entry || entry.owner !== owner || entry.route !== route) {
      entry?.abort.abort();
      const abort = new AbortController();
      const available = () => {
        const live = current.current?.machines.find((item) => item.id === machine.id);
        return (
          !unavailable.current &&
          current.current?.user.id === owner &&
          (live?.connection === 'local' ? live.localAddress : 'remote') === route &&
          !!live?.online &&
          !!live.snapshot &&
          !live.error
        );
      };
      const client =
        route === 'remote'
          ? remoteApiClient(location.origin, machine.id, available, abort.signal)
          : localMachineClient(directClient(route), machine.id, available, abort.signal);
      entry = { owner, route, client, abort };
      clients.current.set(machine.id, entry);
    }
    entry.client.connectionLabel = `${machine.name} · ${route === 'remote' ? 'Remote connection' : 'Local connection'}`;
    entry.client.machineName = machine.name;
    return entry.client;
  };
  useEffect(() => {
    for (const [id, entry] of clients.current)
      if (
        entry.owner !== overview?.user.id ||
        !overview.machines.some((machine) => machine.id === id && machine.snapshot)
      ) {
        entry.abort.abort();
        clients.current.delete(id);
      }
  }, [overview]);
  useEffect(
    () => () => {
      for (const entry of clients.current.values()) entry.abort.abort();
      clients.current.clear();
    },
    [],
  );
  const rosterCooldown = useRef(0);
  const followingAction = useRef<{ id: string; until: number }>(undefined);
  const refreshAfterAction = (id: string) => {
    followingAction.current = { id, until: Date.now() + 20000 };
    setRefresh((value) => value + 1);
  };
  useEffect(
    () =>
      pollAccount({
        selection: machineFilter,
        background: desktopNotifications,
        rosterCooldown,
        followingAction,
        addresses: localMachineAddresses(navigation.local?.address),
        current: () => current.current,
        publish: (next) => {
          current.current = next;
          unavailable.current = false;
          setOverview(next);
          setError('');
          const visible = next.machines.filter(
            (m) => machineFilter === 'all' || m.id === machineFilter,
          );
          const limited = visible.find((m) => m.limit && m.limit.retryAt > Date.now());
          if (limited?.limit) setFeed(limited.name + ' · ' + limitMessage(limited.limit));
          else {
            const delays = visible.map((m) =>
              machinePollDelay(
                m,
                visible.filter((pc) => pc.online && pc.connection !== 'local').length,
                followingAction.current?.id === m.id ? followingAction.current.until : 0,
              ),
            );
            setFeed(
              !delays.length
                ? 'Checking PCs'
                : new Set(delays).size > 1
                  ? 'Updates by PC'
                  : 'Updates every ' + delays[0] / 1000 + ' seconds',
            );
          }
        },
        unavailable: (cause) => {
          unavailable.current = true;
          if (cause instanceof AccountError && [401, 403].includes(cause.status)) {
            current.current = undefined;
            setOverview(undefined);
            setFeed('Sign-in required');
          } else
            setFeed(
              cause instanceof AccountError && cause.limit
                ? limitMessage(cause.limit)
                : 'Reconnecting',
            );
          setError(cause.message);
        },
        paused: () => setFeed('Updates paused while hidden'),
      }),
    [refresh, desktopNotifications, machineFilter, navigation.local?.address],
  );

  const applySnapshot = (machineId: string, snapshot: Snapshot, observed = true) => {
    const previous = current.current;
    if (!previous) return;
    const next = {
      ...previous,
      machines: previous.machines.map((machine) =>
        machine.id !== machineId || (machine.snapshot?.revision ?? -1) > snapshot.revision
          ? machine
          : { ...machine, snapshot, receivedAt: observed ? Date.now() : machine.receivedAt },
      ),
    };
    current.current = next;
    setOverview(next);
  };
  const openTask = async (machine: MachineOverview, id: string) => {
    setActionError('');
    const client = clientFor(machine);
    try {
      const task =
        machine.snapshot?.tasks.find((task) => task.id === id) ??
        (await client.api<Task>(`/api/tasks/${id}`));
      if (!client.isAvailable()) return;
      setLaunch(null);
      setSelected({ machineId: machine.id, task });
    } catch (cause) {
      setActionError((cause as Error).message);
    }
  };
  const followUp = (machine: MachineOverview, task: Task, replyDraft?: string) => {
    if (
      !machine.auth ||
      !clientFor(machine).isAvailable() ||
      followUpAction(task, machine.auth)?.reason ||
      !task.threadId
    )
      return;
    setSelected(null);
    setLaunch({
      machineId: machine.id,
      target: taskResumeTarget(task, replyDraft),
    });
  };
  const applyReview = async (machine: MachineOverview, task: Task) => {
    const action = machine.auth && reviewAction(task, machine.auth);
    const client = clientFor(machine);
    if (!action || action.reason || reviewBusy || !client.isAvailable()) return;
    const key = `${machine.id}:${task.id}`;
    const previous = reviewRequests.current.get(key);
    const request =
      previous && previous.action === action.action && previous.expectedSeq === task.lastSeq
        ? previous
        : { id: crypto.randomUUID(), action: action.action, expectedSeq: task.lastSeq };
    reviewRequests.current.set(key, request);
    setReviewBusy(key);
    setReviewError(null);
    setNotice('');
    try {
      const result = await client.api<{ task: Task; revision: number }>(
        `/api/tasks/${task.id}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        },
      );
      if (!client.isAvailable()) return;
      const snapshot = current.current?.machines.find((item) => item.id === machine.id)?.snapshot;
      if (snapshot)
        applySnapshot(
          machine.id,
          {
            ...snapshot,
            taskToken: undefined,
            revision: result.revision,
            tasks: snapshot.tasks.map((item) => (item.id === task.id ? result.task : item)),
          },
          false,
        );
      setSelected(null);
      setNotice(
        `${machine.name}: ${result.task.status === 'completed' ? 'Marked done. Your task history is saved.' : 'Task is back in Active. No Codex run was started.'}`,
      );
      setNoticeView(isOpenTask(result.task) ? 'active' : 'finished');
    } catch (cause) {
      if (client.isAvailable()) {
        setReviewError({ key, text: (cause as Error).message });
        void client
          .api<Snapshot>('/api/snapshot')
          .then((snapshot) => {
            if (client.isAvailable()) applySnapshot(machine.id, snapshot);
          })
          .catch(() => {});
      }
    } finally {
      setReviewBusy(null);
    }
  };
  const machines = overview?.machines ?? [];
  const allEntries = machines
    .flatMap((machine) =>
      (machine.snapshot?.tasks ?? []).map((task) => {
        const snapshot = machine.snapshot!;
        const now = Date.parse(snapshot.now) + Date.now() - (machine.receivedAt ?? Date.now());
        const collector = snapshot.collectors.find((item) => item.id === task.collectorId);
        const stale =
          !!error ||
          !!machine.error ||
          !machine.receivedAt ||
          Date.now() - machine.receivedAt > snapshot.heartbeatTimeoutMs;
        return {
          scope: machine.id,
          machine,
          task,
          collector,
          now,
          stale,
          observedAt: Date.parse(snapshot.now),
          timeout: snapshot.heartbeatTimeoutMs,
        };
      }),
    )
    .sort(
      (a, b) => compareTaskAttention(a.task, b.task) || a.machine.id.localeCompare(b.machine.id),
    );
  const entries = allEntries.filter(
    ({ machine }) => machineFilter === 'all' || machine.id === machineFilter,
  );
  const workspaceName =
    machineFilter === 'all'
      ? 'All PCs'
      : (machines.find((machine) => machine.id === machineFilter)?.name ?? 'Unavailable PC');
  const active = entries.filter(({ task }) => isOpenTask(task));
  const needs = entries.filter(
    ({ task, collector, stale, observedAt, timeout, machine }) =>
      !!machine.error || attention(task, stale ? undefined : collector, observedAt, timeout),
  );
  const finished = entries.filter(({ task }) =>
    ['completed', 'failed', 'interrupted'].includes(task.status),
  );
  const viewEntries = (
    view === 'active'
      ? active
      : view === 'attention'
        ? needs
        : view === 'finished'
          ? finished
          : entries
  ).filter(
    ({ machine, task }) =>
      (machineFilter === 'all' || machine.id === machineFilter) &&
      `${machine.name} ${task.title} ${task.objective} ${task.project} ${task.workingDirectory ?? ''}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );

  const locationCounts = new Map<string, number>();
  for (const { task } of viewEntries) {
    const path = task.workingDirectory || task.project;
    locationCounts.set(path, (locationCounts.get(path) ?? 0) + 1);
  }
  const matches = viewEntries.filter(
    ({ task }) => !taskLocation || (task.workingDirectory || task.project) === taskLocation,
  );
  const visible = withGroupContext(entries, matches, view === 'active' && !query && !taskLocation);
  const selectedMachine = machines.find(
    (machine) => machine.id === selected?.machineId && machine.snapshot,
  );
  const selectedTask =
    selectedMachine && selected
      ? (selectedMachine.snapshot?.tasks.find((task) => task.id === selected.task.id) ??
        selected.task)
      : undefined;
  const launchMachine = machines.find(
    (machine) => machine.id === launch?.machineId && machine.auth && machine.snapshot,
  );
  const controls = (machine: MachineOverview, task: Task) => {
    const ready = clientFor(machine).isAvailable();
    const auth = machine.auth ?? { authenticated: false, mode: 'local' };
    const review = reviewAction(task, auth);
    return {
      canStop: !!auth.canExecute,
      canPasteFilePaths: machine.connection === 'local' && !!auth.canPasteFilePaths,
      onFollowUp: followUpAction(task, auth)
        ? (text?: string) => followUp(machine, task, text)
        : undefined,
      followUpReason: !ready ? 'This PC is unavailable.' : followUpAction(task, auth)?.reason,
      review: review
        ? { ...review, reason: !ready ? 'This PC is unavailable.' : review.reason }
        : null,
      onReview: () => void applyReview(machine, task),
      reviewBusy: reviewBusy
        ? reviewBusy === `${machine.id}:${task.id}`
          ? task.id
          : 'another-task'
        : null,
      reviewError: reviewError?.key === `${machine.id}:${task.id}` ? reviewError.text : undefined,
    };
  };

  return (
    <div className={`app-shell account-overview${focusReading ? ' focus-reading' : ''}`}>
      <aside className="sidebar">
        <a
          className="brand"
          href="/"
          onClick={(event) => {
            event.preventDefault();
            setSection('tasks');
          }}
        >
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
          <button
            className={section === 'tasks' ? 'nav-active' : ''}
            onClick={() => setSection('tasks')}
          >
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
          <button
            className={section === 'sessions' ? 'nav-active' : ''}
            onClick={() => setSection('sessions')}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path d="m5 7 5 5-5 5m8 0h6" />
            </svg>
            Sessions
          </button>
          {machines.some((machine) => machine.auth?.canViewUsage) && (
            <button
              title="Usage"
              className={section === 'usage' ? 'nav-active' : ''}
              onClick={() => setSection('usage')}
            >
              <Icon name="pulse" size={18} /> Usage
            </button>
          )}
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
            <WorkspaceSwitcher
              value={machineFilter === 'all' ? 'all' : 'remote:' + machineFilter}
              navigation={navigation}
              machines={machines}
            />
            <span>/</span>
            {section === 'tasks' ? 'Overview' : section === 'usage' ? 'Usage' : 'Sessions'}
          </div>
          <span
            className={`feed-status ${overview && !error ? 'polling' : 'reconnecting'}`}
            role="status"
          >
            {feed}
          </span>
        </header>
        <main>
          <details className="reading-settings">
            <summary>Reading preferences</summary>
            <label>
              <input
                type="checkbox"
                checked={focusReading}
                onChange={(event) => onFocusReadingChange(event.target.checked)}
              />
              Focus reading
            </label>
            <small>
              Clearer text, spacing, and existing emphasis in Codex responses. Saved in this
              browser.
            </small>
          </details>
          <DesktopNotifications
            key={overview?.user.id ?? 'signed-out'}
            snapshot={notificationSnapshot}
            onEnabledChange={setDesktopNotifications}
            onOpen={(key) => {
              const [machineId, taskId] = key.split(':');
              const machine = machines.find((item) => item.id === machineId);
              if (machine)
                void navigation
                  .onAccount(machineId)
                  .then(() => {
                    setSection('tasks');
                    return openTask(machine, taskId);
                  })
                  .catch((cause) => setActionError((cause as Error).message));
            }}
          />
          <div className="page-heading">
            <div>
              <div className="eyebrow">CODEX ACROSS YOUR PCS</div>
              <h1>
                {machineFilter === 'all'
                  ? section === 'tasks'
                    ? 'Your work, across PCs.'
                    : section === 'usage'
                      ? 'Account usage across PCs'
                      : 'Your sessions, across PCs.'
                  : `${workspaceName} · ${section === 'tasks' ? 'Overview' : section === 'usage' ? 'Usage' : 'Sessions'}`}
              </h1>
              <p>
                {section === 'usage'
                  ? 'Subscription allowance and reset times reported by each machine.'
                  : 'Work with sessions from every PC here. Each action stays on its session’s PC.'}
              </p>
            </div>
            {machineFilter !== 'all' &&
              machines.find((machine) => machine.id === machineFilter)?.auth?.canExecute && (
                <button
                  className="new-task-button"
                  disabled={
                    !clientFor(
                      machines.find((machine) => machine.id === machineFilter)!,
                    ).isAvailable()
                  }
                  onClick={() => {
                    setSelected(null);
                    setLaunch({ machineId: machineFilter, target: {} });
                  }}
                >
                  + New task
                </button>
              )}
            <button className="machine-switch" onClick={onManage}>
              Manage and rename PCs
            </button>
          </div>
          {section === 'tasks' && (
            <div className="stats-grid">
              {[
                {
                  name: 'In progress',
                  status: 'running',
                  icon: 'pulse',
                  tone: 'teal',
                  filter: 'active',
                },
                {
                  name: 'Input requested',
                  status: 'needs_input',
                  icon: 'alert',
                  tone: 'amber',
                  filter: 'attention',
                },
                {
                  name: 'Review outcome',
                  status: 'review',
                  icon: 'clock',
                  tone: 'purple',
                  filter: 'attention',
                },
                {
                  name: 'Completed',
                  status: 'completed',
                  icon: 'check',
                  tone: 'gray',
                  filter: 'finished',
                },
              ].map((stat) => (
                <button className="stat" key={stat.name} onClick={() => setView(stat.filter)}>
                  <span className={`stat-icon ${stat.tone}`}>
                    <Icon name={stat.icon} />
                  </span>
                  <span>
                    <span className="stat-label">{stat.name}</span>
                    <strong>
                      {String(
                        entries.filter(
                          ({ task }) =>
                            task.status === stat.status ||
                            (stat.status === 'needs_input' && task.questionControl),
                        ).length,
                      ).padStart(2, '0')}
                    </strong>
                  </span>
                </button>
              ))}
            </div>
          )}
          {(error || actionError) && (
            <div className="banner warning" role="alert">
              {error || actionError}
            </div>
          )}
          {notice && (
            <div className="banner review-notice" role="status">
              <span>{notice}</span>
              {noticeView && (
                <button
                  onClick={() => {
                    setSection('tasks');
                    setView(noticeView);
                    setQuery('');
                    setTaskLocation('');
                    setNotice('');
                  }}
                >
                  {noticeView === 'finished' ? 'View Finished' : 'View Active'}
                </button>
              )}
              <button aria-label="Dismiss review notice" onClick={() => setNotice('')}>
                ×
              </button>
            </div>
          )}
          {error && (
            <div className="remote-actions">
              {feed === 'Sign-in required' && (
                <a className="primary-button" href="/auth/github/start">
                  Sign in with GitHub
                </a>
              )}
              <button onClick={() => setRefresh((value) => value + 1)}>Retry connection</button>
            </div>
          )}
          {machines.some(
            (machine) => (machineFilter === 'all' || machine.id === machineFilter) && machine.error,
          ) && (
            <p className="warning">
              Some PC updates are unavailable. The affected cards show when their data last arrived.
            </p>
          )}
          {overview &&
            machineFilter !== 'all' &&
            !machines.some((machine) => machine.id === machineFilter) && (
              <p className="warning" role="alert">
                This PC is no longer available to your account.{' '}
                <button onClick={() => setMachineFilter('all')}>View All PCs</button>
              </p>
            )}
          <div className="overview-machines" aria-label="PC connections">
            {machines
              .filter((machine) => machineFilter === 'all' || machine.id === machineFilter)
              .map((machine) => (
                <article className="info-card" key={machine.id}>
                  <strong>{machine.name}</strong>
                  <small>
                    {machine.connection === 'local' ? 'Local connection' : 'Remote connection'}
                  </small>
                  <span>{error ? 'Connection not verified' : (machine.error ?? 'Online')}</span>
                  {section === 'tasks' && machine.auth?.canCoordinate && (
                    <ApiProvider
                      key={`${overview!.user.id}:${clientFor(machine).connectionScope()}`}
                      value={clientFor(machine)}
                    >
                      <EnrollmentButton machine={machine.name} />
                    </ApiProvider>
                  )}
                  {machine.auth?.canExecute && (
                    <button
                      disabled={!clientFor(machine).isAvailable()}
                      onClick={() => {
                        setSelected(null);
                        setLaunch({ machineId: machine.id, target: {} });
                      }}
                    >
                      New task on {machine.name}
                    </button>
                  )}
                  <button
                    disabled={!clientFor(machine).isAvailable()}
                    onClick={() => {
                      setMachineFilter(machine.id);
                      setSection('sessions');
                    }}
                  >
                    Sessions on {machine.name}
                  </button>
                </article>
              ))}
          </div>
          {section === 'tasks' && (
            <LocationPicker
              kind="tasks"
              value={taskLocation}
              disabled={!overview}
              locations={[...locationCounts]
                .map(([path, count]) => ({ path, count }))
                .sort((a, b) => a.path.localeCompare(b.path))}
              onChange={setTaskLocation}
            />
          )}
          <div className="tasks-toolbar" hidden={section !== 'tasks'}>
            {section === 'tasks' && (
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
            )}
            <div className="filters">
              {section === 'tasks' && (
                <label className="search">
                  <input
                    aria-label="Search tasks"
                    placeholder="Search tasks…"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
              )}
            </div>
          </div>
          <Activity mode={section === 'tasks' ? 'visible' : 'hidden'}>
            <>
              <div className="list-caption">
                <span>
                  {visible.length} monitored sessions · {workspaceName} · latest attention first
                </span>
              </div>
              {machines.some((machine) => machine.snapshot?.tasksTruncated) && (
                <p className="warning">
                  Each PC shows up to 500 tasks. Open that PC’s Sessions page for older history.
                </p>
              )}
              <GroupedTasks
                entries={allEntries}
                retainHidden
                visible={new Set(visible)}
                render={({ machine, task, collector, now, stale, observedAt, timeout }) => (
                  <div
                    className="remote-task"
                    key={`${machine.id}:${task.id}`}
                    data-machine-id={machine.id}
                  >
                    <div className="remote-task-origin">
                      <strong>{machine.name}</strong>
                      <span>{machine.connection === 'local' ? 'Local' : 'Remote'}</span>
                      {(error || machine.error) && (
                        <span>
                          {machine.error ?? 'Connection interrupted'} · Last received{' '}
                          {machine.receivedAt
                            ? new Date(machine.receivedAt).toLocaleTimeString()
                            : 'unknown'}
                        </span>
                      )}
                    </div>
                    <ApiProvider value={clientFor(machine)}>
                      <TaskCard
                        task={{ ...task, machine: machine.name }}
                        collector={collector}
                        stale={stale}
                        observedAt={observedAt}
                        now={now}
                        timeout={timeout}
                        openDisabled={!clientFor(machine).isAvailable()}
                        onOpen={() => void openTask(machine, task.id)}
                        {...controls(machine, task)}
                      />
                    </ApiProvider>
                  </div>
                )}
              />
              {overview && visible.length === 0 && (
                <div className="empty-state">
                  <h2>No matching monitored sessions</h2>
                  <p>
                    Start a monitored task on a paired PC, or change the filters. Saved conversation
                    history is available on each PC’s Sessions page.
                  </p>
                </div>
              )}
            </>
          </Activity>
          {section === 'usage' &&
            machines
              .filter((machine) => machineFilter === 'all' || machine.id === machineFilter)
              .map((machine) => (
                <section key={machine.id} className="account-sessions">
                  <h2>{machine.name}</h2>
                  {machine.auth?.canViewUsage && clientFor(machine).isAvailable() ? (
                    <ApiProvider
                      key={overview!.user.id + clientFor(machine).connectionScope()}
                      value={clientFor(machine)}
                    >
                      <Usage manage={!!machine.auth.canManageUsage} />
                    </ApiProvider>
                  ) : (
                    <p className="muted">
                      {machine.error ?? 'Usage monitoring is unavailable on this PC.'}
                    </p>
                  )}
                </section>
              ))}
          <Activity mode={section === 'sessions' ? 'visible' : 'hidden'}>
            {machines.map((machine) => (
              <Activity
                key={machine.id}
                mode={
                  machineFilter === 'all' || machine.id === machineFilter ? 'visible' : 'hidden'
                }
              >
                <section className="account-sessions" key={machine.id}>
                  <h2>{machine.name}</h2>
                  <p className="muted">
                    {machine.connection === 'local' ? 'Local connection' : 'Remote connection'}
                  </p>
                  {machine.snapshot && clientFor(machine).isAvailable() ? (
                    <ApiProvider value={clientFor(machine)}>
                      <Sessions
                        canCoordinate={machine.auth?.canCoordinate}
                        collectors={machine.snapshot.collectors.map((collector) => ({
                          ...collector,
                          machine: machine.name,
                        }))}
                        executionCollectorId={
                          machine.auth?.canExecute ? machine.auth.collectorId : undefined
                        }
                        activeTaskIds={machine.snapshot.tasks
                          .filter((task) => !task.endedAt)
                          .map((task) => task.id)}
                        onTask={(id) => void openTask(machine, id)}
                        onResume={
                          machine.auth?.canExecute
                            ? (session) => {
                                setSelected(null);
                                setLaunch({
                                  machineId: machine.id,
                                  target: {
                                    sessionId: session.id,
                                    title: session.title,
                                    cwd: session.cwd ?? undefined,
                                    model: session.modelSettings?.model ?? undefined,
                                    reasoningEffort:
                                      session.modelSettings?.reasoningEffort ?? undefined,
                                  },
                                });
                              }
                            : undefined
                        }
                      />
                    </ApiProvider>
                  ) : (
                    <p className="warning">{machine.error ?? 'This PC is unavailable.'}</p>
                  )}
                </section>
              </Activity>
            ))}
          </Activity>
        </main>
      </div>
      {selectedMachine && selectedTask && (
        <ApiProvider
          key={`${selectedMachine.id}:${selectedTask.id}`}
          value={clientFor(selectedMachine)}
        >
          <TaskDetail
            task={{ ...selectedTask, machine: selectedMachine.name }}
            canSummarizeRuns={selectedMachine.auth?.canSummarizeRuns}
            now={
              Date.parse(selectedMachine.snapshot!.now) +
              Date.now() -
              (selectedMachine.receivedAt ?? Date.now())
            }
            canCoordinate={
              selectedMachine.auth?.canCoordinate &&
              selectedTask.collectorId === selectedMachine.auth.collectorId
            }
            close={() => setSelected(null)}
            onRename={
              selectedMachine.auth?.canRenameSessions && clientFor(selectedMachine).isAvailable()
                ? (name) => {
                    setSelected((value) =>
                      value?.machineId === selectedMachine.id && value.task.id === selectedTask.id
                        ? { ...value, task: { ...value.task, title: name } }
                        : value,
                    );
                    refreshAfterAction(selectedMachine.id);
                  }
                : undefined
            }
            {...controls(selectedMachine, selectedTask)}
          />
        </ApiProvider>
      )}
      {launchMachine && launch && (
        <ApiProvider
          key={`${launchMachine.id}:${launch.target.sessionId ?? 'new'}`}
          value={clientFor(launchMachine)}
        >
          <RunForm
            auth={{ ...launchMachine.auth!, machine: launchMachine.name }}
            target={launch.target}
            taskDirectories={
              launchMachine.snapshot?.tasks
                .filter(
                  (task) =>
                    task.collectorId === launchMachine.auth?.collectorId && !!task.workingDirectory,
                )
                .map((task) => task.workingDirectory!) ?? []
            }
            onClose={() => {
              setLaunch(null);
              refreshAfterAction(launchMachine.id);
            }}
            onReplySent={() => {
              setNotice(`${launchMachine.name}: Reply submitted. Follow its progress here.`);
              setSection('tasks');
              setView('active');
              refreshAfterAction(launchMachine.id);
            }}
            onTask={(id) => {
              setLaunch(null);
              setSection('tasks');
              void openTask(launchMachine, id);
              refreshAfterAction(launchMachine.id);
            }}
          />
        </ApiProvider>
      )}
    </div>
  );
}
