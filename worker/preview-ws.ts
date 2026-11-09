import { z } from 'zod';
import { HttpError, type Env } from './common.js';
import { getPreview } from './preview-common.js';
import {
  previewId,
  previewWS,
  PREVIEW_CHUNK,
  bytesToBase64,
  base64ToBytes,
  type PreviewFrames,
} from '../src/shared/preview.js';

export class PreviewWebSockets {
  private connections = new Set<() => void>();
  private opening = 0;
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
    private deviceId: () => string | undefined,
    private api: (path: string, body?: unknown) => Promise<any>,
  ) {}
  closeAll() {
    for (const close of [...this.connections]) close();
  }
  async open(req: Request) {
    if (this.connections.size + this.opening >= 8)
      throw new HttpError(429, 'Too many live preview connections on this PC.');
    this.opening++;
    try {
      return await this.openAuthorized(req);
    } finally {
      this.opening--;
    }
  }
  private async openAuthorized(req: Request) {
    const metadata = req.headers.get('X-Codex-Preview');
    if (!metadata || metadata.length > 65536)
      throw new HttpError(400, 'Invalid preview connection.');
    const input = previewWS
      .extend({ id: previewId })
      .parse(JSON.parse(new TextDecoder().decode(base64ToBytes(metadata))));
    const grant = await getPreview(this.env, input.id);
    if (grant.device_id !== this.deviceId())
      throw new HttpError(403, 'Preview belongs to another PC.');
    const opened: { id: string; protocol: string } = await this.api(
      `/api/previews/${input.id}/ws`,
      input,
    );
    const pair = new WebSocketPair(),
      socket = pair[1];
    socket.accept();
    let closed = false,
      queued = 0;
    let chain = Promise.resolve();
    const close = () => {
      if (closed) return;
      closed = true;
      this.connections.delete(close);
      try {
        socket.close(1000, 'Preview connection closed');
      } catch {
        /* Already closed. */
      }
      this.ctx.waitUntil(
        this.api(`/api/previews/${input.id}/ws/${opened.id}/close`).catch(() => {}),
      );
    };
    this.connections.add(close);
    socket.addEventListener('close', close);
    socket.addEventListener('error', close);
    socket.addEventListener('message', (event) => {
      if (closed) return;
      const binary = typeof event.data !== 'string';
      const bytes = binary
        ? new Uint8Array(event.data as ArrayBuffer)
        : new TextEncoder().encode(event.data as string);
      queued += bytes.length;
      if (bytes.length > PREVIEW_CHUNK || queued > 1024 * 1024) {
        close();
        return;
      }
      chain = chain
        .then(async () => {
          if (closed) return;
          await getPreview(this.env, input.id);
          await this.api(`/api/previews/${input.id}/ws/${opened.id}/send`, {
            data: bytesToBase64(bytes),
            binary,
          });
        })
        .catch(close)
        .finally(() => {
          queued -= bytes.length;
        });
      this.ctx.waitUntil(chain);
    });
    this.ctx.waitUntil(
      (async () => {
        try {
          while (!closed) {
            await getPreview(this.env, input.id);
            const batch: PreviewFrames = await this.api(
              `/api/previews/${input.id}/ws/${opened.id}/read`,
            );
            // Recheck after the bounded long poll, so sign-out/revocation closes idle sockets too.
            await getPreview(this.env, input.id);
            if (closed) break;
            for (const frame of batch.frames) {
              const bytes = base64ToBytes(frame.data);
              if (bytes.length > PREVIEW_CHUNK) throw new Error('Preview message too large');
              socket.send(
                frame.binary
                  ? bytes.buffer
                  : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
              );
            }
            if (batch.closed) {
              close();
              break;
            }
          }
        } catch {
          close();
        }
      })(),
    );
    const headers = new Headers();
    if (opened.protocol) headers.set('Sec-WebSocket-Protocol', opened.protocol);
    return new Response(null, { status: 101, webSocket: pair[0], headers });
  }
}
