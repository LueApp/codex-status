import { rejectionSchema } from '../shared/delivery.js';
import { Spool } from './spool.js';
export interface DeliveryConfig {
  url: string;
  id: string;
  token: string;
  machine: string;
  cfClientId?: string;
  cfClientSecret?: string;
}
export class Delivery {
  constructor(
    private spool: Spool,
    private config: DeliveryConfig,
    private transport: typeof fetch = fetch,
  ) {
    const url = new URL(config.url);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
      throw new Error('Use a bare backend origin without credentials, paths or query strings');
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
      throw new Error('Collectors require HTTPS except on loopback');
    if (!config.id || config.token.length < 32) throw new Error('Configure collector ID and token');
    if (!!config.cfClientId !== !!config.cfClientSecret)
      throw new Error('Set both Cloudflare service token fields');
  }
  async post(path: string, body: unknown, allowConflict = false) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.config.token}`,
      'X-Collector-Id': this.config.id,
    };
    if (this.config.cfClientId) {
      headers['CF-Access-Client-Id'] = this.config.cfClientId;
      headers['CF-Access-Client-Secret'] = this.config.cfClientSecret!;
    }
    const response = await this.transport(new URL(path, this.config.url), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok && !(allowConflict && response.status === 409))
      throw new Error(`Backend HTTP ${response.status}`); // Never include response bodies or credentials.
    return response;
  }
  async heartbeat() {
    await this.post('/api/ingest/heartbeat', {
      machine: this.config.machine,
      ...this.spool.stats(),
    });
  }
  async flush() {
    return this.spool.deliver(this.config.id, async (batch, batchId) => {
      const response = await this.post('/api/ingest/events', { events: batch, batchId }, true);
      const body = await response.json().catch(() => null);
      if (response.status === 409) {
        const rejection = rejectionSchema.safeParse(body?.rejection);
        if (!rejection.success || body.acknowledged !== undefined || body.accepted !== undefined)
          throw new Error('Backend HTTP 409');
        return rejection.data;
      }
      if (body?.rejection !== undefined) throw new Error('Backend acknowledgment mismatch');
      return { acknowledged: body?.acknowledged };
    });
  }
}
