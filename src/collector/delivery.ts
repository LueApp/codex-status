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
  async post(path: string, body: unknown) {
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
    if (!response.ok) throw new Error(`Backend HTTP ${response.status}`); // Never include response bodies or credentials.
    return response;
  }
  async heartbeat() {
    await this.post('/api/ingest/heartbeat', {
      machine: this.config.machine,
      ...this.spool.stats(),
    });
  }
  async flush() {
    const batch = this.spool.batch();
    if (!batch.length) return 0;
    const response = await this.post('/api/ingest/events', { events: batch });
    const body: unknown = await response.json();
    const acknowledged = (body as { acknowledged?: unknown })?.acknowledged;
    if (
      !Array.isArray(acknowledged) ||
      acknowledged.length !== batch.length ||
      batch.some((e) => !acknowledged.includes(e.id))
    )
      throw new Error('Backend acknowledgment mismatch');
    this.spool.ack(batch.map((e) => e.id));
    return batch.length;
  }
}
