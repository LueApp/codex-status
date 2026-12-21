import { EXECUTION_BODY_LIMIT } from './attachments.js';

// Only dashboard APIs and capability-scoped localhost previews use the relay.
export const REMOTE_BODY_LIMIT = EXECUTION_BODY_LIMIT;
export const REMOTE_CHUNK = 24 * 1024;
export const REMOTE_FRAME_LIMIT = 8 * 1024 * 1024;
export const REMOTE_RESPONSE_LIMIT = 32 * 1024 * 1024;
export const remoteCodePattern = /^[A-Fa-f0-9]{6}-?[A-Fa-f0-9]{6}$/;
export function allowedRemoteRequest(method: string, path: string) {
  if (path.length > 8192 || /[\r\n\\#]/.test(path)) return false;
  const pathname = path.split('?')[0];
  if (method === 'GET') {
    if (
      [
        '/api/coordination',
        '/api/coordination/candidates',
        '/api/auth',
        '/api/health',
        '/api/service-update',
        '/api/snapshot',
        '/api/events',
        '/api/executions',
        '/api/sessions',
        '/api/usage',
      ].includes(pathname)
    )
      return true;
    return /^\/api\/(?:tasks\/[a-f0-9-]{36}(?:\/(?:events|summary))?|sessions\/history\/[a-f0-9-]{36})$/.test(
      pathname,
    );
  }
  return (
    method === 'POST' &&
    (/^\/api\/previews(?:$|\/[a-f0-9]{32}\/(?:close|http|ws|(?:http|ws)\/[a-f0-9]{32}\/(?:read|send|close)))$/.test(
      pathname,
    ) ||
      /^\/api\/uploads\/[a-f0-9-]{36}\/(?:chunk|finish|cancel)$/.test(pathname) ||
      /^\/api\/executions\/[a-f0-9-]{36}\/stop$/.test(pathname) ||
      /^\/api\/executions\/[a-f0-9-]{36}\/(?:steer|answer)$/.test(pathname) ||
      /^\/api\/tasks\/[a-f0-9-]{36}\/(?:review|summary)$/.test(pathname) ||
      [
        '/api/service-update',
        '/api/coordination/enroll',
        '/api/coordination/manage',
        '/api/coordination/dot-decision',
        '/api/coordination/workspace',
        '/api/uploads',
        '/api/executions',
        '/api/execution-options',
        '/api/directories',
        '/api/session-location',
        '/api/response-image',
        '/api/sessions/history',
        '/api/sessions/rename',
        '/api/sessions/exchange',
      ].includes(pathname))
  );
}
export type LimitScope = 'machine' | 'account' | 'relay';
export interface RemoteStatus {
  lastDisconnect?: { at: string; code: number; reason: string };
  connectedAt?: string;
  enabled: boolean;
  state: 'disabled' | 'connecting' | 'connected' | 'revoked';
  relayUrl?: string;
  owner?: RemoteOwner;
  pairing?: {
    id: string;
    code: string;
    expiresAt: number;
    owner?: RemoteOwner;
    status: 'pending' | 'claimed' | 'approved';
  };
  migrationRequired?: boolean;
  error?: string;
}
export interface RemoteOwner {
  id: string;
  login: string;
}
export interface AccountMachineIdentity {
  id: string;
  relayUrl: string;
  ownerId: string;
}
export const expectedMachineHeader = 'X-Codex-Expected-Machine';
