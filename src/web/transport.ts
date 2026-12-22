import {
  hasActiveExecution,
  mergeSnapshot,
  snapshotPath,
  type Snapshot,
  type SnapshotUpdate,
} from '../shared/events.js';
import { serviceOrigin } from '../shared/connection.js';
import { sessionRenewalHeader } from '../shared/session.js';
import {
  directApiClient,
  remoteApiClient,
  remoteReadTimeoutMs,
  type ApiClient,
} from './api-client.js';
import type { AccountMachineIdentity } from '../shared/remote.js';
const activeTargetKey = 'codex-status-active-target';
const sessionKey = (origin: string) => `codex-status-session:${origin}`;
let base = typeof location === 'undefined' ? 'http://localhost' : location.origin,
  token = '';
const tokens = new Map<string, string>();
const remoteDevices = new Map<string, string>();
try {
  const savedTarget = sessionStorage.getItem(activeTargetKey);
  if (savedTarget) base = serviceOrigin(savedTarget);
  token = sessionStorage.getItem(sessionKey(base)) ?? '';
  if (token) tokens.set(base, token);
  const device = sessionStorage.getItem('codex-status-active-device');
  if (device && /^[a-f0-9]{32}$/.test(device)) remoteDevices.set(location.origin, device);
} catch {
  /* Storage is optional. */
}
export function clearRemoteBinding() {
  remoteDevices.delete(base);
  try {
    sessionStorage.removeItem('codex-status-active-device');
  } catch {
    /* Optional. */
  }
}
export function selectRemoteMachine(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid machine');
  setTarget(location.origin);
  clearSession();
  remoteDevices.set(base, id);
  try {
    sessionStorage.setItem('codex-status-active-device', id);
  } catch {
    /* Optional. */
  }
}
export const target = () => base;
export const selectedRemoteMachine = () => remoteDevices.get(base);
export function directClient(address: string) {
  const origin = serviceOrigin(address);
  return directApiClient(
    origin,
    () => {
      try {
        return tokens.get(origin) ?? sessionStorage.getItem(sessionKey(origin)) ?? '';
      } catch {
        return tokens.get(origin) ?? '';
      }
    },
    (value) => setSessionFor(origin, value),
  );
}
export function setSessionFor(address: string, value: string) {
  const origin = serviceOrigin(address);
  if (value) tokens.set(origin, value);
  else tokens.delete(origin);
  if (base === origin && !remoteDevices.has(base)) token = value;
  try {
    if (value) sessionStorage.setItem(sessionKey(origin), value);
    else sessionStorage.removeItem(sessionKey(origin));
  } catch {
    /* Optional. */
  }
}
export const captureClient = () => {
  const device = remoteDevices.get(base);
  return device ? remoteApiClient(base, device) : directClient(base);
};
export function selectDirectMachine(address: string) {
  setTarget(address);
  clearRemoteBinding();
}
export async function connectDirect(address: string, password = '', signal?: AbortSignal) {
  const client = directClient(address);
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : undefined;
  if (password) {
    const result = await client.api<{ session: string }>('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
      signal: requestSignal,
    });
    // Save credentials for this address without changing the active workspace.
    setSessionFor(address, result.session);
  }
  const auth = await client.api<AuthState>('/api/auth', { signal: requestSignal });
  if (!auth.authenticated) throw new Error('Sign in to this service from Manage connections.');
  signal?.throwIfAborted();
  selectDirectMachine(address);
  rememberConnection(address, auth.machine ?? '');
  return auth;
}
export const canPreview = () => remoteDevices.has(base);
export const openPreview = (url: string) => {
  const device = remoteDevices.get(base);
  if (!device) throw new Error('Connect to the PC through your account to open a remote preview.');
  return remoteApiClient(base, device).openPreview!(url);
};
export const closePreview = (id: string) => {
  const device = remoteDevices.get(base);
  if (!device) throw new Error('Connect to your account to close the preview.');
  return remoteApiClient(base, device).closePreview!(id);
};
export const isLocalConnection = () =>
  !remoteDevices.has(base) && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname);
export const connectionScope = () =>
  remoteDevices.has(base) ? `${base}/remote/${remoteDevices.get(base)}` : base;
