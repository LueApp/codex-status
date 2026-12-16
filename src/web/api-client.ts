import type { PreviewOpened } from '../shared/preview.js';
import { sessionRenewalHeader } from '../shared/session.js';
import { expectedMachineHeader } from '../shared/remote.js';

// The relay gives a PC 30 seconds. Allow time for the browser-to-relay trip and response body.
export const remoteReadTimeoutMs = 40_000;
export interface ApiClient {
  connectionLabel?: string;
  machineName?: string;
  request: (path: string, options?: RequestInit) => Promise<Response>;
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
  connectionScope: () => string;
  isLocalConnection: () => boolean;
  isAvailable: () => boolean;
  canPreview?: () => boolean;
  openPreview?: (url: string) => Promise<PreviewOpened>;
  closePreview?: (id: string) => Promise<void>;
}

export function localMachineClient(
  direct: ApiClient,
  deviceId: string,
  available: () => boolean = () => true,
  lifetime?: AbortSignal,
): ApiClient {
  if (!/^[a-f0-9]{32}$/.test(deviceId)) throw new Error('Invalid machine');
  const request: ApiClient['request'] = async (path, options = {}) => {
    if (!available())
      return Promise.reject(
        new Error('This local PC connection is unavailable. Refresh the workspace.'),
      );
    lifetime?.throwIfAborted();
    const headers = new Headers(options.headers);
    headers.set(expectedMachineHeader, deviceId);
    return direct.request(path, {
      ...options,
      headers,
      signal: AbortSignal.any([
        AbortSignal.timeout(
          path === '/api/usage/widget' || path === '/api/sessions/exchange' ? 30000 : 10000,
        ),
        ...(options.signal ? [options.signal] : []),
        ...(lifetime ? [lifetime] : []),
      ]),
    });
  };
  return {
    ...direct,
    request,
    api: async <T>(path: string, options?: RequestInit): Promise<T> => {
      const response = await request(path, options);
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'The local PC request failed.');
      return value;
    },
    isAvailable: () => available() && !lifetime?.aborted,
    connectionScope: () => `${direct.connectionScope()}/machine/${deviceId}`,
  };
}

export function directApiClient(
  origin: string,
  getToken: () => string,
  saveToken: (token: string) => void,
): ApiClient {
  const base = new URL(origin).origin;
  const request: ApiClient['request'] = async (path, options = {}) => {
    if (!path.startsWith('/api/') || new URL(path, base).pathname !== path.split('?')[0])
      throw new Error('Invalid machine API path');
    const token = getToken();
    const headers = new Headers(options.headers);
    headers.delete('Authorization');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (options.method && options.method !== 'GET') headers.set('X-Codex-Status', '1');
    const response = await fetch(new URL(path, base), {
      ...options,
      headers,
      credentials: base === location.origin ? 'same-origin' : 'omit',
      cache: 'no-store',
      signal: options.signal ?? AbortSignal.timeout(10000),
    });
    const renewed = response.headers.get(sessionRenewalHeader);
    if (response.ok && renewed && getToken() === token) saveToken(renewed);
    return response;
  };
  return {
    request,
    api: async <T>(path: string, options?: RequestInit): Promise<T> => {
      const credential = getToken();
      const response = await request(path, options);
      const value = await response.json().catch(() => null);
      if (!value) throw new Error('This address is not a Codex Status service.');
      if (!response.ok) {
        if (response.status === 401 && getToken() === credential) saveToken('');
        throw new Error(value.error ?? 'The request could not be completed.');
      }
      return value;
    },
    connectionScope: () => base,
    isLocalConnection: () => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname),
    isAvailable: () => true,
  };
}

// A client never consults the tab's selected PC, including after awaits or retries.
export function remoteApiClient(
  origin: string,
  deviceId: string,
  available: () => boolean = () => true,
  lifetime?: AbortSignal,
): ApiClient {
  if (!/^[a-f0-9]{32}$/.test(deviceId)) throw new Error('Invalid machine');
  const base = new URL(origin).origin;
  const request: ApiClient['request'] = async (path, options = {}) => {
    if (!available()) throw new Error('This PC is unavailable. Reconnect before sending.');
    lifetime?.throwIfAborted();
    if (!path.startsWith('/api/') || new URL(path, base).pathname !== path.split('?')[0])
      throw new Error('Invalid machine API path');
    const headers = new Headers(options.headers);
    headers.delete('Authorization');
    if (options.method && options.method !== 'GET') headers.set('X-Codex-Status', '1');
    const timeout = !options.method || options.method === 'GET' ? remoteReadTimeoutMs : 10000;
    const signals = [options.signal ?? AbortSignal.timeout(timeout), lifetime].filter(
      (signal): signal is AbortSignal => !!signal,
    );
    return fetch(`${base}/remote/machines/${deviceId}${path}`, {
      ...options,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.any(signals),
    });
  };
  return {
    request,
    api: async <T>(path: string, options?: RequestInit): Promise<T> => {
      const response = await request(path, options);
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'The request could not be completed.');
      return value;
    },
    connectionScope: () => `${base}/remote/${deviceId}`,
    isLocalConnection: () => false,
    isAvailable: () => available() && !lifetime?.aborted,
    canPreview: () => true,
    openPreview: async (url) => {
      if (!available())
        throw new Error('This PC is unavailable. Reconnect before opening a preview.');
      lifetime?.throwIfAborted();
      const response = await fetch(`${base}/remote/machines/${deviceId}/previews`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Codex-Status': '1' },
        body: JSON.stringify({ url }),
        signal: AbortSignal.any([AbortSignal.timeout(20000), ...(lifetime ? [lifetime] : [])]),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'Preview could not be opened.');
      return value;
    },
    closePreview: async (id) => {
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid preview');
      const response = await fetch(`${base}/remote/previews/${id}/close`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Codex-Status': '1' },
        body: '{}',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok && ![404, 410].includes(response.status))
        throw new Error((await response.json()).error ?? 'Preview could not be closed.');
    },
  };
}
