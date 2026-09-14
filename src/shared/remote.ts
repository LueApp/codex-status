// The relay is an application transport, never a general-purpose TCP/HTTP proxy.
export const REMOTE_BODY_LIMIT = 256 * 1024;
export const REMOTE_CHUNK = 24 * 1024;
export const REMOTE_FRAME_LIMIT = 400 * 1024;
export const REMOTE_RESPONSE_LIMIT = 32 * 1024 * 1024;
export const remoteCodePattern = /^[a-f0-9]{12}\.[A-Za-z0-9_-]{22}$/;
export function allowedRemoteRequest(method: string, path: string) {
  if (path.length > 8192 || /[\r\n\\#]/.test(path)) return false;
  const pathname = path.split('?')[0];
  if (method === 'GET') {
    if (
      ['/api/auth', '/api/snapshot', '/api/events', '/api/executions', '/api/sessions'].includes(
        pathname,
      )
    )
      return true;
    return /^\/api\/(?:tasks\/[a-f0-9-]{36}(?:\/events)?|sessions\/history\/[a-f0-9-]{36})$/.test(
      pathname,
    );
  }
  return (
    method === 'POST' &&
    [
      '/api/executions',
      '/api/execution-options',
      '/api/directories',
      '/api/session-location',
      '/api/sessions/history',
    ].includes(pathname)
  );
}
export interface RemoteStatus {
  enabled: boolean;
  state: 'disabled' | 'connecting' | 'connected';
  relayUrl?: string;
  code?: string;
  error?: string;
}
