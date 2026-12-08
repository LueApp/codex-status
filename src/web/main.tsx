import { CoordinationPanel, EnrollmentButton } from './CoordinationPanel.js';
import React, { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  attention,
  compareTaskAttention,
  connection,
  type Snapshot,
  type Task,
} from '../shared/events.js';
import 'katex/dist/katex.min.css';
import './style.css';
import './landing.css';
import {
  subscribe,
  clearSession,
  target,
  selectDirectMachine,
  directClient,
  connectDirect,
  selectedRemoteMachine,
  type AuthState,
} from './transport.js';
import { recoverAuthentication } from './auth-recovery.js';
import { Landing } from './Landing.js';
import { RemotePanel } from './RemoteControl.js';
import { GroupedTasks, withGroupContext } from './GroupedTasks.js';
import { Icon, duration, TaskCard, TaskDetail } from './TaskViews.js';
import { RemoteOverview } from './RemoteOverview.js';
import { accountApi, accountOverviewSelected, selectAccountOverview } from './remote-account.js';
import { ApiProvider } from './ApiContext.js';
import { WorkspaceSwitcher, type WorkspaceNavigation } from './WorkspaceSwitcher.js';
import { RunForm, taskResumeTarget, type ResumeTarget } from './RunForm.js';
import { Usage } from './Usage.js';
import { Sessions } from './Sessions.js';
import { LocationPicker } from './LocationPicker.js';
import { followUpAction, isOpenTask, reviewAction } from './task-actions.js';
import { ServiceUpdate } from './ServiceUpdate.js';
import { DesktopNotifications } from './DesktopNotifications.js';
import { notificationsEnabled } from './task-notifications.js';

const focusReadingKey = 'codex-status:focus-reading';
function focusReadingEnabled() {
  try {
    return localStorage.getItem(focusReadingKey) !== '0';
  } catch {
    return true;
  }
}

