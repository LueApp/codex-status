import { createHash, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import type { Store } from './store.js';
import { serviceOrigin } from '../shared/connection.js';
import {
  allowedRemoteRequest,
  REMOTE_BODY_LIMIT,
  REMOTE_CHUNK,
  REMOTE_FRAME_LIMIT,
  type RemoteStatus,
  type RemoteOwner,
} from '../shared/remote.js';
interface RemoteConfig {
  version: 2;
  relayUrl: string;
  deviceId: string;
  agentSecret: string;
  owner: RemoteOwner;
}
interface Pairing {
  relayUrl: string;
  id: string;
  code: string;
  expiresAt: number;
  deviceId: string;
  agentSecret: string;
  pollSecret: string;
  owner?: RemoteOwner;
  status: 'pending' | 'claimed' | 'approved';
}
interface Job {
  abort: AbortController;
  credit: boolean;
  wake?: () => void;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const ownerSchema = z.object({
  id: z.string().regex(/^github:[0-9]+$/),
  login: z.string().regex(/^[A-Za-z0-9-]{1,100}$/),
});
export class RemoteError extends Error {}

export class RemoteManager {
  private config: RemoteConfig | null;
  private pairing: Pairing | null;
  private legacy = false;
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private jobs = new Map<string, Job>();
  private running = false;
  private busy = false;
  private backoff = 1000;
  private state: RemoteStatus['state'] = 'disabled';
  private error?: string;
  private lastDisconnect?: RemoteStatus['lastDisconnect'];
  private connectedAt?: string;
  private polling?: Promise<void>;
  constructor(
    private store: Store,
    private origin: () => string,
    private secret: string,
    private machine: string,
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS remote_control (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS remote_pairing (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)',
    );
    const row = store.db.prepare('SELECT json FROM remote_control WHERE id=1').get() as
      { json: string } | undefined;
    const old = row ? JSON.parse(row.json) : null;
    this.legacy = !!old && old.version !== 2;
    this.config = old?.version === 2 ? old : null;
    const pair = store.db.prepare('SELECT json FROM remote_pairing WHERE id=1').get() as
      { json: string } | undefined;
    this.pairing = pair ? JSON.parse(pair.json) : null;
  }
  status(): RemoteStatus {
    return {
      enabled: !!this.config,
      lastDisconnect: this.lastDisconnect,
      connectedAt: this.connectedAt,
      state: this.state,
      relayUrl: this.config?.relayUrl ?? this.pairing?.relayUrl,
      owner: this.config?.owner,
      pairing: this.pairing
        ? {
            id: this.pairing.id,
            code: this.pairing.code,
            expiresAt: this.pairing.expiresAt,
            owner: this.pairing.owner,
            status: this.pairing.status,
          }
        : undefined,
      migrationRequired: this.legacy,
      error: this.error,
    };
  }
  identity() {
    if (!this.config || this.state === 'revoked') return undefined;
    return {
      id: this.config.deviceId,
      relayUrl: this.config.relayUrl,
      ownerId: this.config.owner.id,
    };
  }
  async refresh() {
    if (this.pairing && this.pairing.expiresAt > Date.now()) {
      this.polling ??= this.pollPair()
        .catch(() => {
          this.error = 'Cannot check the pairing yet. Confirm the relay is reachable.';
        })
        .finally(() => {
          this.polling = undefined;
        });
      await this.polling;
    }
    return this.status();
  }
  private savePair(p: Pairing) {
    if (this.pairing === p)
      this.store.db
        .prepare('INSERT OR REPLACE INTO remote_pairing VALUES (1,?)')
        .run(JSON.stringify(p));
  }
  private async call(
    relayUrl: string,
    path: string,
    input: unknown,
    secret?: string,
  ): Promise<unknown> {
    try {
      const response = await fetch(relayUrl + path, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const errors: Record<number, string> = {
          401: 'Pairing or machine credentials were rejected. Start pairing again.',
          403: 'Access was denied. Check account access and the relay website.',
          404: 'The relay is not configured for account pairing.',
          409: 'Pairing changed, was already used, or the machine limit was reached.',
          410: 'Pairing expired. Start a new pairing.',
          429: 'The relay usage limit was reached. Try again later.',
          503: 'The website owner needs to finish the relay and GitHub sign-in configuration.',
        };
        throw new RemoteError(
          errors[response.status] ?? 'The relay could not complete the request.',
        );
      }
      const text = await response.text();
      if (text.length > 8192) throw new Error();
      return JSON.parse(text);
    } catch (e) {
      if (e instanceof RemoteError) throw e;
      throw new RemoteError(
        'Cannot reach the account relay. Check its website address and configuration.',
      );
    }
  }
  async startPair(relayUrl: string) {
    if (this.busy) throw new RemoteError('Remote access is being updated. Try again shortly.');
    if (this.config)
      throw new RemoteError('Disable remote access before pairing this PC with another account.');
    if (this.pairing && this.pairing.expiresAt > Date.now()) return this.status();
    this.busy = true;
    try {
      let url: string;
      try {
        url = serviceOrigin(relayUrl);
      } catch {
        throw new RemoteError(
          'Use an HTTPS website origin without a path, or a loopback address for local testing.',
        );
      }
      const deviceId = randomBytes(16).toString('hex'),
        agentSecret = randomBytes(32).toString('hex'),
        pollSecret = randomBytes(32).toString('hex');
      const result = z
        .object({
          id: z.string().regex(/^[a-f0-9]{32}$/),
          code: z.string().regex(/^[A-F0-9]{6}-[A-F0-9]{6}$/),
          expiresAt: z
            .number()
            .int()
            .min(Date.now())
            .max(Date.now() + 630000),
        })
        .parse(
          await this.call(url, '/remote/enrollment/start', {
            deviceId,
            name: this.machine.slice(0, 100),
            agentHash: digest(agentSecret),
            pollHash: digest(pollSecret),
          }),
        );
      this.pairing = {
        ...result,
        relayUrl: url,
        deviceId,
        agentSecret,
        pollSecret,
        status: 'pending',
      };
      this.savePair(this.pairing);
      this.error = undefined;
      return this.status();
    } finally {
      this.busy = false;
    }
  }
  private async pollPair() {
    const p = this.pairing;
    if (!p) return;
    const result = z
      .object({
        status: z.enum(['pending', 'claimed', 'approved']),
        owner: ownerSchema.nullable(),
        expiresAt: z.number().int(),
      })
      .parse(await this.call(p.relayUrl, '/remote/enrollment/status', { id: p.id }, p.pollSecret));
    if (this.pairing !== p) return;
    p.status = result.status;
    p.owner = result.owner ?? undefined;
    this.savePair(p);
    this.error = undefined;
  }
  async confirm(pairId: string, ownerId: string) {
    if (this.busy) throw new RemoteError('Remote access is being updated. Try again shortly.');
    this.busy = true;
    try {
      const p = this.pairing;
      if (!p || p.id !== pairId) throw new RemoteError('This pairing is no longer current.');
      await this.pollPair();
      if (!p.owner || p.owner.id !== ownerId)
        throw new RemoteError(
          'The account does not match the confirmation. Check the account shown on this PC.',
        );
      const result = z
        .object({ deviceId: z.literal(p.deviceId), owner: ownerSchema })
        .parse(
          await this.call(
            p.relayUrl,
            '/remote/enrollment/finish',
            { id: p.id, ownerId },
            p.pollSecret,
          ),
        );
      if (result.owner.id !== ownerId)
        throw new RemoteError('The account confirmation did not match.');
      this.config = {
        version: 2,
        relayUrl: p.relayUrl,
        deviceId: p.deviceId,
        agentSecret: p.agentSecret,
        owner: result.owner,
      };
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        this.store.db
          .prepare('INSERT OR REPLACE INTO remote_control VALUES (1,?)')
          .run(JSON.stringify(this.config));
        this.store.db.prepare('DELETE FROM remote_pairing').run();
        this.store.db.exec('COMMIT');
      } catch (e) {
        this.store.db.exec('ROLLBACK');
        this.config = null;
        throw e;
      }
      this.pairing = null;
      this.legacy = false;
      this.error = undefined;
      if (this.running) this.connect();
      return this.status();
    } finally {
      this.busy = false;
    }
  }
  start() {
    this.running = true;
    if (this.config) this.connect();
  }
  stop() {
    this.running = false;
    clearTimeout(this.retry);
    clearTimeout(this.deadline);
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
  async disable() {
    if (this.busy) throw new RemoteError('Remote access is being updated. Try again shortly.');
    this.busy = true;
    try {
      const previous = this.config,
        pair = this.pairing,
        wasRunning = this.running;
      this.config = null;
      this.pairing = null;
      this.legacy = false;
      this.store.db.exec('DELETE FROM remote_control; DELETE FROM remote_pairing;');
      this.stop();
      this.running = wasRunning;
      this.error = undefined;
      try {
        if (previous)
          await this.call(
            previous.relayUrl,
            '/remote/device/revoke',
            { id: previous.deviceId },
            previous.agentSecret,
          );
        else if (pair) {
          try {
            await this.call(
              pair.relayUrl,
              '/remote/enrollment/cancel',
              { id: pair.id },
              pair.pollSecret,
            );
          } catch {
            await this.call(
              pair.relayUrl,
              '/remote/device/revoke',
              { id: pair.deviceId },
              pair.agentSecret,
            );
          }
        }
      } catch {
        this.error =
          'Access is disabled on this PC. The relay could not remove the old record; remove it from your account when online.';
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
    const url = new URL(`/remote/machines/${config.deviceId}/agent`, config.relayUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { maxPayload: REMOTE_FRAME_LIMIT });
    this.socket = socket;
    const startedAt = Date.now();
    let opened = false;
    let readyAt: number | undefined;
    let lastPong: number | undefined;
    let timeoutReason: string | undefined;
    let transportError: string | undefined;
    const timeout = (reason: string) => {
      timeoutReason = reason;
      // A peer on a broken network may never acknowledge a WebSocket close.
      socket.terminate();
    };
    const expectPong = () => {
      clearTimeout(this.deadline);
      // Start recovery before the relay's 35-second presence window expires.
      this.deadline = setTimeout(() => timeout('Heartbeat timeout'), 30000);
    };
    this.deadline = setTimeout(
      () => timeout(opened ? 'Handshake timed out' : 'Connection timed out'),
      15000,
    );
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
      opened = true;
      send({ type: 'hello', deviceId: config.deviceId, token: config.agentSecret });
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || !this.running || this.config !== config) return;
      if (event.data === 'pong') {
        if (readyAt !== undefined) {
          lastPong = Date.now();
          expectPong();
        }
        return;
      }
      try {
        if (typeof event.data !== 'string' || event.data.length > REMOTE_FRAME_LIMIT)
          throw new Error();
        const m = JSON.parse(event.data);
        if (m.type === 'ready' && readyAt === undefined) {
          this.state = 'connected';
          this.error = undefined;
          readyAt = Date.now();
          this.connectedAt = new Date(readyAt).toISOString();
          expectPong();
          socket.send('ping');
          this.heartbeat = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.send('ping');
          }, 10000);
          console.info(
            'Remote relay connected',
            JSON.stringify({ handshakeMs: readyAt - startedAt }),
          );
          return;
        }
        if (readyAt === undefined) throw new Error();
        if (m.type === 'request') {
          if (
            typeof m.id !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(m.id) ||
            !allowedRemoteRequest(m.method, m.path) ||
            (m.body !== undefined &&
              (typeof m.body !== 'string' || Buffer.byteLength(m.body) > REMOTE_BODY_LIMIT)) ||
            this.jobs.has(m.id) ||
            this.jobs.size >= 48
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
        socket.close(4002, 'Invalid relay message');
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (this.socket !== socket) return;
      // Only log system error codes or an HTTP status. Messages can contain private URLs.
      const status = /^Unexpected server response: (\d{3})$/.exec(error.message);
      transportError = status ? 'HTTP ' + status[1] : error.code;
      this.error = 'Cannot connect to the relay. Retrying automatically.';
    });
    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearTimeout(this.deadline);
      clearInterval(this.heartbeat);
      for (const job of this.jobs.values()) {
        job.abort.abort();
        job.wake?.();
      }
      this.jobs.clear();
      this.state = this.config ? 'connecting' : 'disabled';
      const terminal =
        event.code === 1008 &&
        [
          'Remote access revoked',
          'Machine credentials rejected',
          'Re-pair this PC with an account',
        ].includes(event.reason);
      const reason =
        timeoutReason ??
        ([
          'Remote access revoked',
          'Machine credentials rejected',
          'Re-pair this PC with an account',
          'Handshake timed out',
          'Heartbeat timeout',
          'Authentication required',
          'Transfer limit reached',
          'Invalid relay message',
          'PC reconnected',
        ].includes(event.reason)
          ? event.reason
          : 'Relay connection closed');
      const now = Date.now();
      this.lastDisconnect = { at: new Date(now).toISOString(), code: event.code, reason };
      if (readyAt !== undefined && now - readyAt >= 35000) this.backoff = 1000;
      const retryMs = terminal ? null : this.backoff + Math.floor(Math.random() * 300);
      console.warn(
        'Remote relay disconnected',
        JSON.stringify({
          phase: readyAt !== undefined ? 'connected' : opened ? 'handshake' : 'connecting',
          code: event.code,
          reason,
          transportError,
          connectedMs: readyAt === undefined ? undefined : now - readyAt,
          lastPongAgeMs: lastPong === undefined ? null : now - lastPong,
          retryMs,
        }),
      );
      if (retryMs === null) {
        this.state = 'revoked';
        this.error = 'Remote access was revoked or rejected. Disable it here and pair again.';
        return;
      }
      if (this.running && this.config) {
        this.error = reason + '. Reconnecting automatically.';
        this.retry = setTimeout(() => this.connect(), retryMs);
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
