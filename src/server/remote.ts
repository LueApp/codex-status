import { createHash, randomBytes } from 'node:crypto';
import type { Store } from './store.js';
import { serviceOrigin } from '../shared/connection.js';
import {
  allowedRemoteRequest,
  REMOTE_BODY_LIMIT,
  REMOTE_CHUNK,
  REMOTE_FRAME_LIMIT,
  type RemoteStatus,
} from '../shared/remote.js';

interface RemoteConfig {
  relayUrl: string;
  deviceId: string;
  agentSecret: string;
  code: string;
}
interface Job {
  abort: AbortController;
  credit: boolean;
  wake?: () => void;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export class RemoteError extends Error {}

// One outbound connection, integrated into the existing local service. No Codex
// control port is exposed, and requests cannot choose an arbitrary destination.
export class RemoteManager {
  private config: RemoteConfig | null;
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private jobs = new Map<string, Job>();
  private running = false;
  private busy = false;
  private backoff = 1000;
  private state: RemoteStatus['state'] = 'disabled';
  private error?: string;
  constructor(
    private store: Store,
    private origin: () => string,
    private secret: string,
    private machine: string,
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS remote_control (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)',
    );
    const row = store.db.prepare('SELECT json FROM remote_control WHERE id=1').get() as
      { json: string } | undefined;
    this.config = row ? JSON.parse(row.json) : null;
  }
  status(): RemoteStatus {
    return {
      enabled: !!this.config,
      state: this.state,
      relayUrl: this.config?.relayUrl,
      code: this.config?.code,
      error: this.error,
    };
  }
  start() {
    this.running = true;
    if (this.config) this.connect();
  }
  stop() {
    this.running = false;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    for (const job of this.jobs.values()) {
      job.abort.abort();
      job.wake?.();
    }
    this.jobs.clear();
    this.state = this.config ? 'connecting' : 'disabled';
  }
  async enable(relayUrl: string, enrollmentKey: string) {
    if (this.busy) throw new RemoteError('Remote access is being updated. Try again shortly.');
    if (this.config) return this.status();
    this.busy = true;
    try {
      const origin = serviceOrigin(relayUrl);
      const deviceId = randomBytes(6).toString('hex'),
        agentSecret = randomBytes(32).toString('base64url');
      const code = `${deviceId}.${randomBytes(16).toString('base64url')}`;
      let response: Response;
      try {
        response = await fetch(`${origin}/remote/register`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${enrollmentKey}` },
          body: JSON.stringify({
            id: deviceId,
            name: this.machine,
            agentHash: digest(agentSecret),
            codeHash: digest(code),
          }),
        });
      } catch {
        throw new RemoteError(
          'Cannot reach the relay. Check its website address and Cloudflare configuration.',
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new RemoteError(
          response.status === 401
            ? 'Enrollment key is incorrect.'
            : 'The relay is unavailable or not configured. See the remote setup guide.',
        );
      }
      const result = await response.json().catch(() => null);
      if (!result || result.ok !== true)
        throw new RemoteError(
          'This website has no remote relay yet. Enable the Worker configuration first.',
        );
      this.config = { relayUrl: origin, deviceId, agentSecret, code };
      this.store.db
        .prepare('INSERT OR REPLACE INTO remote_control VALUES (1,?)')
        .run(JSON.stringify(this.config));
      this.error = undefined;
      if (this.running) this.connect();
      return this.status();
    } finally {
      this.busy = false;
    }
  }
  async disable() {
    if (this.busy) throw new RemoteError('Remote access is being updated. Try again shortly.');
    this.busy = true;
    try {
      const previous = this.config,
        wasRunning = this.running;
      this.config = null;
      this.store.db.prepare('DELETE FROM remote_control').run();
      this.stop();
      this.running = wasRunning;
      this.error = undefined;
      if (previous) {
        try {
          const response = await fetch(`${previous.relayUrl}/remote/revoke`, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${previous.agentSecret}`,
            },
            body: JSON.stringify({ id: previous.deviceId }),
          });
          await response.body?.cancel();
          if (!response.ok) throw new Error();
        } catch {
          this.error =
            'Access is disabled on this PC. The relay could not be reached to remove its old registration; the old code cannot control this PC.';
        }
      }
      return this.status();
    } finally {
      this.busy = false;
    }
  }
  private connect() {
    if (!this.running || !this.config || this.socket) return;
    this.state = 'connecting';
    const config = this.config;
    const url = new URL('/remote/agent', config.relayUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.socket = socket;
    let lastPong = Date.now(),
      ready = false;
    const send = (message: unknown) => {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > REMOTE_FRAME_LIMIT * 2)
        throw new Error('Connection unavailable');
      socket.send(JSON.stringify(message));
    };
    socket.addEventListener('open', () => {
      if (this.socket !== socket || !this.running || this.config !== config) {
        socket.close();
        return;
      }
      send({ type: 'hello', deviceId: config.deviceId, token: config.agentSecret });
      this.heartbeat = setInterval(() => {
        if (Date.now() - lastPong > 35000) socket.close(1000, 'Heartbeat timeout');
        else if (socket.readyState === WebSocket.OPEN) socket.send('ping');
      }, 10000);
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || !this.running || this.config !== config) return;
      if (event.data === 'pong') {
        lastPong = Date.now();
        return;
      }
      try {
        if (typeof event.data !== 'string' || event.data.length > REMOTE_FRAME_LIMIT)
          throw new Error();
        const m = JSON.parse(event.data);
        if (m.type === 'ready' && !ready) {
          ready = true;
          this.state = 'connected';
          this.error = undefined;
          this.backoff = 1000;
          return;
        }
        if (!ready) throw new Error();
        if (m.type === 'request') {
          if (
            typeof m.id !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(m.id) ||
            !allowedRemoteRequest(m.method, m.path) ||
            (m.body !== undefined &&
              (typeof m.body !== 'string' || Buffer.byteLength(m.body) > REMOTE_BODY_LIMIT)) ||
            this.jobs.has(m.id) ||
            this.jobs.size >= 16
          )
            throw new Error();
          const job: Job = { abort: new AbortController(), credit: false };
          this.jobs.set(m.id, job);
          void this.serve(m, job, send).finally(() => {
            if (this.jobs.get(m.id) === job) this.jobs.delete(m.id);
          });
        } else if (m.type === 'credit') {
          const job = this.jobs.get(m.id);
          if (job) {
            if (job.credit) throw new Error();
            job.credit = true;
            job.wake?.();
          }
        } else if (m.type === 'cancel') {
          const job = this.jobs.get(m.id);
          job?.abort.abort();
          job?.wake?.();
        } else throw new Error();
      } catch {
        socket.close(1008, 'Invalid relay message');
      }
    });
    socket.addEventListener('error', () => {
      this.error = 'Cannot connect to the relay. Retrying automatically.';
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearInterval(this.heartbeat);
      for (const job of this.jobs.values()) {
        job.abort.abort();
        job.wake?.();
      }
      this.jobs.clear();
      this.state = this.config ? 'connecting' : 'disabled';
      if (this.running && this.config) {
        this.retry = setTimeout(() => this.connect(), this.backoff + Math.random() * 300);
        this.backoff = Math.min(this.backoff * 2, 30000);
      }
    });
  }
  private async serve(
    m: { id: string; method: string; path: string; body?: string },
    job: Job,
    send: (m: unknown) => void,
  ) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const origin = this.origin();
      const response = await fetch(new URL(m.path, origin), {
        method: m.method,
        body: m.body,
        redirect: 'error',
        signal: job.abort.signal,
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          'X-Codex-Status': '1',
          'X-Codex-Remote-Internal': this.secret,
        },
      });
      const contentType = response.headers.get('Content-Type')?.split(';')[0];
      if (!['application/json', 'text/event-stream'].includes(contentType ?? '')) throw new Error();
      send({ type: 'start', id: m.id, status: response.status, contentType });
      reader = response.body?.getReader();
      let seq = 0;
      while (reader && !job.abort.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; offset += REMOTE_CHUNK) {
          if (!job.credit && !job.abort.signal.aborted)
            await new Promise<void>((r) => {
              job.wake = r;
            });
          job.wake = undefined;
          if (job.abort.signal.aborted) break;
          job.credit = false;
          send({
            type: 'data',
            id: m.id,
            seq: seq++,
            data: Buffer.from(value.subarray(offset, offset + REMOTE_CHUNK)).toString('base64'),
          });
        }
      }
    } catch {
      /* Fail only this request; never retry a command on its behalf. */
    } finally {
      await reader?.cancel().catch(() => {});
      try {
        send({ type: 'end', id: m.id });
      } catch {
        /* Disconnected. */
      }
    }
  }
}