export function setTarget(value: string) {
  base = serviceOrigin(value);
  try {
    sessionStorage.setItem(activeTargetKey, base);
    token = tokens.get(base) ?? sessionStorage.getItem(sessionKey(base)) ?? '';
  } catch {
    token = tokens.get(base) ?? '';
  }
}
export function setSession(value: string) {
  token = value;
  tokens.set(base, value);
  try {
    sessionStorage.setItem(sessionKey(base), value);
  } catch {
    /* Storage is optional. */
  }
}
export function clearSession() {
  token = '';
  tokens.delete(base);
  try {
    sessionStorage.removeItem(sessionKey(base));
  } catch {
    /* Storage is optional. */
  }
}
export function rememberConnection(address: string, label = '') {
  try {
    const previous = JSON.parse(localStorage.getItem('codex-status-connections') ?? '[]') as {
      address: string;
      label: string;
    }[];
    localStorage.setItem(
      'codex-status-connections',
      JSON.stringify(
        [
          { address: serviceOrigin(address), label },
          ...previous.filter((v) => v.address !== address),
        ].slice(0, 10),
      ),
    );
  } catch {
    /* Storage is optional. */
  }
}
export function savedConnections(): { address: string; label: string }[] {
  try {
    return JSON.parse(localStorage.getItem('codex-status-connections') ?? '[]').flatMap(
      (v: any) => {
        try {
          return [
            {
              address: serviceOrigin(v.address),
              label: typeof v.label === 'string' ? v.label : '',
            },
          ];
        } catch {
          return [];
        }
      },
    );
  } catch {
    return [];
  }
}
export async function request(path: string, options: RequestInit = {}) {
  const requestBase = base;
  const requestToken = token;
  const headers = new Headers(options.headers);
  const remoteDevice = remoteDevices.get(base);
  if (token && !remoteDevice) headers.set('Authorization', `Bearer ${token}`);
  if (options.method && options.method !== 'GET') headers.set('X-Codex-Status', '1');
  const route = remoteDevice
    ? path === '/api/logout'
      ? '/auth/logout'
      : `/remote/machines/${remoteDevice}${path}`
    : path;
  const response = await fetch(new URL(route, requestBase), {
    ...options,
    headers,
    credentials: base === location.origin ? 'same-origin' : 'omit',
    cache: 'no-store',
    signal:
      options.signal ??
      AbortSignal.timeout(
        remoteDevice && (!options.method || options.method === 'GET') ? remoteReadTimeoutMs : 10000,
      ),
  });
  const renewed = response.headers.get(sessionRenewalHeader);
  if (
    response.ok &&
    renewed &&
    !remoteDevice &&
    !remoteDevices.has(base) &&
    base === requestBase &&
    token === requestToken
  )
    setSession(renewed);
  return response;
}
export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await request(path, options);
  let body: any;
  try {
    body = await response.json();
  } catch {
    throw new Error('This address is not a Codex Status service.');
  }
  if (!response.ok) {
    if (response.status === 401) clearSession();
    throw new Error(body.error ?? 'The request could not be completed.');
  }
  return body;
}
export interface AuthState {
  accountMachine?: AccountMachineIdentity;
  canPreview?: boolean;
  authenticated: boolean;
  mode: string;
  version?: string;
  canExecute?: boolean;
  canViewUsage?: boolean;
  canManageUsage?: boolean;
  canConfigureModels?: boolean;
  canBrowseDirectories?: boolean;
  canSkipGitRepoCheck?: boolean;
  canAttachFiles?: boolean;
  canUploadFiles?: boolean;
  canPasteFilePaths?: boolean;
  canCoordinate?: boolean;
  canRememberRunSettings?: boolean;
  canRenameSessions?: boolean;
  canEditHistory?: boolean;
  canSummarizeRuns?: boolean;
  canReviewTasks?: boolean;
  canManageDelivery?: boolean;
  canManageRemote?: boolean;
  canUpdateService?: boolean;
  canPairAccounts?: boolean;
  remote?: boolean;
  collectorId?: string;
  machine?: string;
}
export function subscribe(
  onEvent: (event: string, data: string) => void,
  onState: (state: string) => void,
  onAuthLost: () => void,
  backgroundUpdates = false,
  client?: ApiClient,
  remote = remoteDevices.has(base),
) {
  const clientRequest = client?.request ?? captureClient().request;
  if (remote)
    return subscribeRemote(onEvent, onState, onAuthLost, backgroundUpdates, clientRequest);
  let stopped = false,
    active: AbortController | null = null,
    lastMessage = Date.now(),
    wakeAfterFlight = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const offline = () => {
    active?.abort();
    onState('reconnecting');
  };
  const watchdog = setInterval(() => {
    if (Date.now() - lastMessage > 45000) active?.abort();
  }, 5000);
  const connect = async () => {
    if (stopped || active) return;
    const controller = new AbortController();
    active = controller;
    lastMessage = Date.now();
    try {
      if (!navigator.onLine) throw new Error('Offline');
      const response = await clientRequest('/api/events', {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (stopped || controller.signal.aborted) return;
      if (response.status === 401) {
        stopped = true;
        onAuthLost();
        return;
      }
      if (!response.ok || !response.body) throw new Error('Stream unavailable');
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let buffer = '';
      while (!stopped && !controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done || stopped || controller.signal.aborted) break;
        lastMessage = Date.now();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 64 * 1024 * 1024) throw new Error('Snapshot too large');
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (data.length) {
            onEvent(event, data.join('\n'));
            onState('live');
          }
        }
      }
    } catch {
      /* Keep the last snapshot while reconnecting. */
    } finally {
      active = null;
      if (!stopped) {
        onState('reconnecting');
        if (wakeAfterFlight) {
          wakeAfterFlight = false;
          void connect();
        } else timer = setTimeout(connect, 2000);
      }
    }
  };
  const wake = () => {
    if (stopped) return;
    clearTimeout(timer);
    if (active) {
      if (Date.now() - lastMessage > 45000) {
        wakeAfterFlight = true;
        active.abort();
      }
    } else void connect();
  };
  const visible = () => {
    if (!document.hidden) wake();
  };
  window.addEventListener('offline', offline);
  window.addEventListener('online', wake);
  window.addEventListener('focus', visible);
  window.addEventListener('pageshow', visible);
  document.addEventListener('visibilitychange', visible);
  void connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    active?.abort();
    clearInterval(watchdog);
    window.removeEventListener('offline', offline);
    window.removeEventListener('online', wake);
    window.removeEventListener('focus', visible);
    window.removeEventListener('pageshow', visible);
    document.removeEventListener('visibilitychange', visible);
  };
}

