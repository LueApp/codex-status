export interface ApiClient {
  request: (path: string, options?: RequestInit) => Promise<Response>;
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
  connectionScope: () => string;
  isLocalConnection: () => boolean;
  isAvailable: () => boolean;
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
    const signals = [options.signal ?? AbortSignal.timeout(10000), lifetime].filter(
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
  };
}
