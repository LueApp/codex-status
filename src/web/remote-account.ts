import type { Snapshot } from '../shared/events.js';
import type { RemoteOwner } from '../shared/remote.js';
import type { AuthState } from './transport.js';
import { discoverLocalMachines } from './local-machines.js';

export interface AccountMachine {
  id: string;
  name: string;
  online: boolean;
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
  ) {
    super(message);
  }
}
export async function accountApi<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
      : AbortSignal.timeout(12000),
    headers:
      body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Codex-Status': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // Local dashboards and static-only sites have no account endpoints.
  if (path === '/remote/status' && response.status === 404) return { configured: false } as T;
  const value = await response.json().catch(() => null);
  if (!response.ok)
    throw new AccountError(value?.error ?? 'The request could not be completed.', response.status);
  if (!value) throw new Error('Account sign-in is not configured on this website yet.');
  return value;
}

export interface MachineOverview extends AccountMachine {
  auth?: AuthState;
  authAt?: number;
  snapshot?: Snapshot;
  receivedAt?: number;
  error?: string;
  limited?: boolean;
}
export interface AccountOverview {
  user: RemoteOwner;
  machines: MachineOverview[];
}

export async function loadAccountOverview(
  previous?: AccountOverview,
  signal?: AbortSignal,
  localAddresses: string[] = [],
): Promise<AccountOverview> {
  const account = await accountApi<Account>('/remote/account', undefined, signal);
  if (!account.user) throw new AccountError('Sign in to your account to see your PCs.', 401);
  const previousMachines = previous?.user.id === account.user.id ? previous.machines : [];
  const locals = await discoverLocalMachines(account, localAddresses, signal);
  const machines = await Promise.all(
    account.machines.map(async (machine): Promise<MachineOverview> => {
      const old = previousMachines.find((item) => item.id === machine.id);
      const retained = {
        snapshot: old?.snapshot,
        receivedAt: old?.receivedAt,
        auth: old?.auth,
        authAt: old?.authAt,
      };
      const local = locals.get(machine.id);
      if (local) {
        try {
          const snapshot = await local.client.api<Snapshot>('/api/snapshot', { signal });
          return {
            ...machine,
            online: true,
            connection: 'local',
            localAddress: local.address,
            snapshot,
            auth: local.auth,
            authAt: Date.now(),
            receivedAt: Date.now(),
          };
        } catch {
          signal?.throwIfAborted();
          // Only future operations use the relay after a failed local read.
          // Submitted writes are never replayed on another transport.
        }
      }
      const remote = { ...machine, connection: 'remote' as const, localAddress: undefined };
      if (!machine.online) return { ...remote, ...retained, error: 'Offline' };
      try {
        const cachedAuth =
          old?.auth?.remote && old.connection !== 'local' && (old.authAt ?? 0) > Date.now() - 60000;
        const [snapshot, auth] = await Promise.all([
          accountApi<Snapshot>(`/remote/machines/${machine.id}/api/snapshot`, undefined, signal),
          cachedAuth
            ? Promise.resolve(old.auth!)
            : accountApi<AuthState>(`/remote/machines/${machine.id}/api/auth`, undefined, signal),
        ]);
        if (!auth.authenticated || !auth.remote)
          throw new AccountError('Machine authentication required.', 403);
        return {
          ...remote,
          snapshot,
          auth: { ...auth, machine: machine.name },
          authAt: cachedAuth ? old.authAt : Date.now(),
          receivedAt: Date.now(),
        };
      } catch (cause) {
        if (cause instanceof AccountError && cause.status === 401) throw cause;
        // Do not retain histories after access is denied or a machine is revoked.
        if (cause instanceof AccountError && [403, 404].includes(cause.status))
          return { ...remote, error: 'Access unavailable' };
        const limited = cause instanceof AccountError && cause.status === 429;
        return {
          ...remote,
          ...retained,
          error: limited ? 'Update limit reached' : 'Connection interrupted',
          limited,
        };
      }
    }),
  );
  return { user: account.user, machines };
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