function subscribeRemote(
  onEvent: (event: string, data: string) => void,
  onState: (state: string) => void,
  onAuthLost: () => void,
  backgroundUpdates: boolean,
  clientRequest: ApiClient['request'],
) {
  let stopped = false,
    active: AbortController | null = null,
    inFlight = false,
    wakeAfterFlight = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  let previous: Snapshot | undefined;
  let retryAt = 0;
  const poll = async () => {
    if (stopped || inFlight) return;
    if (document.hidden && !backgroundUpdates) {
      onState('paused');
      return;
    }
    inFlight = true;
    if (retryAt > Date.now()) {
      inFlight = false;
      timer = setTimeout(poll, retryAt - Date.now());
      return;
    }
    const controller = new AbortController();
    active = controller;
    let nextDelay = 10000;
    try {
      const response = await clientRequest(snapshotPath(previous), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(remoteReadTimeoutMs)]),
      });
      if ([401, 403, 404].includes(response.status)) {
        stopped = true;
        onAuthLost();
        return;
      }
      if (response.status === 429) {
        const wait = Number(response.headers.get('Retry-After'));
        nextDelay = Number.isFinite(wait) && wait > 0 ? Math.min(wait, 86400) * 1000 : 60000;
        retryAt = Date.now() + nextDelay;
        const value = await response.json().catch(() => null);
        if (!stopped && !controller.signal.aborted)
          onState(
            'limited:' +
              (value?.error ?? 'Update limit reached.') +
              ' Retrying at ' +
              new Date(retryAt).toLocaleTimeString() +
              '.',
          );
      } else if (!response.ok) throw new Error();
      else {
        const update: SnapshotUpdate = await response.json();
        if (!stopped && !controller.signal.aborted) {
          previous = mergeSnapshot(update, previous);
          onEvent('snapshot', JSON.stringify(previous));
          const idle = !previous.tasks.some(hasActiveExecution);
          nextDelay = idle ? 15000 : 10000;
          onState(idle ? 'idle' : 'polling');
        }
      }
    } catch {
      if (!stopped && (!document.hidden || backgroundUpdates)) onState('reconnecting');
    } finally {
      inFlight = false;
    }
    if (!stopped && (!document.hidden || backgroundUpdates)) {
      if (wakeAfterFlight) {
        wakeAfterFlight = false;
        void poll();
      } else timer = setTimeout(poll, nextDelay);
    }
  };
  const visibility = () => {
    clearTimeout(timer);
    if (document.hidden && !backgroundUpdates) {
      active?.abort();
      onState('paused');
    } else if (inFlight) wakeAfterFlight = true;
    else void poll();
  };
  document.addEventListener('visibilitychange', visibility);
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    active?.abort();
    document.removeEventListener('visibilitychange', visibility);
  };
}
