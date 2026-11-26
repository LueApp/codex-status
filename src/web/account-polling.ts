import {
  AccountError,
  loadAccountRoster,
  machinePollDelay,
  readMachine,
  type AccountOverview,
  type MachineOverview,
  type UpdateLimit,
} from './remote-account.js';

interface Options {
  selection: string;
  addresses: string[];
  background: boolean;
  followingAction: { current?: { id: string; until: number } };
  current: () => AccountOverview | undefined;
  publish: (overview: AccountOverview) => void;
  unavailable: (error: Error) => void;
  paused: () => void;
  rosterCooldown: { current: number };
}

// Membership and route discovery run independently of each PC's snapshot requests.
export function pollAccount(options: Options) {
  type Roster = Awaited<ReturnType<typeof loadAccountRoster>>;
  type Watch = {
    route: string;
    controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
  };
  let roster: Roster | undefined;
  const watches = new Map<string, Watch>();
  let rosterRequest: AbortController | undefined;
  let rosterTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const visible = () => !document.hidden || options.background;
  function stopWatching(id: string) {
    const watch = watches.get(id);
    watch?.controller.abort();
    clearTimeout(watch?.timer);
    watches.delete(id);
  }
  function cancel() {
    rosterRequest?.abort();
    clearTimeout(rosterTimer);
    for (const id of watches.keys()) stopWatching(id);
  }
  function failed(cause: unknown) {
    cancel();
    roster = undefined;
    options.unavailable(
      cause instanceof Error ? cause : new Error('Account connection interrupted.'),
    );
    if (cause instanceof AccountError && cause.limit)
      options.rosterCooldown.current = cause.limit.retryAt;
    if (!stopped && visible())
      rosterTimer = setTimeout(
        refresh,
        Math.max(5000, options.rosterCooldown.current - Date.now()),
      );
  }
  async function read(id: string, watch: Watch) {
    const signal = watch.controller.signal;
    const machine = roster?.machines.find((m) => m.id === id);
    const before = options.current();
    if (!machine || !before || !roster || signal.aborted) return;
    try {
      const original = before.machines.find((m) => m.id === id);
      const result = await readMachine(
        machine,
        original,
        roster.locals.get(id),
        signal,
        before.relayLimit,
      );
      const latest = options.current();
      if (signal.aborted || !latest || latest.user.id !== before.user.id) return;
      const previous = latest.machines.find((m) => m.id === id);
      if (!previous) return;
      if (
        previous.snapshot !== original?.snapshot &&
        previous.snapshot &&
        result.snapshot &&
        previous.snapshot.revision > result.snapshot.revision
      ) {
        result.snapshot = previous.snapshot;
        result.receivedAt = previous.receivedAt;
      }
      result.name = previous.name;
      const shared = result.limit && result.limit.scope !== 'machine' ? result.limit : undefined;
      let relayLimit = latest.relayLimit;
      if (shared && shared.retryAt > (relayLimit?.retryAt ?? 0)) relayLimit = shared;
      options.publish({
        ...latest,
        relayLimit,
        machines: latest.machines.map((m) => (m.id === id ? result : m)),
      });
      watch.timer = setTimeout(
        () => void read(id, watch),
        machinePollDelay(
          result,
          options.selection === 'all'
            ? roster.machines.filter((m) => m.online && !roster!.locals.has(m.id)).length
            : 1,
          options.followingAction.current?.id === id ? options.followingAction.current.until : 0,
        ),
      );
    } catch (cause) {
      if (!signal.aborted) failed(cause);
    }
  }
  async function refresh() {
    if (stopped || !visible() || (rosterRequest && !rosterRequest.signal.aborted)) return;
    clearTimeout(rosterTimer);
    if (options.rosterCooldown.current > Date.now()) {
      rosterTimer = setTimeout(refresh, options.rosterCooldown.current - Date.now());
      return;
    }
    const request = new AbortController();
    rosterRequest = request;
    try {
      const next = await loadAccountRoster(request.signal, options.addresses);
      if (request.signal.aborted) return;
      const current = options.current();
      const sameOwner = current?.user.id === next.user.id;
      if (!sameOwner) for (const id of watches.keys()) stopWatching(id);
      roster = next;
      const visibleIds = new Set(
        next.machines
          .filter((m) => options.selection === 'all' || options.selection === m.id)
          .map((m) => m.id),
      );
      for (const id of watches.keys()) if (!visibleIds.has(id)) stopWatching(id);
      const start: [string, Watch][] = [];
      const machines = next.machines.map((machine): MachineOverview => {
        const old = sameOwner ? current.machines.find((m) => m.id === machine.id) : undefined;
        const local = next.locals.get(machine.id);
        const route = local?.address ?? (machine.online ? 'remote' : 'offline');
        const view = { ...old, ...machine };
        if (!visibleIds.has(machine.id))
          return {
            ...view,
            online: !!local || machine.online,
            connection: local ? 'local' : 'remote',
            localAddress: local?.address,
            auth: old?.localAddress === local?.address ? old?.auth : undefined,
          };
        if (watches.get(machine.id)?.route !== route) {
          stopWatching(machine.id);
          const watch = { route, controller: new AbortController() };
          watches.set(machine.id, watch);
          start.push([machine.id, watch]);
        }
        if (!local && !machine.online)
          return {
            ...view,
            connection: 'remote',
            localAddress: undefined,
            error: machine.statusUnknown ? 'Connection not verified' : 'Offline',
          };
        if (!local && old && !old.online) return { ...view, error: 'Online · Waiting for update' };
        // Preserve a verified route only until the next completed read verifies a changed one.
        if (old?.connection === 'local' && old.localAddress !== local?.address) {
          return {
            ...view,
            connection: 'remote',
            localAddress: undefined,
            auth: undefined,
            error: 'Checking connection',
          };
        }
        if (local && old?.connection === 'local') view.online = true;
        return view;
      });
      const relayLimit: UpdateLimit | undefined =
        sameOwner && (current.relayLimit?.retryAt ?? 0) > Date.now()
          ? current.relayLimit
          : undefined;
      options.publish({ user: next.user, machines, relayLimit });
      for (const [id, watch] of start) void read(id, watch);
      rosterTimer = setTimeout(refresh, 10000);
    } catch (cause) {
      if (!request.signal.aborted) failed(cause);
    } finally {
      if (rosterRequest === request) rosterRequest = undefined;
    }
  }
  function wake() {
    if (!visible()) {
      cancel();
      options.paused();
    } else void refresh();
  }
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  wake();
  return () => {
    stopped = true;
    cancel();
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
  };
}
