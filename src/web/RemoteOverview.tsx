import { Activity, useEffect, useId, useMemo, useRef, useState } from 'react';
import { attention, type Snapshot, type Task } from '../shared/events.js';
import { canRetryTask, followUpAction, isOpenTask, reviewAction } from './task-actions.js';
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
import { DotOverviewCard } from './DotRequests.js';
import { remoteApiClient, localMachineClient, type ApiClient } from './api-client.js';
import { directClient } from './transport.js';
import { localMachineAddresses } from './local-machines.js';
import { Dashboard, type DashboardSection } from './Dashboard.js';
import { DashboardTasks, defaultFilters, type TaskView } from './DashboardTasks.js';
import { Icon, TaskCard, TaskDetail } from './TaskViews.js';
import { RunForm, taskResumeTarget, type ResumeTarget } from './RunForm.js';
import { Usage } from './Usage.js';
import { Sessions } from './Sessions.js';
import { DesktopNotifications } from './DesktopNotifications.js';
import { notificationsEnabled } from './task-notifications.js';
import type { WorkspaceNavigation } from './WorkspaceSwitcher.js';

export function RemoteOverview({
  focusReading,
  onFocusReadingChange,
  navigation,
  machineFilter,
  onMachineFilterChange: setMachineFilter,
}: {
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
  const [filters, setFilters] = useState(defaultFilters);
  const [section, setSection] = useState<DashboardSection>('tasks');
  const previousFilter = useRef(machineFilter);
  useEffect(() => {
    if (previousFilter.current !== machineFilter)
      setFilters((current) => ({ ...current, machine: 'all', location: '' }));
    previousFilter.current = machineFilter;
  }, [machineFilter]);
  const [selected, setSelected] = useState<{ machineId: string; task: Task } | null>(null);
  const [launch, setLaunch] = useState<{ machineId: string; target: ResumeTarget } | null>(null);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<{ key: string; text: string } | null>(null);
  const [notice, setNotice] = useState('');
  const [noticeView, setNoticeView] = useState<TaskView | null>(null);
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
  const allEntries = machines.flatMap((machine) =>
    (machine.snapshot?.tasks ?? []).map((task) => {
      const snapshot = machine.snapshot!;
      const observedAt = Date.parse(snapshot.now);
      const now = observedAt + Date.now() - (machine.receivedAt ?? Date.now());
      const collector = snapshot.collectors.find((item) => item.id === task.collectorId);
      const stale =
        !!error ||
        !!machine.error ||
        !machine.receivedAt ||
        Date.now() - machine.receivedAt > snapshot.heartbeatTimeoutMs;
      return {
        scope: machine.id,
        machineName: machine.name,
        needsAttention:
          !!machine.error ||
          attention(task, stale ? undefined : collector, observedAt, snapshot.heartbeatTimeoutMs),
        machine,
        task,
        collector,
        now,
        stale,
        observedAt,
        timeout: snapshot.heartbeatTimeoutMs,
      };
    }),
  );
  const scopedMachines = machines.filter((m) => machineFilter === 'all' || m.id === machineFilter);
  const workspaceName =
    machineFilter === 'all'
      ? 'All PCs'
      : (machines.find((machine) => machine.id === machineFilter)?.name ?? 'Unavailable PC');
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
  const openEdited = (machine: MachineOverview) =>
    machine.auth?.canEditHistory
      ? (target: ResumeTarget) => {
          if (!clientFor(machine).isAvailable()) return;
          setSelected(null);
          setLaunch({ machineId: machine.id, target });
          refreshAfterAction(machine.id);
        }
      : undefined;
  const controls = (machine: MachineOverview, task: Task) => {
    const ready = clientFor(machine).isAvailable();
    const auth = machine.auth ?? { authenticated: false, mode: 'local' };
    const review = reviewAction(task, auth);
    return {
      canStop: !!auth.canExecute,
      canPasteFilePaths: machine.connection === 'local' && !!auth.canPasteFilePaths,
      onRetry: canRetryTask(task, auth)
        ? (target: ResumeTarget) => {
            setSelected(null);
            setLaunch({ machineId: machine.id, target });
          }
        : undefined,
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

  const executable = scopedMachines.filter((machine) => machine.auth?.canExecute);
  const coordinatable =
    section === 'tasks' ? scopedMachines.filter((machine) => machine.auth?.canCoordinate) : [];
  const newTask = (machine: MachineOverview) => {
    setSelected(null);
    setLaunch({ machineId: machine.id, target: {} });
  };
  const enroll = (machine: MachineOverview) => (
    <ApiProvider
      key={overview!.user.id + clientFor(machine).connectionScope()}
      value={clientFor(machine)}
    >
      <EnrollmentButton machine={machineFilter === 'all' ? machine.name : undefined} />
    </ApiProvider>
  );
  return (
    <Dashboard
      section={section}
      onSection={setSection}
      workspace={{
        value: machineFilter === 'all' ? 'all' : 'remote:' + machineFilter,
        machines,
        navigation,
      }}
      workspaceName={workspaceName}
      taskCount={scopedMachines.reduce(
        (total, machine) => total + (machine.snapshot?.tasks.length ?? 0),
        0,
      )}
      canExecute={executable.length > 0}
      canViewUsage={machines.some((m) => m.auth?.canViewUsage)}
      now={Date.now()}
      feedState={overview && !error ? 'polling' : 'reconnecting'}
      feedLabel={feed}
      focusReading={focusReading}
      onFocusReadingChange={onFocusReadingChange}
      notifications={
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
      }
      updateTargets={scopedMachines.map((machine) => ({
        key: overview!.user.id + ':' + machine.id,
        name: machine.name,
        deviceId: machine.id,
        client: clientFor(machine),
        auth: machine.auth,
        snapshot: machine.snapshot,
        unavailable:
          error ||
          machine.error ||
          (!machine.snapshot || !machine.auth ? 'Checking service…' : undefined),
        onUpdated: () => refreshAfterAction(machine.id),
      }))}
      actions={
        (coordinatable.length > 0 || executable.length > 0) && (
          <>
            {coordinatable.length > 0 &&
              (machineFilter === 'all' ? (
                <MachineChoices label="Manage enrollment" className="browse-button">
                  {coordinatable.map(enroll)}
                </MachineChoices>
              ) : (
                enroll(coordinatable[0])
              ))}
            {executable.length > 0 &&
              (machineFilter === 'all' ? (
                <MachineChoices label="+ New task" className="new-task-button">
                  {executable.map((machine) => (
                    <button
                      key={machine.id}
                      disabled={!clientFor(machine).isAvailable()}
                      onClick={() => newTask(machine)}
                    >
                      New task on {machine.name}
                    </button>
                  ))}
                </MachineChoices>
              ) : (
                <button
                  className="new-task-button"
                  disabled={!clientFor(executable[0]).isAvailable()}
                  onClick={() => newTask(executable[0])}
                >
                  + New task
                </button>
              ))}
          </>
        )
      }
    >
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
                setFilters({ ...defaultFilters, view: noticeView });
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
      {scopedMachines.some((machine) => machine.error) && (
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
      {section === 'machines' && (
        <div className="machine-grid overview-machines" aria-label="PC connections">
          {scopedMachines.map((machine) => (
            <article className="info-card" key={machine.id}>
              <Icon name="machine" size={28} />
              <h2>{machine.name}</h2>
              <small>
                {machine.connection === 'local' ? 'Local connection' : 'Remote connection'}
              </small>
              <span>{error ? 'Connection not verified' : (machine.error ?? 'Online')}</span>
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
          {overview && !scopedMachines.length && <p>No paired PCs in this workspace.</p>}
        </div>
      )}
      <Activity mode={section === 'tasks' ? 'visible' : 'hidden'}>
        {coordinatable.map((machine) => {
          const dot = machine.snapshot?.dot;
          if (
            !dot ||
            (machineFilter === 'all' && filters.machine !== 'all' && filters.machine !== machine.id)
          )
            return null;
          const client = clientFor(machine);
          return (
            <ApiProvider
              key={overview!.user.id + client.connectionScope() + dot.group + dot.project}
              value={client}
            >
              <DotOverviewCard
                summary={dot}
                machine={machine.name}
                stale={!!error || !!machine.error || !machine.online}
                onDecision={() => refreshAfterAction(machine.id)}
              />
            </ApiProvider>
          );
        })}
        <DashboardTasks
          entries={allEntries}
          workspace={machineFilter}
          machines={scopedMachines}
          filters={filters}
          onFilters={setFilters}
          loaded={!!overview}
          truncated={scopedMachines.some((machine) => machine.snapshot?.tasksTruncated)}
          retainHidden
          onGuide={() => setSection('guide')}
          render={({ machine, task, collector, now, stale, observedAt, timeout }) => (
            <div
              className="remote-task"
              key={`${machine.id}:${task.id}`}
              data-machine-id={machine.id}
            >
              <ApiProvider value={clientFor(machine)}>
                <TaskCard
                  task={{ ...task, machine: machine.name }}
                  collector={collector}
                  stale={stale}
                  observedAt={observedAt}
                  now={now}
                  timeout={timeout}
                  connectionType={machine.connection === 'local' ? 'Local' : 'Remote'}
                  connectionWarning={
                    error || machine.error
                      ? `${machine.error ?? 'Connection interrupted'} · Last received ${machine.receivedAt ? new Date(machine.receivedAt).toLocaleTimeString() : 'unknown'}`
                      : undefined
                  }
                  openDisabled={!clientFor(machine).isAvailable()}
                  onOpen={() => void openTask(machine, task.id)}
                  {...controls(machine, task)}
                />
              </ApiProvider>
            </div>
          )}
        />
      </Activity>
      {section === 'usage' &&
        scopedMachines.map((machine) => (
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
            mode={machineFilter === 'all' || machine.id === machineFilter ? 'visible' : 'hidden'}
          >
            <section className="account-sessions" key={machine.id}>
              <h2>{machine.name}</h2>
              <p className="muted">
                {machine.connection === 'local' ? 'Local connection' : 'Remote connection'}
              </p>
              {machine.snapshot && clientFor(machine).isAvailable() ? (
                <ApiProvider value={clientFor(machine)}>
                  <Sessions
                    onEdited={openEdited(machine)}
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
      {selectedMachine && selectedTask && (
        <ApiProvider
          key={`${selectedMachine.id}:${selectedTask.id}`}
          value={clientFor(selectedMachine)}
        >
          <TaskDetail
            onEdited={
              !selectedTask.demo && selectedTask.collectorId === selectedMachine.auth?.collectorId
                ? openEdited(selectedMachine)
                : undefined
            }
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
              setNoticeView(null);
              setNotice(`${launchMachine.name}: Reply submitted. Follow its progress here.`);
              setSection('tasks');
              setFilters((current) => ({ ...current, view: 'active' }));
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
    </Dashboard>
  );
}

function MachineChoices({
  label,
  className,
  children,
}: {
  label: string;
  className: string;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <>
      <button className={className} popoverTarget={id}>
        {label}
      </button>
      <div
        id={id}
        popover="auto"
        className="machine-choices"
        role="group"
        aria-label={label}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button')) event.currentTarget.hidePopover();
        }}
      >
        {children}
      </div>
    </>
  );
}
