import { allowedRemoteRequest, REMOTE_BODY_LIMIT } from '../src/shared/remote.js';
import {
  assertConfigured,
  assertOrigin,
  blocked,
  body,
  bodyText,
  configured,
  cookie,
  csrf,
  field,
  hash,
  HttpError,
  RelayLimit,
  json,
  limit,
  ownedDevice,
  rate,
  requireUser,
  renewAccountSession,
  session,
  type Device,
  type Env,
} from './common.js';
import { cleanup } from './cleanup.js';
import { enrollment } from './enrollment.js';
import { oauth } from './oauth.js';
import { createPreview, closePreview, servePreview } from './preview.js';
import { isPreviewHost, previewDomain } from './preview-common.js';
export { MachineRelay } from './machine.js';

// Keep the old class export/migration so an upgrade retires existing connections.
// Legacy shared-key registration and permanent-code login are never routed here.
export class RemoteRelay implements DurableObject {
  constructor(ctx: DurableObjectState) {
    for (const s of ctx.getWebSockets()) s.close(1008, 'Re-pair this PC with an account');
  }
  fetch() {
    return json({ error: 'Account pairing is required' }, 410);
  }
  webSocketMessage(socket: WebSocket) {
    socket.close(1008, 'Account pairing is required');
  }
}

