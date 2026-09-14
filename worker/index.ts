import {
  allowedRemoteRequest,
  remoteCodePattern,
  REMOTE_BODY_LIMIT,
  REMOTE_CHUNK,
  REMOTE_FRAME_LIMIT,
  REMOTE_RESPONSE_LIMIT,
} from '../src/shared/remote.js';

interface Env {
  REMOTE_RELAY: DurableObjectNamespace;
  ASSETS: Fetcher;
  RELAY_ENROLLMENT_KEY?: string;
}
interface Device {
  id: string;
  name: string;
  agentHash: string;
  codeHash: string;
}
interface Grant {
  device: string;
  expires: number;
}
interface Pending {
  grant: string;
  expiry: ReturnType<typeof setTimeout>;
  socket: WebSocket;
  resolve: (r: Response) => void;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  timer: ReturnType<typeof setTimeout>;
  started: boolean;
  cancelled: boolean;
  credit: boolean;
  seq: number;
  bytes: number;
  streaming: boolean;
  cleanup: () => void;
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    },
  });
async function hash(value: string) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}
function random() {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}
function cookieName(req: Request) {
  return new URL(req.url).protocol === 'https:' ? '__Host-codex_remote' : 'codex_remote_dev';
}
function cookie(req: Request, value: string, maxAge = 43200) {
  return `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${new URL(req.url).protocol === 'https:' ? '; Secure' : ''}`;
}
async function boundedBody(req: Request) {
  if (!req.body) return '';
  const reader = req.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > REMOTE_BODY_LIMIT) {
      await reader.cancel();
      throw new Error('Request too large');
    }
    parts.push(value);
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(joined);
}

