import { serviceOrigin } from '../shared/connection.js';
let base = location.origin,
  token = '';
const tokens = new Map<string, string>();
const remoteDevices = new Map<string, string>();
export function clearRemoteBinding() {
  remoteDevices.delete(base);
}
export const target = () => base;
export function setTarget(value: string) {
  base = serviceOrigin(value);
  token = tokens.get(base) ?? '';
}
export function setSession(value: string) {
  token = value;
  tokens.set(base, value);
}
export function clearSession() {
  token = '';
  tokens.delete(base);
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
    return JSON.parse(localStorage.getItem('codex-status-connections') ?? '[]').filter(
      (v: any) => typeof v.address === 'string',
    );
  } catch {
    return [];
  }
}
export async function request(path: string, options: RequestInit = {}) {
  const requestBase = base;
  const headers = new Headers(options.headers);
  const remoteDevice = remoteDevices.get(base);
  if (remoteDevice) headers.set('X-Codex-Remote-Device', remoteDevice);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.method && options.method !== 'GET') headers.set('X-Codex-Status', '1');
  const response = await fetch(new URL(path, base), {
    ...options,
    headers,
    credentials: base === location.origin ? 'same-origin' : 'omit',
    cache: 'no-store',
    signal: options.signal ?? AbortSignal.timeout(10000),
  });
  if (path === '/api/auth' && response.ok) {
    const device = response.headers.get('X-Codex-Remote-Device');
    if (device) remoteDevices.set(requestBase, device);
  }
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
  authenticated: boolean;
  mode: string;
  canExecute?: boolean;
  canConfigureModels?: boolean;
  canBrowseDirectories?: boolean;
  canManageRemote?: boolean;
  remote?: boolean;
  collectorId?: string;
  machine?: string;
}
export function subscribe(
  onEvent: (event: string, data: string) => void,
  onState: (state: string) => void,
  onAuthLost: () => void,
) {
  let stopped = false,
    active: AbortController | null = null,
    lastMessage = Date.now();
  const offline = () => {
    active?.abort();
    onState('reconnecting');
  };
  const watchdog = setInterval(() => {
    if (Date.now() - lastMessage > 45000) active?.abort();
  }, 5000);
  window.addEventListener('offline', offline);
  void (async () => {
    while (!stopped) {
      active = new AbortController();
      lastMessage = Date.now();
      try {
        if (!navigator.onLine) throw new Error('Offline');
        const response = await request('/api/events', {
          headers: { Accept: 'text/event-stream' },
          signal: active.signal,
        });
        if (response.status === 401) {
          onAuthLost();
          break;
        }
        if (!response.ok || !response.body) throw new Error('Stream unavailable');
        const reader = response.body.getReader(),
          decoder = new TextDecoder();
        let buffer = '';
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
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
      }
      if (!stopped) {
        onState('reconnecting');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  })();
  return () => {
    stopped = true;
    active?.abort();
    clearInterval(watchdog);
    window.removeEventListener('offline', offline);
  };
}
