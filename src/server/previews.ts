import { randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import WebSocket from 'ws';
import { z } from 'zod';
import {
  localhostURL,
  requestHeaders,
  targetPath,
  previewId,
  previewHTTP,
  previewWS,
  previewBase64,
  PREVIEW_LIFETIME,
  PREVIEW_BODY_LIMIT,
  PREVIEW_CHUNK,
  PREVIEW_RESPONSE_LIMIT,
  type PreviewChunk,
  type PreviewHead,
  type PreviewFrames,
  type PreviewFrame,
} from '../shared/preview.js';

export class PreviewError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
interface HTTPJob {
  request: ClientRequest;
  response?: IncomingMessage;
  chunks: Buffer[];
  bytes: number;
  total: number;
  done: boolean;
  error?: string;
  reading: boolean;
  wake?: () => void;
  timer: ReturnType<typeof setTimeout>;
}
interface WSJob {
  socket: WebSocket;
  frames: PreviewFrame[];
  bytes: number;
  reading: boolean;
  closed?: { code: number; reason: string };
  wake?: () => void;
}
interface Grant {
  origin: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  http: Map<string, HTTPJob>;
  ws: Map<string, WSJob>;
}
const id = () => randomBytes(16).toString('hex');
const lookup: LookupFunction = (_hostname, options, callback) => {
  if (options.all) (callback as Function)(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
};
export class Previews {
  private grants = new Map<string, Grant>();
  constructor(private servicePort: () => number) {}
  create(input: unknown) {
    const value = z
      .object({ id: previewId, origin: z.string(), expiresAt: z.number().int() })
      .parse(input);
    const url = localhostURL(value.origin);
    if (!url || url.origin !== value.origin)
      throw new PreviewError('Choose an HTTP or HTTPS localhost address.');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if ([this.servicePort(), 7878].includes(port))
      throw new PreviewError('The dashboard and installation bridge cannot be previewed.', 403);
    if (value.expiresAt <= Date.now() || value.expiresAt > Date.now() + PREVIEW_LIFETIME + 5000)
      throw new PreviewError('Invalid preview lifetime.');
    if (this.grants.has(value.id)) throw new PreviewError('Preview already exists.', 409);
    if (this.grants.size >= 16)
      throw new PreviewError('Close another preview before opening more.', 429);
    const timer = setTimeout(() => this.close(value.id), value.expiresAt - Date.now());
    timer.unref();
    this.grants.set(value.id, {
      origin: url.origin,
      expiresAt: value.expiresAt,
      timer,
      http: new Map(),
      ws: new Map(),
    });
    return { id: value.id };
  }
  private grant(key: string) {
    previewId.parse(key);
    const grant = this.grants.get(key);
    if (!grant || grant.expiresAt <= Date.now())
      throw new PreviewError('Preview expired. Open the link again from the dashboard.', 410);
    return grant;
  }
  close(key: string) {
    const grant = this.grants.get(key);
    if (!grant) return;
    clearTimeout(grant.timer);
    for (const job of grant.http.values()) {
      clearTimeout(job.timer);
      job.done = true;
      job.error = 'Preview closed';
      job.request.destroy();
      job.response?.destroy();
      job.wake?.();
    }
    for (const job of grant.ws.values()) {
      job.closed = { code: 1000, reason: 'Preview closed' };
      job.socket.terminate();
      job.wake?.();
    }
    this.grants.delete(key);
  }
  closeAll() {
    for (const key of this.grants.keys()) this.close(key);
  }
  async http(key: string, input: unknown): Promise<PreviewHead> {
    const grant = this.grant(key),
      value = previewHTTP.parse(input);
    if (grant.http.size >= 24) throw new PreviewError('Too many preview requests.', 429);
    const url = targetPath(grant.origin, value.path);
    const payload = value.body ? Buffer.from(value.body, 'base64') : undefined;
    if ((payload?.length ?? 0) > PREVIEW_BODY_LIMIT)
      throw new PreviewError('Preview uploads are limited to 2 MiB.', 413);
    if (payload?.length && ['GET', 'HEAD'].includes(value.method))
      throw new PreviewError('Unexpected request body.');
    const headers = requestHeaders(value.headers, grant.origin);
    if (payload) headers['content-length'] = String(payload.length);
    const requestId = id();
    return new Promise((resolve, reject) => {
      let started = false;
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method: value.method,
          headers,
          lookup,
          maxHeaderSize: 32768,
        },
        (response) => {
          started = true;
          clearTimeout(startTimeout);
          job.response = response;
          const responseHeaders: [string, string][] = [];
          for (let i = 0; i < response.rawHeaders.length; i += 2)
            responseHeaders.push([response.rawHeaders[i], response.rawHeaders[i + 1]]);
          resolve({ id: requestId, status: response.statusCode ?? 502, headers: responseHeaders });
          response.on('data', (data: Buffer) => {
            job.total += data.length;
            if (job.total > PREVIEW_RESPONSE_LIMIT) {
              job.error = 'Preview response exceeds 32 MiB.';
              job.done = true;
              response.destroy();
            } else {
              job.chunks.push(data);
              job.bytes += data.length;
            }
            if (job.bytes >= PREVIEW_CHUNK) response.pause();
            job.wake?.();
          });
          response.on('end', () => {
            job.done = true;
            job.wake?.();
          });
          response.on('error', () => {
            job.error ??= 'Local app disconnected.';
            job.done = true;
            job.wake?.();
          });
          response.on('aborted', () => {
            job.error ??= 'Local app disconnected.';
            job.done = true;
            job.wake?.();
          });
        },
      );
      const timer = setTimeout(
        () => this.closeHTTP(key, requestId),
        Math.min(PREVIEW_LIFETIME, grant.expiresAt - Date.now()),
      );
      timer.unref();
      const job: HTTPJob = {
        request,
        chunks: [],
        bytes: 0,
        total: 0,
        done: false,
        reading: false,
        timer,
      };
      grant.http.set(requestId, job);
      const startTimeout = setTimeout(
        () => request.destroy(new Error('Preview connection timed out')),
        10000,
      );
      startTimeout.unref();
      request.on('error', () => {
        clearTimeout(startTimeout);
        job.error =
          'Cannot reach this local app. Check that it is running on the selected PC and port.';
        job.done = true;
        job.wake?.();
        if (!started) {
          grant.http.delete(requestId);
          clearTimeout(timer);
          reject(new PreviewError(job.error, 502));
        }
      });
      request.end(payload);
    });
  }
  async readHTTP(key: string, requestId: string): Promise<PreviewChunk> {
    const grant = this.grant(key),
      job = grant.http.get(previewId.parse(requestId));
    if (!job) throw new PreviewError('Preview request expired.', 410);
    if (job.reading) throw new PreviewError('A read is already pending.', 409);
    job.reading = true;
    try {
      if (!job.bytes && !job.done) await this.wait(job);
      if (job.error) {
        this.closeHTTP(key, requestId);
        throw new PreviewError(job.error, 502);
      }
      const data = Buffer.concat(job.chunks);
      job.chunks = [];
      job.bytes = 0;
      const done = job.done;
      if (done) {
        clearTimeout(job.timer);
        grant.http.delete(requestId);
      } else job.response?.resume();
      return { data: data.toString('base64'), done };
    } finally {
      job.reading = false;
    }
  }
  closeHTTP(key: string, requestId: string) {
    const grant = this.grants.get(key),
      job = grant?.http.get(requestId);
    if (!job) return;
    clearTimeout(job.timer);
    job.done = true;
    job.error = 'Preview request closed';
    job.request.destroy();
    job.response?.destroy();
    job.wake?.();
    grant!.http.delete(requestId);
  }
  async ws(key: string, input: unknown) {
    const grant = this.grant(key),
      value = previewWS.parse(input);
    if (grant.ws.size >= 4)
      throw new PreviewError('Up to four live connections are supported per preview.', 429);
    const url = targetPath(grant.origin, value.path);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socketId = id();
    const socket = new WebSocket(url, value.protocols, {
      headers: requestHeaders(value.headers, grant.origin),
      lookup,
      handshakeTimeout: 10000,
      maxPayload: PREVIEW_CHUNK,
      perMessageDeflate: false,
    });
    const job: WSJob = { socket, frames: [], bytes: 0, reading: false };
    grant.ws.set(socketId, job);
    socket.on('message', (data, binary) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      job.bytes += buffer.length;
      if (job.bytes > 1024 * 1024 || job.frames.length >= 256) {
        socket.terminate();
        job.closed = { code: 1009, reason: 'Preview connection buffer limit reached' };
      } else job.frames.push({ data: buffer.toString('base64'), binary });
      job.wake?.();
    });
    socket.on('close', (code, reason) => {
      job.closed ??= { code: code === 1006 ? 1011 : code, reason: reason.toString().slice(0, 100) };
      job.wake?.();
    });
    socket.on('error', () => {
      job.closed = { code: 1011, reason: 'Local app connection failed' };
      job.wake?.();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', () => {
        grant.ws.delete(socketId);
        reject(new PreviewError('Cannot open this local WebSocket.', 502));
      });
    });
    return { id: socketId, protocol: socket.protocol };
  }
  async readWS(key: string, socketId: string): Promise<PreviewFrames> {
    const grant = this.grant(key),
      job = grant.ws.get(previewId.parse(socketId));
    if (!job) throw new PreviewError('Preview connection expired.', 410);
    if (job.reading) throw new PreviewError('A read is already pending.', 409);
    job.reading = true;
    try {
      if (!job.frames.length && !job.closed) await this.wait(job);
      const frames = job.frames;
      job.frames = [];
      job.bytes = 0;
      if (job.closed) grant.ws.delete(socketId);
      return { frames, ...(job.closed ? { closed: job.closed } : {}) };
    } finally {
      job.reading = false;
    }
  }
  async sendWS(key: string, socketId: string, input: unknown) {
    const job = this.grant(key).ws.get(previewId.parse(socketId));
    const frame = z.object({ data: previewBase64, binary: z.boolean() }).parse(input);
    const bytes = Buffer.from(frame.data, 'base64');
    if (bytes.length > PREVIEW_CHUNK) throw new PreviewError('Live message exceeds 256 KiB.', 413);
    if (!job || job.socket.readyState !== WebSocket.OPEN)
      throw new PreviewError('Preview connection closed.', 410);
    if (job.socket.bufferedAmount > 1024 * 1024)
      throw new PreviewError('Preview connection is busy.', 429);
    await new Promise<void>((resolve, reject) =>
      job.socket.send(bytes, { binary: frame.binary }, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    return { ok: true };
  }
  closeWS(key: string, socketId: string) {
    const grant = this.grants.get(key),
      job = grant?.ws.get(socketId);
    if (job) {
      job.closed = { code: 1000, reason: 'Preview closed' };
      job.socket.terminate();
      job.wake?.();
      grant!.ws.delete(socketId);
    }
  }
  private wait(job: { wake?: () => void }) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        job.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, 15000);
      timer.unref();
      job.wake = done;
    });
  }
}