export default {
  async fetch(req: Request, env: Env) {
    const path = new URL(req.url).pathname;
    if (path.startsWith('/remote/') || path.startsWith('/api/'))
      return env.REMOTE_RELAY.get(env.REMOTE_RELAY.idFromName('personal-relay')).fetch(req);
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;

export class RemoteRelay implements DurableObject {
  private devices = new Map<string, Device>();
  private grants = new Map<string, Grant>();
  private pending = new Map<string, Pending>();
  private attempts = new Map<string, { count: number; reset: number }>();
  private authTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    ctx.blockConcurrencyWhile(async () => {
      const devices = await ctx.storage.list<Device>({ prefix: 'device:' });
      for (const d of devices.values()) this.devices.set(d.id, d);
      const grants = await ctx.storage.list<Grant>({ prefix: 'grant:' });
      for (const [key, grant] of grants) this.grants.set(key.slice(6), grant);
      await this.prune();
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  private async prune() {
    for (const [id, grant] of this.grants)
      if (grant.expires < Date.now()) {
        this.grants.delete(id);
        await this.ctx.storage.delete(`grant:${id}`);
      }
  }
  private limited(key: string, limit: number) {
    const now = Date.now();
    for (const [k, v] of this.attempts) if (v.reset < now) this.attempts.delete(k);
    if (!this.attempts.has(key) && this.attempts.size >= 2000) return true;
    const item = this.attempts.get(key) ?? { count: 0, reset: now + 60000 };
    this.attempts.set(key, item);
    return ++item.count > limit;
  }
  private socket(device: string) {
    return this.ctx
      .getWebSockets()
      .find((s) => s.readyState === 1 && s.deserializeAttachment()?.device === device);
  }
  private send(socket: WebSocket, message: unknown) {
    socket.send(JSON.stringify(message));
  }
  private async session(req: Request) {
    const raw = req.headers
      .get('Cookie')
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${cookieName(req)}=`))
      ?.split('=')[1];
    if (!raw || !/^[a-f0-9]{64}$/.test(raw)) return null;
    const id = await hash(raw),
      grant = this.grants.get(id);
    return grant && grant.expires > Date.now() && this.devices.has(grant.device)
      ? { ...grant, id }
      : null;
  }
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url),
      path = url.pathname;
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin)
      return json({ error: 'Website origin is not authorized' }, 403);
    if (
      req.method === 'POST' &&
      path !== '/remote/register' &&
      path !== '/remote/revoke' &&
      (origin !== url.origin || req.headers.get('X-Codex-Status') !== '1')
    )
      return json({ error: 'Explicit same-origin application request required' }, 403);
    try {
      if (path === '/remote/status' && req.method === 'GET') {
        const grant = await this.session(req);
        return json({
          configured: (this.env.RELAY_ENROLLMENT_KEY?.length ?? 0) >= 32,
          paired: !!grant,
          online: !!grant && !!this.socket(grant.device),
        });
      }
      if (path === '/remote/register' && req.method === 'POST') {
        if (!this.env.RELAY_ENROLLMENT_KEY || this.env.RELAY_ENROLLMENT_KEY.length < 32)
          return json(
            { error: 'The website owner must configure the relay enrollment key first' },
            503,
          );
        const bearer = req.headers.get('Authorization') ?? '';
        if ((await hash(bearer)) !== (await hash(`Bearer ${this.env.RELAY_ENROLLMENT_KEY}`)))
          return json({ error: 'Enrollment key is incorrect' }, 401);
        const d = JSON.parse(await boundedBody(req)) as Device;
        if (
          !/^[a-f0-9]{12}$/.test(d.id) ||
          typeof d.name !== 'string' ||
          d.name.length > 100 ||
          !/^[a-f0-9]{64}$/.test(d.agentHash) ||
          !/^[a-f0-9]{64}$/.test(d.codeHash)
        )
          return json({ error: 'Invalid device registration' }, 400);
        if (this.devices.has(d.id) || this.devices.size >= 64)
          return json({ error: 'Device limit or registration conflict' }, 409);
        const device = { id: d.id, name: d.name, agentHash: d.agentHash, codeHash: d.codeHash };
        await this.ctx.storage.put(`device:${d.id}`, device);
        this.devices.set(d.id, device);
        return json({ ok: true });
      }
      if (path === '/remote/pair' && req.method === 'POST') {
        if (this.limited(`pair:${req.headers.get('CF-Connecting-IP') ?? 'local'}`, 12))
          return json({ error: 'Too many attempts. Try again in one minute.' }, 429);
        const { code } = JSON.parse(await boundedBody(req));
        if (typeof code !== 'string' || !remoteCodePattern.test(code))
          return json({ error: 'Enter the full connection code from your PC' }, 400);
        const device = this.devices.get(code.split('.')[0]);
        if (!device || device.codeHash !== (await hash(code)))
          return json({ error: 'Connection code is incorrect or was disabled' }, 401);
        await this.prune();
        if (this.devices.get(device.id) !== device)
          return json({ error: 'Connection code was disabled' }, 401);
        if (this.grants.size >= 128)
          return json(
            {
              error:
                'Too many connected browsers. Sign out an existing browser or try after its session expires.',
            },
            429,
          );
        const value = random(),
          id = await hash(value),
          grant = { device: device.id, expires: Date.now() + 43200000 };
        await this.ctx.storage.put(`grant:${id}`, grant);
        this.grants.set(id, grant);
        return json({ machine: device.name, online: !!this.socket(device.id) }, 200, {
          'Set-Cookie': cookie(req, value),
        });
      }
      if (path === '/remote/revoke' && req.method === 'POST') {
        const { id } = JSON.parse(await boundedBody(req)),
          d = this.devices.get(id);
        if (
          !d ||
          d.agentHash !==
            (await hash((req.headers.get('Authorization') ?? '').replace(/^Bearer /, '')))
        )
          return json({ error: 'Device authentication required' }, 401);
        this.devices.delete(id);
        await this.ctx.storage.delete(`device:${id}`);
        for (const [key, grant] of this.grants)
          if (grant.device === id) {
            this.grants.delete(key);
            await this.ctx.storage.delete(`grant:${key}`);
          }
        const socket = this.socket(id);
        if (socket) {
          this.failSocket(socket);
          socket.close(1000, 'Remote control disabled');
        }
        return json({ ok: true });
      }
      if (
        path === '/remote/agent' &&
        req.method === 'GET' &&
        req.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      ) {
        if (
          this.limited(`socket:${req.headers.get('CF-Connecting-IP') ?? 'local'}`, 30) ||
          this.ctx.getWebSockets().filter((s) => !s.deserializeAttachment()?.device).length >= 4
        )
          return json({ error: 'Try again later' }, 429);
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        this.authTimers.set(
          pair[1],
          setTimeout(() => {
            pair[1].close(1008, 'Authentication required');
            this.authTimers.delete(pair[1]);
          }, 10000),
        );
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (path.startsWith('/api/')) {
        const grant = await this.session(req);
        if (!grant) return json({ error: 'Enter your PC connection code to connect' }, 401);
        const selectedDevice = req.headers.get('X-Codex-Remote-Device');
        if (selectedDevice && selectedDevice !== grant.device)
          return json(
            {
              error:
                'Another tab changed the connected PC. Reconnect from the homepage before continuing.',
            },
            401,
          );
        if (path === '/api/logout' && req.method === 'POST') {
          this.grants.delete(grant.id);
          await this.ctx.storage.delete(`grant:${grant.id}`);
          this.cancelGrant(grant.id);
          return json({ ok: true }, 200, { 'Set-Cookie': cookie(req, '', 0) });
        }
        if (!allowedRemoteRequest(req.method, path + url.search))
          return json({ error: 'This operation is unavailable through remote control' }, 403);
        const socket = this.socket(grant.device);
        if (!socket)
          return json(
            { error: 'Your PC is offline. Keep it awake with Codex Status running, then retry.' },
            503,
          );
        const body = req.method === 'POST' ? await boundedBody(req) : undefined;
        // Body upload may yield long enough for logout, expiry, or PC revocation.
        if (
          !this.grants.has(grant.id) ||
          grant.expires <= Date.now() ||
          !this.devices.has(grant.device)
        )
          return json({ error: 'Remote session ended' }, 401);
        if (this.socket(grant.device) !== socket)
          return json({ error: 'PC connection changed. Check task status before retrying.' }, 503);
        if (
          this.pending.size >= 128 ||
          [...this.pending.values()].filter((p) => p.socket === socket).length >= 16
        )
          return json(
            { error: 'Too many requests for this PC. Close unused dashboard tabs and retry.' },
            429,
          );
        return this.forward(req, socket, path + url.search, grant, body);
      }
      return json({ error: 'Not found' }, 404);
    } catch {
      return json({ error: 'Invalid relay request' }, 400);
    }
  }
  private forward(
    req: Request,
    socket: WebSocket,
    path: string,
    grant: Grant & { id: string },
    body?: string,
  ) {
    const id = crypto.randomUUID();
    return new Promise<Response>((resolve) => {
      const cancel = () => {
        const p = this.pending.get(id);
        if (!p || p.cancelled) return;
        p.cancelled = true;
        this.send(socket, { type: 'cancel', id });
        if (!p.started) resolve(json({ error: 'Request cancelled' }, 499));
        clearTimeout(p.timer);
        p.timer = setTimeout(() => {
          this.failSocket(socket);
          socket.close(1011, 'Request cancellation timed out');
        }, 10000);
      };
      const timer = setTimeout(() => {
        this.failSocket(socket);
        socket.close(1011, 'PC response timed out');
      }, 30000);
      const expiry = setTimeout(
        () => this.cancelGrant(grant.id),
        Math.max(1, grant.expires - Date.now()),
      );
      this.pending.set(id, {
        grant: grant.id,
        expiry,
        socket,
        resolve,
        timer,
        started: false,
        cancelled: false,
        credit: false,
        seq: 0,
        bytes: 0,
        streaming: path === '/api/events',
        cleanup: () => req.signal.removeEventListener('abort', cancel),
      });
      req.signal.addEventListener('abort', cancel, { once: true });
      try {
        this.send(socket, { type: 'request', id, method: req.method, path, body });
        if (req.signal.aborted) cancel();
      } catch {
        this.failSocket(socket);
      }
    });
  }
  private credit(id: string, p: Pending) {
    if (!p.cancelled && !p.credit && (p.controller?.desiredSize ?? 0) > 0) {
      p.credit = true;
      this.send(p.socket, { type: 'credit', id });
    }
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message !== 'string' || message.length > REMOTE_FRAME_LIMIT) throw new Error();
      const m = JSON.parse(message);
      const device = socket.deserializeAttachment()?.device;
      if (!device) {
        if (m.type !== 'hello' || typeof m.token !== 'string' || m.token.length > 128)
          throw new Error();
        const d = this.devices.get(m.deviceId);
        if (!d || d.agentHash !== (await hash(m.token))) throw new Error();
        if (this.devices.get(d.id) !== d) throw new Error();
        const old = this.socket(d.id);
        if (old && old !== socket) {
          this.failSocket(old);
          old.close(1000, 'PC reconnected');
        }
        socket.serializeAttachment({ device: d.id });
        clearTimeout(this.authTimers.get(socket) ?? null);
        this.authTimers.delete(socket);
        this.send(socket, { type: 'ready' });
        return;
      }
      if (!this.devices.has(device)) throw new Error();
      const p = this.pending.get(m.id);
      if (!p || p.socket !== socket) return;
      if (m.type === 'end') {
        if (!p.started && !p.cancelled)
          p.resolve(
            json(
              {
                error:
                  'PC could not complete the request. Check its status before retrying a task.',
              },
              502,
            ),
          );
        if (!p.cancelled) p.controller?.close();
        clearTimeout(p.timer);
        clearTimeout(p.expiry);
        p.cleanup();
        this.pending.delete(m.id);
        return;
      }
      if (p.cancelled) return;
      if (m.type === 'start') {
        if (
          p.started ||
          !Number.isInteger(m.status) ||
          m.status < 200 ||
          m.status > 599 ||
          !['application/json', 'text/event-stream'].includes(m.contentType)
        )
          throw new Error();
        p.started = true;
        clearTimeout(p.timer);
        const stream = new ReadableStream<Uint8Array>(
          {
            start: (c) => {
              p.controller = c;
            },
            pull: () => this.credit(m.id, p),
            cancel: () => {
              p.cancelled = true;
              this.send(socket, { type: 'cancel', id: m.id });
              p.timer = setTimeout(() => {
                this.failSocket(socket);
                socket.close(1011, 'Cancellation timed out');
              }, 10000);
            },
          },
          { highWaterMark: REMOTE_CHUNK, size: (chunk) => chunk.byteLength },
        );
        p.resolve(
          new Response(stream, {
            status: m.status,
            headers: {
              'Content-Type': m.contentType,
              'X-Codex-Remote-Device': socket.deserializeAttachment().device,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          }),
        );
      } else if (m.type === 'data') {
        if (
          !p.started ||
          !p.credit ||
          m.seq !== p.seq++ ||
          typeof m.data !== 'string' ||
          m.data.length > (REMOTE_CHUNK * 4) / 3
        )
          throw new Error();
        const data = Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0));
        p.bytes += data.length;
        if (!p.streaming && p.bytes > REMOTE_RESPONSE_LIMIT) throw new Error();
        p.credit = false;
        p.controller!.enqueue(data);
        this.credit(m.id, p);
      } else throw new Error();
    } catch {
      this.failSocket(socket);
      socket.close(1008, 'Invalid relay message or credentials');
    }
  }
  private failSocket(socket: WebSocket) {
    clearTimeout(this.authTimers.get(socket) ?? null);
    this.authTimers.delete(socket);
    for (const [id, p] of this.pending)
      if (p.socket === socket) {
        clearTimeout(p.timer);
        clearTimeout(p.expiry);
        p.cleanup();
        if (!p.started)
          p.resolve(
            json({ error: 'PC disconnected. Check the task status before retrying.' }, 503),
          );
        else if (!p.cancelled) {
          if (p.streaming) p.controller?.close();
          else p.controller?.error(new Error('PC disconnected'));
        }
        this.pending.delete(id);
      }
  }
  webSocketClose(socket: WebSocket) {
    this.failSocket(socket);
  }
  webSocketError(socket: WebSocket) {
    this.failSocket(socket);
  }
  private cancelGrant(grant: string) {
    for (const [id, p] of this.pending)
      if (p.grant === grant && !p.cancelled) {
        if (p.started) {
          if (p.streaming) p.controller?.close();
          else p.controller?.error(new Error('Remote session ended'));
        } else p.resolve(json({ error: 'Remote session ended' }, 401));
        p.cancelled = true;
        clearTimeout(p.timer);
        clearTimeout(p.expiry);
        p.cleanup();
        this.send(p.socket, { type: 'cancel', id });
        p.timer = setTimeout(() => {
          this.failSocket(p.socket);
          p.socket.close(1011, 'Cancellation timed out');
        }, 10000);
      }
  }
}