export default {
  async scheduled(event, env) {
    await cleanup(env.ACCOUNT_DB, event.scheduledTime);
  },
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url),
      path = url.pathname;
    if (isPreviewHost(url, env)) return servePreview(req, env);
    if (!path.startsWith('/remote/') && !path.startsWith('/auth/') && !path.startsWith('/api/'))
      return env.ASSETS.fetch(req);
    try {
      assertOrigin(req, env);
      if (path === '/remote/status' && req.method === 'GET') {
        let ready = configured(env);
        if (ready)
          try {
            await env.ACCOUNT_DB.prepare('SELECT id FROM users LIMIT 1').first();
          } catch {
            ready = false;
          }
        return json({ configured: ready, accountPairing: true, previews: !!previewDomain(env) });
      }
      assertConfigured(env);
      if (req.method === 'GET' && ['/auth/github/start', '/auth/github/callback'].includes(path))
        return await oauth(req, env);
      if (req.method === 'POST' && path.startsWith('/remote/enrollment/'))
        return await enrollment(req, env);
      if (req.method === 'POST' && path === '/remote/device/revoke') {
        const input = await body(req),
          id = field(input.id, /^[a-f0-9]{32}$/);
        const secret = field(
          (req.headers.get('Authorization') ?? '').replace(/^Bearer /, ''),
          /^[a-f0-9]{64}$/,
        );
        const device = await env.ACCOUNT_DB.prepare(
          'SELECT * FROM devices WHERE id=? AND agent_hash=?',
        )
          .bind(id, await hash(secret))
          .first<Device>();
        if (!device) throw new HttpError(401, 'Machine authentication required');
        await revoke(env, device);
        return json({ ok: true });
      }
      const agent = /^\/remote\/machines\/([a-f0-9]{32})\/agent$/.exec(path);
      if (
        agent &&
        req.method === 'GET' &&
        req.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      ) {
        await rate(env, `agent:${req.headers.get('CF-Connecting-IP') ?? 'unknown'}`, 30);
        const device = await env.ACCOUNT_DB.prepare(
          'SELECT * FROM devices WHERE id=? AND revoked_at IS NULL',
        )
          .bind(agent[1])
          .first<Device>();
        if (!device || blocked(env, device.owner_id))
          throw new HttpError(401, 'Machine is unavailable or revoked');
        return env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(device.id)).fetch(
          'https://relay/internal/agent',
          { headers: { Upgrade: 'websocket' } },
        );
      }
      if (req.method === 'POST') csrf(req, env);
      if (path === '/remote/account' && req.method === 'GET') {
        const user = await session(req, env);
        if (!user) return json({ user: null, machines: [], configured: true });
        await rate(env, `account:${user.id}`, 60);
        const rows = await env.ACCOUNT_DB.prepare(
          'SELECT id,name,created_at FROM devices WHERE owner_id=? AND revoked_at IS NULL ORDER BY created_at',
        )
          .bind(user.id)
          .all<{ id: string; name: string; created_at: number }>();
        const machines = await Promise.all(
          rows.results.map(async (d) => {
            try {
              const response = await env.MACHINE_RELAY.get(
                env.MACHINE_RELAY.idFromName(d.id),
              ).fetch('https://relay/internal/status', {
                signal: AbortSignal.any([req.signal, AbortSignal.timeout(2500)]),
              });
              if (response.ok) return { ...d, ...((await response.json()) as object) };
            } catch {
              req.signal.throwIfAborted();
            }
            return { ...d, online: false, statusUnknown: true };
          }),
        );
        return renewAccountSession(
          req,
          env,
          user,
          json({
            user: { id: user.id, login: user.login },
            machines,
            configured: true,
            maxMachines: limit(env.MAX_MACHINES_PER_USER, 3, 100),
          }),
        );
      }
      const user = await requireUser(req, env);
      const openPreview = /^\/remote\/machines\/([a-f0-9]{32})\/previews$/.exec(path);
      if (openPreview && req.method === 'POST')
        return await createPreview(req, env, openPreview[1]);
      const removePreview = /^\/remote\/previews\/([a-f0-9]{32})\/close$/.exec(path);
      if (removePreview && req.method === 'POST')
        return await closePreview(req, env, removePreview[1]);
      if (path === '/auth/logout' && req.method === 'POST') {
        await env.ACCOUNT_DB.prepare('DELETE FROM sessions WHERE hash=?')
          .bind(user.sessionHash)
          .run();
        return json({ ok: true }, 200, { 'Set-Cookie': cookie(env, 'account', '', 0) });
      }
      const rename = /^\/remote\/machines\/([a-f0-9]{32})\/rename$/.exec(path);
      if (rename && req.method === 'POST') {
        await rate(env, `account:${user.id}`, 60);
        await ownedDevice(env, rename[1], user);
        const input = await body(req);
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name || name.length > 100 || /[\x00-\x1f\x7f-\x9f]/.test(name))
          throw new HttpError(
            400,
            'Enter a PC name of 1–100 characters without control characters.',
          );
        const fresh = await requireUser(req, env);
        if (fresh.id !== user.id) throw new HttpError(401, 'Account changed');
        const device = await env.ACCOUNT_DB.prepare(
          'UPDATE devices SET name=? WHERE id=? AND owner_id=? AND revoked_at IS NULL RETURNING id,name',
        )
          .bind(name, rename[1], fresh.id)
          .first<{ id: string; name: string }>();
        if (!device)
          throw new HttpError(404, 'Machine is unavailable or does not belong to your account.');
        return renewAccountSession(req, env, fresh, json(device));
      }
      const remove = /^\/remote\/machines\/([a-f0-9]{32})\/revoke$/.exec(path);
      if (remove && req.method === 'POST') {
        await revoke(env, await ownedDevice(env, remove[1], user));
        return json({ ok: true });
      }
      const control = /^\/remote\/machines\/([a-f0-9]{32})(\/api\/.*)$/.exec(path);
      if (control) {
        const isUpload = /^\/api\/uploads(?:$|\/[a-f0-9-]{36}\/(?:chunk|finish|cancel)$)/.test(
          control[2],
        );
        await rate(env, `${isUpload ? 'uploads' : 'requests'}:${user.id}`, isUpload ? 1200 : 120);
        const device = await ownedDevice(env, control[1], user);
        const apiPath = control[2] + url.search;
        if (!allowedRemoteRequest(req.method, apiPath) || control[2] === '/api/events')
          throw new HttpError(403, 'Operation unavailable through remote control');
        await rate(env, `daily-requests:${user.id}`, 10000, 86400000);
        await rate(
          env,
          'daily-requests-global',
          limit(env.DAILY_RELAY_REQUESTS, 50000),
          86400000,
          'relay',
        );
        const text = req.method === 'POST' ? await bodyText(req, REMOTE_BODY_LIMIT) : undefined;
        // Recheck after awaiting a body: sign-out, expiry or revocation must win.
        const fresh = await requireUser(req, env);
        if (fresh.id !== user.id) throw new HttpError(401, 'Account changed');
        await ownedDevice(env, device.id, fresh);
        const response = await env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(device.id)).fetch(
          new Request('https://relay/internal/request', {
            method: 'POST',
            signal: req.signal,
            body: JSON.stringify({ method: req.method, path: apiPath, body: text }),
          }),
        );
        if (control[2] === '/api/auth' && response.ok)
          return renewAccountSession(
            req,
            env,
            fresh,
            json({ ...((await response.json()) as object), machine: device.name }),
          );
        return renewAccountSession(req, env, fresh, response);
      }
      if (['/remote/register', '/remote/pair', '/remote/agent'].includes(path))
        throw new HttpError(
          410,
          'Upgrade the PC service and pair it with your account. Old connection codes are retired.',
        );
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof RelayLimit) return e.response();
      return json(
        {
          error:
            e instanceof HttpError
              ? e.message
              : 'Request could not be completed. Check the website configuration and try again.',
        },
        e instanceof HttpError ? e.status : 500,
      );
    }
  },
} satisfies ExportedHandler<Env>;

async function revoke(env: Env, device: Device) {
  await env.ACCOUNT_DB.prepare('UPDATE devices SET revoked_at=? WHERE id=?')
    .bind(Date.now(), device.id)
    .run();
  const response = await env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(device.id)).fetch(
    'https://relay/internal/revoke',
    { method: 'POST' },
  );
  if (!response.ok)
    throw new HttpError(503, 'Access is revoked. The PC connection is still being closed.');
}
