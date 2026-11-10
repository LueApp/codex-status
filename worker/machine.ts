import {
  allowedRemoteRequest,
  REMOTE_CHUNK,
  REMOTE_FRAME_LIMIT,
  REMOTE_RESPONSE_LIMIT,
} from '../src/shared/remote.js';
import { blocked, hash, HttpError, json, limit, rate, type Device, type Env } from './common.js';
import { PreviewWebSockets } from './preview-ws.js';
import { PreviewSlots, PreviewSlotError } from './preview-slots.js';
import { PREVIEW_LIFETIME } from '../src/shared/preview.js';
interface Pending {
  preview: boolean;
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
export class MachineRelay implements DurableObject {
  private device: Device | null = null;
  private revoked = false;
  private usage = { day: 0, bytes: 0 };
  private pending = new Map<string, Pending>();
  private reserved = { preview: 0, dashboard: 0 };
  private authTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private previews: PreviewWebSockets;
  private previewSlots = new PreviewSlots();
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    this.previews = new PreviewWebSockets(
      ctx,
      env,
      () => this.device?.id,
      async (path, body = {}) => {
        const response = await this.fetch(
          new Request('https://relay/internal/request', {
            method: 'POST',
            body: JSON.stringify({ method: 'POST', path, body: JSON.stringify(body) }),
          }),
        );
        const value: any = await response.json();
        if (!response.ok)
          throw new HttpError(response.status, value.error ?? 'Preview PC unavailable.');
        return value;
      },
    );
    ctx.blockConcurrencyWhile(async () => {
      this.device = (await ctx.storage.get<Device>('device')) ?? null;
      this.revoked = (await ctx.storage.get<boolean>('revoked')) ?? false;
      this.usage = (await ctx.storage.get<typeof this.usage>('usage')) ?? { day: 0, bytes: 0 };
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  private socket() {
    return this.ctx.getWebSockets().find((s) => {
      const attachment = s.deserializeAttachment();
      const last =
        this.ctx.getWebSocketAutoResponseTimestamp(s)?.getTime() ?? attachment?.connectedAt ?? 0;
      return (
        s.readyState === 1 && attachment?.device === this.device?.id && Date.now() - last < 35000
      );
    });
  }
  private send(socket: WebSocket, message: unknown) {
    socket.send(JSON.stringify(message));
  }
  private async consume(bytes: number) {
    const day = Math.floor(Date.now() / 86400000);
    if (this.usage.day !== day) {
      this.usage = { day, bytes: 0 };
    }
    this.usage.bytes += bytes;
    if (this.usage.bytes > limit(this.env.DAILY_RELAY_BYTES, 268435456)) {
      await this.ctx.storage.put('usage', this.usage);
      throw new HttpError(
        429,
        'This machine reached its daily transfer limit. Try again after midnight UTC.',
      );
    }
    // Persist before forwarding: reconnects/hibernation cannot reset a transfer quota.
    if (bytes > 0) await this.ctx.storage.put('usage', this.usage);
  }
  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    // These endpoints are reached only through the Worker namespace binding.
    if (path === '/internal/init') {
      const d = (await req.json()) as Device;
      if (
        this.revoked ||
        (this.device &&
          (this.device.id !== d.id ||
            this.device.owner_id !== d.owner_id ||
            this.device.agent_hash !== d.agent_hash))
      )
        return json({ error: 'Machine revoked or identity conflict' }, 409);
      this.device = d;
      await this.ctx.storage.put('device', d);
      return json({ ok: true });
    }
    if (path === '/internal/revoke') {
      this.previewSlots.closeAll();
      this.previews.closeAll();
      this.revoked = true;
      await this.ctx.storage.put('revoked', true);
      await this.ctx.storage.setAlarm(Date.now() + 30 * 86400000);
      for (const socket of this.ctx.getWebSockets()) {
        this.failSocket(socket);
        socket.close(1008, 'Remote access revoked');
      }
      return json({ ok: true });
    }
    if (!this.device || this.revoked || blocked(this.env, this.device.owner_id))
      return json({ error: 'Machine unavailable' }, 404);
    if (path === '/internal/preview-slot' && req.method === 'POST') {
      try {
        if (!this.socket()) throw new HttpError(503, 'Your PC is offline.');
        const input = (await req.json()) as { expiresAt?: number };
        if (
          !Number.isSafeInteger(input.expiresAt) ||
          input.expiresAt! > Date.now() + PREVIEW_LIFETIME
        )
          throw new HttpError(400, 'Invalid preview lifetime.');
        const token = await this.previewSlots.acquire(input.expiresAt!, req.signal);
        return json({ token });
      } catch (error) {
        return json(
          { error: (error as Error).message },
          error instanceof HttpError || error instanceof PreviewSlotError ? error.status : 502,
        );
      }
    }
    if (path.startsWith('/internal/preview-slot/') && req.method === 'DELETE') {
      this.previewSlots.release(path.slice('/internal/preview-slot/'.length));
      return json({ ok: true });
    }
    if (path === '/internal/preview-ws') {
      try {
        return await this.previews.open(req);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : 'Preview connection failed.' },
          error instanceof HttpError ? error.status : 502,
        );
      }
    }
    if (path === '/internal/status')
      return json({
        online: !!this.socket(),
        bytesUsed: this.usage.day === Math.floor(Date.now() / 86400000) ? this.usage.bytes : 0,
        bytesLimit: limit(this.env.DAILY_RELAY_BYTES, 268435456),
      });
    if (path === '/internal/agent' && req.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      if (this.ctx.getWebSockets().filter((s) => !s.deserializeAttachment()?.device).length >= 2)
        return json({ error: 'Too many connections' }, 429);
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
    if (path === '/internal/request') {
      const input = (await req.json()) as { method: string; path: string; body?: string };
      if (
        !allowedRemoteRequest(input.method, input.path) ||
        input.path.split('?')[0] === '/api/events'
      )
        return json({ error: 'Operation unavailable' }, 403);
      const socket = this.socket();
      if (!socket)
        return json({ error: 'Your PC is offline. Keep it awake with Codex Status running.' }, 503);
      const preview = input.path.startsWith('/api/previews');
      const kind = preview ? 'preview' : 'dashboard';
      if (
        [...this.pending.values()].filter((pending) => pending.preview === preview).length +
          this.reserved[kind] >=
        (preview ? 24 : 8)
      )
        return json({ error: 'Too many active requests for this PC' }, 429);
      this.reserved[kind]++;
      try {
        if (preview) {
          await rate(this.env, `daily-requests:${this.device.owner_id}`, 10000, 86400000);
          await rate(
            this.env,
            'daily-requests-global',
            limit(this.env.DAILY_RELAY_REQUESTS, 50000),
            86400000,
          );
        }
        await this.consume(new TextEncoder().encode(input.body ?? '').length);
        return this.forward(
          new Request(req.url, { method: input.method, signal: req.signal }),
          socket,
          input.path,
          { id: crypto.randomUUID(), expires: Date.now() + 30000 },
          input.body,
        );
      } catch (e) {
        return json({ error: (e as Error).message }, 429);
      } finally {
        this.reserved[kind]--;
      }
    }
    return json({ error: 'Not found' }, 404);
  }
  private forward(
    req: Request,
    socket: WebSocket,
    path: string,
    grant: { id: string; expires: number },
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
        () => {
          this.failSocket(socket);
          socket.close(1011, 'Request timed out');
        },
        Math.max(1, grant.expires - Date.now()),
      );
      this.pending.set(id, {
        preview: path.startsWith('/api/previews'),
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
        streaming: false,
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
        const d = this.device;
        if (!d || this.revoked || d.id !== m.deviceId || d.agent_hash !== (await hash(m.token)))
          throw new Error();
        if (this.revoked || blocked(this.env, d.owner_id)) throw new Error();
        for (const old of this.ctx.getWebSockets())
          if (old !== socket && old.deserializeAttachment()?.device === d.id) {
            this.failSocket(old);
            old.close(1000, 'PC reconnected');
          }
        socket.serializeAttachment({ device: d.id, connectedAt: Date.now() });
        clearTimeout(this.authTimers.get(socket) ?? null);
        this.authTimers.delete(socket);
        this.send(socket, { type: 'ready' });
        return;
      }
      if (this.revoked || blocked(this.env, this.device!.owner_id)) throw new Error();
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
        await this.consume(data.length);
        p.credit = false;
        p.controller!.enqueue(data);
        this.credit(m.id, p);
      } else throw new Error();
    } catch (e) {
      this.failSocket(socket);
      socket.close(
        e instanceof HttpError && e.status === 429 ? 1013 : 1008,
        e instanceof HttpError ? 'Transfer limit reached' : 'Invalid relay message or credentials',
      );
    }
  }
  private failSocket(socket: WebSocket) {
    if (socket.deserializeAttachment()?.device) {
      this.previews.closeAll();
      this.previewSlots.closeAll();
    }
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
  async alarm() {
    if (this.revoked) {
      await this.ctx.storage.deleteAll();
      this.device = null;
    }
  }
}
