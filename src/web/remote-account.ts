import {
  hasActiveExecution,
  mergeSnapshot,
  snapshotPath,
  type Snapshot,
  type SnapshotUpdate,
} from '../shared/events.js';
import type { LimitScope, RemoteOwner } from '../shared/remote.js';
import type { AuthState } from './transport.js';
import { remoteReadTimeoutMs } from './api-client.js';
import { discoverLocalMachines, type LocalMachine } from './local-machines.js';

export interface AccountMachine {
  id: string;
  name: string;
  online: boolean;
  statusUnknown?: boolean;
  bytesUsed?: number;
  bytesLimit?: number;
  connection?: 'local' | 'remote';
  localAddress?: string;
}
export interface Account {
  configured: boolean;
  user: RemoteOwner | null;
  machines: AccountMachine[];
  maxMachines?: number;
}
export class AccountError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly limit?: UpdateLimit,
  ) {
    super(message);
  }
}
export async function accountApi<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(
    body === undefined && path.startsWith('/remote/machines/') ? remoteReadTimeoutMs : 12000,
  );
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers:
      body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Codex-Status': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // Local dashboards and static-only sites have no account endpoints.
  if (path === '/remote/status' && response.status === 404) return { configured: false } as T;
  const value = await response.json().catch(() => null);
  if (!response.ok) {
    const limit = response.status === 429 ? updateLimit(response, value) : undefined;
    throw new AccountError(
      value?.error ?? 'The request could not be completed.',
      response.status,
      limit,
    );
  }
  if (!value) throw new Error('Account sign-in is not configured on this website yet.');
  return value;
}

export interface UpdateLimit {
  scope: LimitScope;
  retryAt: number;
  message: string;
}
export function updateLimit(
  response: Response,
  body?: { scope?: LimitScope; error?: string },
): UpdateLimit {
  const wait = Number(response.headers.get('Retry-After'));
  return {
    scope: body?.scope === 'relay' || body?.scope === 'account' ? body.scope : 'machine',
    retryAt: Date.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(wait, 86400) : 60) * 1000,
    message: body?.error ?? 'Update limit reached.',
  };
}
export function limitMessage(limit: UpdateLimit) {
  return limit.message + ' Retrying at ' + new Date(limit.retryAt).toLocaleTimeString() + '.';
}
export interface MachineOverview extends AccountMachine {
  auth?: AuthState;
  authAt?: number;
  snapshot?: Snapshot;
  receivedAt?: number;
  error?: string;
  limit?: UpdateLimit;
}
export interface AccountOverview {
  user: RemoteOwner;
  machines: MachineOverview[];
  relayLimit?: UpdateLimit;
}
export async function loadAccountRoster(signal?: AbortSignal, addresses: string[] = []) {
  const account = await accountApi<Account>('/remote/account', undefined, signal);
  if (!account.user) throw new AccountError('Sign in to your account to see your PCs.', 401);
  const locals = await discoverLocalMachines(account, addresses, signal);
  return { user: account.user, machines: account.machines, locals };
}
export async function readMachine(
  machine: AccountMachine,
  old?: MachineOverview,
  local?: LocalMachine,
  signal?: AbortSignal,
  relayLimit?: UpdateLimit,
): Promise<MachineOverview> {
  const previous = old?.snapshot;
  const path = snapshotPath(previous);
  if (local) {
    try {
      const data = await local.client.api<SnapshotUpdate>(path, { signal });
      return {
        ...machine,
        online: true,
        connection: 'local',
        localAddress: local.address,
        snapshot: mergeSnapshot(data, previous),
        auth: local.auth,
        authAt: Date.now(),
        receivedAt: Date.now(),
      };
    } catch {
      signal?.throwIfAborted();
      // Only this idempotent read can fall back to the relay.
    }
  }
  const remote: MachineOverview = { ...machine, connection: 'remote', localAddress: undefined };
  const retained = {
    snapshot: previous,
    receivedAt: old?.receivedAt,
    auth: old?.connection === 'remote' ? old.auth : undefined,
    authAt: old?.authAt,
  };
  if (!machine.online)
    return {
      ...remote,
      ...retained,
      error: machine.statusUnknown ? 'Connection not verified' : 'Offline',
    };
  const limit =
    old?.limit && old.limit.retryAt > (relayLimit?.retryAt ?? 0) ? old.limit : relayLimit;
  if (limit && limit.retryAt > Date.now())
    return { ...remote, ...retained, error: limitMessage(limit), limit };
  try {
    const url = '/remote/machines/' + machine.id;
    const cachedAuth = retained.auth?.remote && (retained.authAt ?? 0) > Date.now() - 120000;
    const [data, auth] = await Promise.all([
      accountApi<SnapshotUpdate>(url + path, undefined, signal),
      cachedAuth
        ? Promise.resolve(retained.auth!)
        : accountApi<AuthState>(url + '/api/auth', undefined, signal),
    ]);
    if (!auth.authenticated || !auth.remote)
      throw new AccountError('Machine authentication required.', 403);
    return {
      ...remote,
      snapshot: mergeSnapshot(data, previous),
      auth: { ...auth, machine: machine.name },
      authAt: cachedAuth ? retained.authAt : Date.now(),
      receivedAt: Date.now(),
    };
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof AccountError) {
      if (cause.status === 401) throw cause;
      if ([403, 404].includes(cause.status)) return { ...remote, error: 'Access unavailable' };
      if (cause.limit)
        return { ...remote, ...retained, error: limitMessage(cause.limit), limit: cause.limit };
    }
    return { ...remote, ...retained, error: 'Online · Updates delayed' };
  }
}

export function machinePollDelay(
  machine: MachineOverview,
  remoteCount: number,
  followingActionUntil = 0,
) {
  if (machine.limit) return Math.max(1000, machine.limit.retryAt - Date.now());
  if (followingActionUntil > Date.now()) return 3000;
  const idle = machine.snapshot && !machine.snapshot.tasks.some(hasActiveExecution);
  const interval =
    machine.connection === 'local' ? 5000 : 10000 * Math.max(1, Math.min(3, remoteCount));
  return idle && !machine.error ? Math.max(15000, interval) : interval;
}

const overviewKey = 'codex-status-account-overview';
export function accountOverviewSelected() {
  try {
    return sessionStorage.getItem(overviewKey) === '1';
  } catch {
    return false;
  }
}
export function selectAccountOverview(selected: boolean) {
  try {
    if (selected) sessionStorage.setItem(overviewKey, '1');
    else sessionStorage.removeItem(overviewKey);
  } catch {
    /* Storage is optional. */
  }
}