function App() {
  const [allPCs, setAllPCs] = useState(
    () =>
      (location.hash !== '#usage' && (accountOverviewSelected() || !!selectedRemoteMachine())) ||
      location.hash === '#all-pcs' ||
      /^#pc=[a-f0-9]{32}$/.test(location.hash),
  );
  const [remoteMachine, setRemoteMachine] = useState(() => {
    if (location.hash === '#all-pcs') return 'all';
    const linked = /^#pc=([a-f0-9]{32})$/.exec(location.hash);
    if (linked) return linked[1];
    try {
      return (
        sessionStorage.getItem('codex-status-account-machine') ?? selectedRemoteMachine() ?? 'all'
      );
    } catch {
      return 'all';
    }
  });
  const [accountVisited, setAccountVisited] = useState(allPCs);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [matchedLocalName, setMatchedLocalName] = useState<string | undefined>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [desktopNotifications, setDesktopNotifications] = useState(notificationsEnabled);
  const [focusReading, setFocusReading] = useState(focusReadingEnabled);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === focusReadingKey || event.key === null)
        setFocusReading(focusReadingEnabled());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const [feed, setFeed] = useState('connecting');
  const [clock, setClock] = useState(Date.now());
  const offset = useRef(0);
  const observation = useRef({ server: 0, received: 0 });
  const [view, setView] = useState('active');
  const [section, setSection] = useState(() => (location.hash === '#usage' ? 'usage' : 'tasks'));
  const [query, setQuery] = useState('');
  const [machine, setMachine] = useState('all');
  const [taskLocation, setTaskLocation] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [openedTask, setOpenedTask] = useState<Task | null>(null);
  const [taskError, setTaskError] = useState('');
  const [setup, setSetup] = useState(false);
  const previousTarget = useRef(target());
  const [connectionVersion, setConnectionVersion] = useState(0);
  const client = useMemo(() => directClient(previousTarget.current), [connectionVersion]);
  const { api } = client;
  const displayClient = useMemo(
    () => ({
      ...client,
      machineName: matchedLocalName,
      connectionLabel: `${matchedLocalName ?? auth?.machine ?? 'Local service'} · ${client.isLocalConnection() ? 'Local connection' : 'Direct connection'}`,
    }),
    [client, matchedLocalName, auth?.machine],
  );
  const [authCheckVersion, setAuthCheckVersion] = useState(0);
  const [launch, setLaunch] = useState<ResumeTarget | null>(null);
  const [replySentAt, setReplySentAt] = useState(0);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<{ taskId: string; text: string } | null>(null);
  const [reviewNotice, setReviewNotice] = useState<{ text: string; view: string } | null>(null);
  const reviewRequests = useRef(
    new Map<string, { id: string; action: 'done' | 'reopen'; expectedSeq: number }>(),
  );
  const connectionRef = useRef(connectionVersion);
  connectionRef.current = connectionVersion;
  const workspaceKey = setup
    ? 'setup'
    : allPCs
      ? `account:${remoteMachine}`
      : `direct:${previousTarget.current}`;
  const scrollPositions = useRef(new Map<string, number>());
  const visibleWorkspace = useRef(workspaceKey);
  const saveScroll = () => scrollPositions.current.set(visibleWorkspace.current, window.scrollY);
  const navigationAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    visibleWorkspace.current = workspaceKey;
    window.scrollTo(0, scrollPositions.current.get(workspaceKey) ?? 0);
  }, [workspaceKey]);
  useEffect(() => {
    if (setup || allPCs) return;
    if (!selected || snapshot?.tasks.some((t) => t.id === selected)) return;
    const abort = new AbortController();
    setTaskError('');
    api<Task>(`/api/tasks/${selected}`, { signal: abort.signal })
      .then(setOpenedTask)
      .catch((cause) => {
        if (!abort.signal.aborted && cause.message !== 'Task not found')
          setTaskError(cause.message);
      });
    return () => abort.abort();
  }, [selected, snapshot?.tasks, setup, allPCs, client]);
  const checkAuth = () => setAuthCheckVersion((version) => version + 1);
  useEffect(() => {
    if (setup || allPCs) return;
    return recoverAuthentication(
      (next) => {
        if (!next.authenticated) clearSession();
        setAuth(next);
      },
      () => setFeed('reconnecting'),
      () => setSetup(true),
      client.request,
    );
  }, [setup, allPCs, connectionVersion, authCheckVersion]);
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!auth?.authenticated || setup || allPCs) return;
    return subscribe(
      (event, data) => {
        if (event === 'ping') observation.current = { server: Number(data), received: Date.now() };
        if (event === 'snapshot') {
          const next: Snapshot = JSON.parse(data);
          observation.current = { server: Date.parse(next.now), received: Date.now() };
          offset.current = observation.current.server - observation.current.received;
          setSnapshot((current) =>
            !current || next.revision >= current.revision ? next : current,
          );
        }
      },
      setFeed,
      checkAuth,
      desktopNotifications,
      client,
      !!auth.remote,
    );
  }, [auth, setup, allPCs, connectionVersion, desktopNotifications]);
  const rememberWorkspace = (kind: string, machine?: string, replace = false) => {
    const state = { ...history.state, codexWorkspace: { kind, machine } };
    const hash =
      kind === 'account'
        ? machine === 'all'
          ? '#all-pcs'
          : `#pc=${machine}`
        : kind === 'setup'
          ? '#remote'
          : '#dashboard';
    if (replace) history.replaceState(state, '', hash);
    else history.pushState(state, '', hash);
  };
  const selectAccount = (machine: string, writeHistory = true) => {
    navigationAbort.current?.abort();
    saveScroll();
    setAccountVisited(true);
    selectAccountOverview(true);
    try {
      sessionStorage.setItem('codex-status-account-machine', machine);
    } catch {
      /* Optional. */
    }
    setRemoteMachine(machine);
    setAllPCs(true);
    setSetup(false);
    if (writeHistory) rememberWorkspace('account', machine);
  };
  const showOverview = () => selectAccount('all');
  const manageConnections = () => {
    navigationAbort.current?.abort();
    saveScroll();
    setSetup(true);
    rememberWorkspace('setup');
  };
  const returnLocal = (writeHistory = true) => {
    navigationAbort.current?.abort();
    saveScroll();
    selectDirectMachine(previousTarget.current);
    selectAccountOverview(false);
    setAllPCs(false);
    setSetup(false);
    if (writeHistory) rememberWorkspace('direct', previousTarget.current);
  };
  const navigation: WorkspaceNavigation = {
    local:
      auth?.authenticated && !auth.remote
        ? {
            address: previousTarget.current,
            name: auth.machine ?? 'Local service',
            identity: auth.accountMachine,
          }
        : undefined,
    onLocalName: setMatchedLocalName,
    onManage: manageConnections,
    onDirect: async (address, writeHistory = true) => {
      navigationAbort.current?.abort();
      if (address === previousTarget.current && auth?.authenticated && !auth.remote)
        returnLocal(writeHistory);
      else {
        const abort = new AbortController();
        navigationAbort.current = abort;
        connected(await connectDirect(address, '', abort.signal), false, undefined, writeHistory);
      }
    },
    onAccount: async (machine) => {
      navigationAbort.current?.abort();
      const abort = new AbortController();
      navigationAbort.current = abort;
      const status = await accountApi<{ configured: boolean }>(
        '/remote/status',
        undefined,
        abort.signal,
      );
      abort.signal.throwIfAborted();
      if (!status.configured) {
        window.open('https://codex-status.lue-app.com/#all-pcs', '_blank', 'noopener,noreferrer');
        return;
      }
      selectAccount(machine);
    },
  };
  const navigateDirect = useRef(navigation.onDirect);
  navigateDirect.current = navigation.onDirect;
  useEffect(() => {
    if (!history.state?.codexWorkspace)
      history.replaceState(
        {
          ...history.state,
          codexWorkspace: {
            kind: allPCs ? 'account' : 'direct',
            machine: allPCs ? remoteMachine : previousTarget.current,
          },
        },
        '',
      );
    const pop = () => {
      navigationAbort.current?.abort();
      const workspace = history.state?.codexWorkspace;
      if (workspace?.kind === 'account') selectAccount(workspace.machine ?? 'all', false);
      else if (workspace?.kind === 'setup') setSetup(true);
      else if (workspace?.kind === 'direct' && workspace.machine === previousTarget.current)
        returnLocal(false);
      else if (workspace?.kind === 'direct' && typeof workspace.machine === 'string')
        void navigateDirect
          .current(workspace.machine, false)
          .catch((cause) => setTaskError((cause as Error).message));
      else setSetup(true);
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);
  const connected = (
    next: AuthState,
    remoteSetup = false,
    taskId?: string,
    writeHistory = true,
  ) => {
    saveScroll();
    if (next.remote) {
      const machine = selectedRemoteMachine() ?? 'all';
      selectAccount(machine, writeHistory);
      // Account clients are PC-scoped. Keep the direct dashboard's transport intact.
      selectDirectMachine(previousTarget.current);
      return;
    }
    if (next.authenticated && auth?.authenticated && target() === previousTarget.current) {
      setAuth(next);
      returnLocal(writeHistory);
      if (remoteSetup) setSection('machines');
      return;
    }
    selectAccountOverview(false);
    setAllPCs(false);
    previousTarget.current = target();
    setMatchedLocalName(undefined);
    window.scrollTo(0, 0);
    setSection(
      remoteSetup
        ? 'machines'
        : location.hash === '#usage' && next.canViewUsage
          ? 'usage'
          : 'tasks',
    );
    setView('active');
    setQuery('');
    setMachine('all');
    setTaskLocation('');
    setAuth(next);
    setTaskError('');
    setLaunch(null);
    setSnapshot(null);
    setSelected(taskId ?? null);
    setOpenedTask(null);
    setReviewBusy(null);
    setReviewError(null);
    setReviewNotice(null);
    reviewRequests.current.clear();
    setSetup(false);
    setConnectionVersion((v) => v + 1);
    if (writeHistory) rememberWorkspace('direct', previousTarget.current);
  };
  const showSetup = setup || (!allPCs && !!auth && !auth.authenticated);
  const otherWorkspaces = (
    <>
      <Activity mode={allPCs && !showSetup ? 'visible' : 'hidden'}>
        {accountVisited && (
          <RemoteOverview
            navigation={navigation}
            machineFilter={remoteMachine}
            onMachineFilterChange={(machine) => selectAccount(machine)}
            focusReading={focusReading}
            onFocusReadingChange={(enabled) => {
              setFocusReading(enabled);
              try {
                localStorage.setItem(focusReadingKey, enabled ? '1' : '0');
              } catch {
                /* Optional. */
              }
            }}
            onManage={manageConnections}
          />
        )}
      </Activity>
      {showSetup && (
        <Landing
          initialAddress={auth ? target() : undefined}
          onConnected={connected}
          onOverview={showOverview}
          onBack={
            auth?.authenticated || allPCs
              ? () => {
                  if (history.state?.codexWorkspace?.kind === 'setup') {
                    history.back();
                    return;
                  }
                  setSetup(false);
                  if (allPCs) selectAccount(remoteMachine);
                  else returnLocal();
                }
              : undefined
          }
        />
      )}
    </>
  );
  const now = clock + offset.current;
  if (!auth)
    return (
      <>
        {otherWorkspaces}
        <Activity mode={!allPCs && !showSetup ? 'visible' : 'hidden'}>
          <div className="loading-screen">
            {feed === 'reconnecting' ? (
              <>
                <p>Reconnecting to your dashboard automatically…</p>
                <button onClick={checkAuth}>Retry connection</button>
                <button onClick={() => setSetup(true)}>Connect a different machine</button>
              </>
            ) : (
              'Connecting to your dashboard…'
            )}
          </div>
        </Activity>
      </>
    );
  const tasks = snapshot?.tasks ?? [],
    collectors = snapshot?.collectors ?? [],
    timeout = snapshot?.heartbeatTimeoutMs ?? 35000;
  const stale =
    !['live', 'polling', 'idle'].includes(feed) || clock - observation.current.received > timeout;
  const observedAt = observation.current.server;
  const collectorFor = (t: Task) => collectors.find((c) => c.id === t.collectorId);
  const active = tasks.filter(isOpenTask);
  const needs = tasks.filter((t) =>
    attention(t, stale ? undefined : collectorFor(t), observedAt, timeout),
  );
  const finished = tasks.filter((t) => ['completed', 'failed', 'interrupted'].includes(t.status));
  const viewTasks = (
    view === 'active'
      ? active
      : view === 'attention'
        ? needs
        : view === 'finished'
          ? finished
          : tasks
  ).filter((t) => machine === 'all' || t.machine === machine);
  const locationCounts = new Map<string, number>();
  for (const task of viewTasks) {
    const path = task.workingDirectory || task.project;
    locationCounts.set(path, (locationCounts.get(path) ?? 0) + 1);
  }
  const list = viewTasks.filter(
    (t) =>
      (!taskLocation || (t.workingDirectory || t.project) === taskLocation) &&
      `${t.title} ${t.objective} ${t.project} ${t.machine} ${t.workingDirectory ?? ''}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const allCards = tasks
    .map((task) => ({ task }))
    .sort((a, b) => compareTaskAttention(a.task, b.task));
  const matchedTasks = new Set(list);
  const cards = withGroupContext(
    allCards,
    allCards.filter((e) => matchedTasks.has(e.task)),
    view === 'active' && !query && !taskLocation,
  );
  const selectedTask =
    tasks.find((t) => t.id === selected) ?? (openedTask?.id === selected ? openedTask : undefined);
  const selectedFollowUp = selectedTask ? followUpAction(selectedTask, auth) : null;
  const applyReview = async (task: Task) => {
    const action = reviewAction(task, auth);
    if (!action || action.reason || reviewBusy) return;
    const version = connectionVersion;
    const previous = reviewRequests.current.get(task.id);
    const request =
      previous && previous.action === action.action && previous.expectedSeq === task.lastSeq
        ? previous
        : { id: crypto.randomUUID(), action: action.action, expectedSeq: task.lastSeq };
    reviewRequests.current.set(task.id, request);
    setReviewBusy(task.id);
    setReviewError(null);
    setReviewNotice(null);
    try {
      const result = await api<{ task: Task; revision: number }>(`/api/tasks/${task.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (
        connectionRef.current !== version ||
        reviewRequests.current.get(task.id)?.id !== request.id
      )
        return;
      setSnapshot((current) =>
        !current || current.revision > result.revision
          ? current
          : {
              ...current,
              revision: result.revision,
              tasks: current.tasks.map((t) => (t.id === task.id ? result.task : t)),
            },
      );
      setOpenedTask((current) =>
        current?.id === task.id && current.lastSeq <= result.task.lastSeq ? result.task : current,
      );
      setSelected((current) => (current === task.id ? null : current));
      const done = result.task.status === 'completed';
      setReviewNotice({
        text: done
          ? 'Marked done. Your task history is saved.'
          : request.action === 'reopen' && result.task.status === 'review'
            ? 'Task is back in Active. No Codex run was started.'
            : 'Task has newer activity. Showing its latest status.',
        view: isOpenTask(result.task) ? 'active' : 'finished',
      });
    } catch (error) {
      if (
        connectionRef.current !== version ||
        reviewRequests.current.get(task.id)?.id !== request.id
      )
        return;
      setReviewError({ taskId: task.id, text: (error as Error).message });
      // Reconcile stale tabs or a lost acknowledgment without replaying the action.
      void api<Snapshot>('/api/snapshot')
        .then((next) => {
          if (connectionRef.current === version)
            setSnapshot((current) =>
              !current || next.revision >= current.revision ? next : current,
            );
        })
        .catch(() => {});
    } finally {
      if (
        connectionRef.current === version &&
        reviewRequests.current.get(task.id)?.id === request.id
      )
        setReviewBusy((current) => (current === task.id ? null : current));
    }
  };
  const followUp = (task: Task, replyDraft?: string) => {
    const action = followUpAction(task, auth);
    if (!action || action.reason || !task.threadId) return;
    setSelected(null);
    setLaunch(taskResumeTarget(task, replyDraft));
  };
  return (
    <>
      {otherWorkspaces}
      <Activity mode={!allPCs && !showSetup ? 'visible' : 'hidden'}>
        <ApiProvider value={displayClient}>
          <div className={`app-shell${focusReading ? ' focus-reading' : ''}`}>
            <aside className="sidebar">
              <a
                className="brand"
                href="/"
                aria-label="Codex Status home"
                onClick={(event) => {
                  event.preventDefault();
                  setSection('tasks');
                }}
              >
                <span className="brand-mark">
                  <Icon name="pulse" />
                </span>
                codex<span className="brand-light">status</span>
              </a>
              <div className="workspace-label">PERSONAL WORKSPACE</div>
              <nav>
                {[
                  ['tasks', 'grid', 'Overview'],
                  ['sessions', 'terminal', 'Sessions'],
                  ...(auth.canViewUsage ? [['usage', 'pulse', 'Usage']] : []),
                  ['machines', 'machine', 'Machines'],
                  ['guide', 'book', 'Connection guide'],
                ].map(([key, icon, label]) => (
                  <button
                    key={key}
                    title={label}
                    className={section === key ? 'nav-active' : ''}
                    onClick={() => setSection(key)}
                  >
                    <Icon name={icon} size={18} />
                    {label}
                    {key === 'tasks' && <span className="nav-count">{tasks.length}</span>}
                  </button>
                ))}
              </nav>
              <div className="sidebar-note">
                <div className="note-icon">
                  <Icon name="pulse" />
                </div>
                <strong>
                  Less noise.
                  <br />
                  More perspective.
                </strong>
                <p>Your task summaries stay in place as the details arrive.</p>
              </div>
              <div className="sidebar-bottom">
                <span className="avatar">P</span>
                <div>
                  Personal dashboard
                  <small>{auth.canExecute ? 'Exec tasks & monitoring' : 'Monitoring only'}</small>
                </div>
              </div>
            </aside>
            <div className="main-shell">
              <header className="topbar">
                <div className="breadcrumb">
                  <WorkspaceSwitcher
                    value={'direct:' + previousTarget.current}
                    navigation={navigation}
                  />{' '}
                  <span>/</span>
                  <strong>
                    {section === 'tasks'
                      ? 'Overview'
                      : section === 'machines'
                        ? 'Machines'
                        : section === 'sessions'
                          ? 'Sessions'
                          : section === 'usage'
                            ? 'Usage'
                            : 'Connection guide'}
                  </strong>
                </div>
                <span className={`feed-status ${feed}`} role="status">
                  <span className="dot" />
                  {feed === 'live'
                    ? 'Live updates'
                    : feed === 'polling'
                      ? 'Updates every 10 seconds'
                      : feed === 'idle'
                        ? 'Updates every 15 seconds'
                        : feed.startsWith('limited:')
                          ? feed.slice(8)
                          : feed === 'paused'
                            ? 'Updates paused while hidden'
                            : feed === 'reconnecting'
                              ? 'Reconnecting to dashboard'
                              : 'Connecting…'}
                </span>
              </header>
              <main>
                <details className="reading-settings">
                  <summary>Reading preferences</summary>
                  <label>
                    <input
                      type="checkbox"
                      checked={focusReading}
                      onChange={(event) => {
                        const enabled = event.currentTarget.checked;
                        setFocusReading(enabled);
                        try {
                          localStorage.setItem(focusReadingKey, enabled ? '1' : '0');
                        } catch {
                          /* The preference still applies until this page closes. */
                        }
                      }}
                    />
                    Focus reading for responses
                  </label>
                  <small>
                    Clearer text, spacing, and existing emphasis in Codex responses. Saved in this
                    browser.
                  </small>
                </details>
                <DesktopNotifications
                  key={connectionVersion}
                  snapshot={snapshot}
                  onEnabledChange={setDesktopNotifications}
                  onOpen={(id) => {
                    if (allPCs || setup) returnLocal();
                    setSection('tasks');
                    setSelected(id);
                  }}
                />
                <ServiceUpdate
                  key={`${connectionVersion}:${target()}`}
                  auth={auth}
                  activeRuns={
                    tasks.filter(
                      (task) =>
                        task.collectorId === auth.collectorId && !task.demo && !task.endedAt,
                    ).length
                  }
                  onUpdated={(next) => {
                    setAuth(next);
                    setSnapshot(null);
                    setConnectionVersion((value) => value + 1);
                  }}
                />
                <div className="page-heading">
                  <div>
                    <div className="eyebrow">CODEX AT A GLANCE</div>
                    <h1>
                      {section === 'tasks'
                        ? 'Your work, in view.'
                        : section === 'machines'
                          ? 'Every machine, connected.'
                          : section === 'sessions'
                            ? 'All your Codex sessions.'
                            : section === 'usage'
                              ? 'Account usage'
                              : 'Bring your tasks into view.'}
                    </h1>
                    <p>
                      {section === 'tasks'
                        ? 'The big picture, without the terminal noise.'
                        : section === 'machines'
                          ? 'Collector connectivity is independent of task activity.'
                          : section === 'sessions'
                            ? 'Browse saved conversations across every connected machine.'
                            : section === 'usage'
                              ? 'Subscription allowance and reset times on this machine.'
                              : 'Launch locally. Follow along from anywhere.'}
                    </p>
                  </div>
                  {(auth.canExecute || (section === 'tasks' && auth.canCoordinate)) && (
                    <div className="page-actions">
                      {section === 'tasks' && auth.canCoordinate && (
                        <EnrollmentButton key={displayClient.connectionScope()} />
                      )}
                      {auth.canExecute && (
                        <button className="new-task-button" onClick={() => setLaunch({})}>
                          + New task
                        </button>
                      )}
                    </div>
                  )}
                  <div className="date-label">
                    {new Date(now).toLocaleDateString(undefined, {
                      weekday: 'short',
                      month: 'short',
                      day: 'numeric',
                    })}
                    <span>Personal workspace</span>
                  </div>
                </div>
                {selected && !selectedTask && (
                  <p className="setup-status">
                    Waiting for task events from the collector…{' '}
                    <button onClick={() => setSelected(null)}>Dismiss</button>
                  </p>
                )}
                {taskError && <p className="warning">{taskError}</p>}
                {reviewError &&
                  !selected &&
                  !list.some((task) => task.id === reviewError.taskId) && (
                    <p className="warning" role="alert">
                      {reviewError.text}
                    </p>
                  )}
                {reviewNotice && (
                  <div className="review-notice" role="status">
                    <span>{reviewNotice.text}</span>
                    <button
                      onClick={() => {
                        setSection('tasks');
                        setView(reviewNotice.view);
                        setQuery('');
                        setMachine('all');
                        setTaskLocation('');
                        setReviewNotice(null);
                      }}
                    >
                      {reviewNotice.view === 'finished' ? 'View Finished' : 'View Active'}
                    </button>
                    <button
                      aria-label="Dismiss review notice"
                      onClick={() => setReviewNotice(null)}
                    >
                      ×
                    </button>
                  </div>
                )}
                {feed === 'reconnecting' && snapshot && (
                  <div className="banner warning">
                    Dashboard connection interrupted. Showing the last received state while
                    reconnecting.
                  </div>
                )}
                {tasks.some((t) => t.demo) && (
                  <div className="demo-banner">
                    <span className="demo-label">DEMO</span>
                    <span>
                      Sample tasks are included for preview. Each is labeled; machine heartbeats are
                      simulated.
                    </span>
                  </div>
                )}
                <Activity mode={section === 'tasks' ? 'visible' : 'hidden'}>
                  <>
                    <div className="stats-grid">
                      {[
                        {
                          name: 'In progress',
                          count: tasks.filter((t) => t.status === 'running').length,
                          icon: 'pulse',
                          tone: 'teal',
                          filter: 'active',
                        },
                        {
                          name: 'Input requested',
                          count: tasks.filter(
                            (t) => t.status === 'needs_input' || t.questionControl,
                          ).length,
                          icon: 'alert',
                          tone: 'amber',
                          filter: 'attention',
                        },
                        {
                          name: 'Review outcome',
                          count: tasks.filter((t) => t.status === 'review').length,
                          icon: 'clock',
                          tone: 'purple',
                          filter: 'attention',
                        },
                        {
                          name: 'Completed',
                          count: tasks.filter((t) => t.status === 'completed').length,
                          icon: 'check',
                          tone: 'gray',
                          filter: 'finished',
                        },
                      ].map((s) => (
                        <button className="stat" key={s.name} onClick={() => setView(s.filter)}>
                          <span className={`stat-icon ${s.tone}`}>
                            <Icon name={s.icon} />
                          </span>
                          <span>
                            <span className="stat-label">{s.name}</span>
                            <strong>{s.count.toString().padStart(2, '0')}</strong>
                          </span>
                        </button>
                      ))}
                    </div>
                    <LocationPicker
                      kind="tasks"
                      value={taskLocation}
                      disabled={!snapshot}
                      locations={[...locationCounts]
                        .map(([path, count]) => ({ path, count }))
                        .sort((a, b) => a.path.localeCompare(b.path))}
                      onChange={setTaskLocation}
                    />
                    <div className="tasks-toolbar">
                      <div className="view-tabs" aria-label="Task views">
                        {[
                          ['active', 'Active', active.length],
                          ['attention', 'Needs attention', needs.length],
                          ['finished', 'Finished', finished.length],
                          ['all', 'All tasks', tasks.length],
                        ].map(([key, label, count]) => (
                          <button
                            key={key}
                            className={view === key ? 'selected' : ''}
                            aria-pressed={view === key}
                            onClick={() => setView(String(key))}
                          >
                            {label}
                            <span>{count}</span>
                          </button>
                        ))}
                      </div>
                      <div className="filters">
                        <label className="search">
                          <Icon name="search" size={16} />
                          <input
                            placeholder="Search tasks…"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            aria-label="Search tasks"
                          />
                        </label>
                        <select
                          value={machine}
                          onChange={(e) => {
                            setMachine(e.target.value);
                            setTaskLocation('');
                          }}
                          aria-label="Filter by machine"
                        >
                          <option value="all">All machines</option>
                          {[...new Set(tasks.map((t) => t.machine))].sort().map((m) => (
                            <option key={m}>{m}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="list-caption">
                      <span>
                        {view === 'active'
                          ? 'Open tasks'
                          : view === 'attention'
                            ? 'Ready for your attention'
                            : view === 'finished'
                              ? 'Ended runs & reported completions'
                              : 'All monitored tasks'}
                      </span>
                      <span>
                        {cards.length} {cards.length === 1 ? 'task' : 'tasks'} · latest attention
                        first
                      </span>
                    </div>
                    {snapshot?.tasksTruncated && (
                      <p className="warning">
                        Showing up to 500 tasks. Older tasks remain in the database.
                      </p>
                    )}
                    <GroupedTasks
                      entries={allCards}
                      visible={new Set(cards)}
                      render={({ task: t }) => (
                        <TaskCard
                          key={t.id}
                          task={t}
                          stale={stale}
                          observedAt={observedAt}
                          collector={collectorFor(t)}
                          now={now}
                          timeout={timeout}
                          onOpen={() => setSelected(t.id)}
                          onFollowUp={
                            followUpAction(t, auth) ? (text) => followUp(t, text) : undefined
                          }
                          followUpReason={followUpAction(t, auth)?.reason}
                          canStop={auth.canExecute}
                          canPasteFilePaths={auth.canPasteFilePaths}
                          review={reviewAction(t, auth)}
                          reviewError={reviewError?.taskId === t.id ? reviewError.text : undefined}
                          onReview={() => void applyReview(t)}
                          reviewBusy={reviewBusy}
                        />
                      )}
                    />
                    {list.length === 0 && (
                      <div className="empty-state">
                        <span>
                          <Icon name="grid" size={28} />
                        </span>
                        <h2>
                          {query || taskLocation || machine !== 'all'
                            ? 'No matching tasks'
                            : 'A clear view, ready for work.'}
                        </h2>
                        <p>
                          {query || taskLocation || machine !== 'all'
                            ? 'Try another search, location, or machine filter.'
                            : 'Tasks launched through the collector appear here. Tasks awaiting review stay open for a follow-up.'}
                        </p>
                        <button
                          onClick={() => {
                            if (query || taskLocation || machine !== 'all') {
                              setQuery('');
                              setTaskLocation('');
                              setMachine('all');
                            } else setSection('guide');
                          }}
                        >
                          {query || taskLocation || machine !== 'all'
                            ? 'Clear filters'
                            : 'Open connection guide'}
                          <Icon name="chevron" size={14} />
                        </button>
                      </div>
                    )}
                    <p className="overview-footnote">
                      <Icon name="pulse" size={14} /> Quiet doesn’t mean stuck. Activity,
                      connection, and completion are tracked separately.
                    </p>
                  </>
                </Activity>
                <Activity mode={section === 'sessions' ? 'visible' : 'hidden'}>
                  <Sessions
                    collectors={collectors}
                    canCoordinate={auth.canCoordinate}
                    executionCollectorId={auth.canExecute ? auth.collectorId : undefined}
                    activeTaskIds={tasks
                      .filter(
                        (t) => t.status === 'running' || (t.status === 'needs_input' && !t.endedAt),
                      )
                      .map((t) => t.id)}
                    onResume={
                      auth.canExecute
                        ? (session) =>
                            setLaunch({
                              sessionId: session.id,
                              title: session.title,
                              cwd: session.cwd ?? undefined,
                              model: session.modelSettings?.model ?? undefined,
                              reasoningEffort: session.modelSettings?.reasoningEffort ?? undefined,
                            })
                        : undefined
                    }
                    onTask={(id) => {
                      setSelected(id);
                      setSection('tasks');
                    }}
                  />
                </Activity>
                {section === 'usage' && auth.canViewUsage && (
                  <Usage key={displayClient.connectionScope()} manage={!!auth.canManageUsage} />
                )}
                {section === 'machines' ? (
                  <div className="machine-grid">
                    {auth.canCoordinate && (
                      <CoordinationPanel key={displayClient.connectionScope()} />
                    )}
                    {auth.canManageRemote && (
                      <RemotePanel supported={!!auth.canPairAccounts} onChanged={checkAuth} />
                    )}
                    {auth.remote && (
                      <article className="info-card">
                        <h2>Connected remotely</h2>
                        <p>
                          You are controlling {auth.machine ?? 'this PC'} through the website relay.
                          Keep the PC awake and its service running.
                        </p>
                      </article>
                    )}
                    {collectors.map((c) => (
                      <article className="info-card" key={c.id}>
                        <Icon name="machine" size={28} />
                        <h2>{c.machine}</h2>
                        <span
                          className={`connection ${stale ? 'Waiting for a fresh update' : connection(c, observedAt, timeout)}`}
                        >
                          <span className="dot" />
                          {stale
                            ? 'Waiting for a fresh update'
                            : connection(c, observedAt, timeout)}
                        </span>
                        <dl>
                          <dt>Last heartbeat</dt>
                          <dd>
                            {c.lastHeartbeat
                              ? `${duration(now - Date.parse(c.lastHeartbeat))} ago`
                              : 'Never received'}
                          </dd>
                          <dt>Queued events</dt>
                          <dd>{c.queued}</dd>
                          <dt>Dropped events</dt>
                          <dd>{c.dropped}</dd>
                        </dl>
                        <small>
                          {c.id.startsWith('demo-') ? 'DEMO · simulated machine' : c.id}
                        </small>
                      </article>
                    ))}
                    {collectors.length === 0 && (
                      <p>
                        No collectors have sent a heartbeat. Start the collector daemon on your
                        Codex machine.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="guide" hidden={section !== 'guide'}>
                    <article className="info-card">
                      <span className="step-number">01</span>
                      <h2>Connect a machine</h2>
                      <p>
                        Configure its backend address and unique collector credentials in{' '}
                        <code>.collector.env</code>. Keep this file private.
                      </p>
                      <pre>npm run collector -- daemon</pre>
                    </article>
                    <article className="info-card">
                      <span className="step-number">02</span>
                      <h2>Launch a monitored task</h2>
                      <p>
                        Submit a one-prompt new or resumed Codex exec run here, or launch it from
                        the machine’s terminal.
                      </p>
                      <pre>
                        {
                          'npm run collector -- new --prompt-file task.txt -- --dangerously-bypass-approvals-and-sandbox\n\nnpm run collector -- resume SESSION_ID --prompt-file follow-up.txt -- --dangerously-bypass-approvals-and-sandbox'
                        }
                      </pre>
                    </article>
                    <article className="info-card">
                      <span className="step-number">03</span>
                      <h2>Follow the progress here</h2>
                      <p>
                        Open a task for messages, reported milestones, commands, file changes, and
                        errors. Execution and decisions stay on the Codex machine.
                      </p>
                      <p>
                        Wrapped new and resumed sessions stream live updates. The Sessions page also
                        lists saved CLI, IDE, exec and archived sessions. Viewing stored history
                        never resumes a session. A finished turn still waits for outcome review.
                      </p>
                      <p>
                        See the project README for setup, local reports, privacy controls, and
                        Cloudflare deployment.
                      </p>
                    </article>
                  </div>
                )}
              </main>
              <footer className="page-footer">
                <span>
                  <span className="tiny-brand">⌁</span> codex status
                </span>
                <span>Built for a little more clarity.</span>
                <button
                  onClick={async () => {
                    if (auth.mode === 'cloudflare' && !auth.remote)
                      location.href = '/cdn-cgi/access/logout';
                    else {
                      await api('/api/logout', { method: 'POST' });
                      clearSession();
                      setSetup(true);
                      setAuth({ ...auth, authenticated: false });
                      setSnapshot(null);
                    }
                  }}
                >
                  Sign out
                </button>
              </footer>
            </div>
            {launch && (
              <RunForm
                auth={auth}
                target={launch}
                taskDirectories={tasks
                  .filter(
                    (task) => task.collectorId === auth.collectorId && !!task.workingDirectory,
                  )
                  .sort((a, b) => b.activityAt.localeCompare(a.activityAt))
                  .map((task) => task.workingDirectory!)}
                onClose={() => setLaunch(null)}
                onReplySent={() => {
                  setSection('tasks');
                  setView('active');
                  setSelected(null);
                  setQuery('');
                  setMachine('all');
                  setTaskLocation('');
                  setReplySentAt(Date.now());
                }}
                onTask={(id) => {
                  setSection('tasks');
                  setView('active');
                  setSelected(id);
                }}
              />
            )}
            {selectedTask && (
              <TaskDetail
                task={selectedTask}
                canSummarizeRuns={auth.canSummarizeRuns}
                now={now}
                canCoordinate={auth.canCoordinate && selectedTask.collectorId === auth.collectorId}
                onRename={
                  auth.canRenameSessions
                    ? (name) => {
                        if (connectionRef.current !== connectionVersion) return;
                        setOpenedTask((task) =>
                          task?.id === selectedTask.id ? { ...task, title: name } : task,
                        );
                      }
                    : undefined
                }
                close={() => setSelected(null)}
                onFollowUp={selectedFollowUp ? (text) => followUp(selectedTask, text) : undefined}
                followUpReason={selectedFollowUp?.reason}
                reviewError={reviewError?.taskId === selectedTask.id ? reviewError.text : undefined}
                canStop={auth.canExecute}
                canPasteFilePaths={auth.canPasteFilePaths}
                review={reviewAction(selectedTask, auth)}
                onReview={() => void applyReview(selectedTask)}
                reviewBusy={reviewBusy}
              />
            )}
            {replySentAt > 0 && clock - replySentAt < 6000 && (
              <div className="reply-toast" role="status">
                Reply submitted. Follow its progress here.
              </div>
            )}
          </div>
        </ApiProvider>
      </Activity>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
