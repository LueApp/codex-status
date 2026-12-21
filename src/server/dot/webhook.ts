import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

export const signingKey = z
  .string()
  .regex(/^whsec_[a-zA-Z0-9+/]{32,86}={0,2}$/)
  .refine((s) => {
    const value = s.slice(6),
      bytes = Buffer.from(value, 'base64');
    return bytes.length >= 24 && bytes.length <= 64 && bytes.toString('base64') === value;
  });
export function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface Packet {
  body: string;
  headers: Record<string, string>;
}
export type Post = (url: URL, packet: Packet) => Promise<{ status: number; body: string }>;

export function signed(
  sub: string,
  id: string,
  value: object,
  keys: string[],
  now: number,
): Packet {
  const body = JSON.stringify(value),
    time = String(Math.floor(now / 1000));
  // Standard Webhooks v1. Sign and send exactly the same UTF-8 string.
  const signatures = keys.map(
    (key) =>
      'v1,' +
      createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
        .update(id + '.' + time + '.' + body)
        .digest('base64'),
  );
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': time,
      'webhook-signature': signatures.join(' '),
      'x-mcp-subscription-id': sub,
    },
  };
}

export function callback(raw: string) {
  const url = new URL(raw);
  // Private pilot. Only allow ChatGPT/OpenAI HTTPS endpoints on port 443.
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    raw.includes('#') ||
    !/(^|\.)(chatgpt|openai)\.com$/.test(url.hostname)
  )
    throw Error('Invalid destination');
  return url;
}

const denied = new BlockList();
for (const range of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]) {
  const [addr, bits] = range.split('/');
  denied.addSubnet(addr, Number(bits), addr.includes(':') ? 'ipv6' : 'ipv4');
}
const unicast = new BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
export function isPublic(ip: string) {
  if (isIP(ip) === 4) return !denied.check(ip, 'ipv4');
  return (
    isIP(ip) === 6 && !ip.includes('%') && unicast.check(ip, 'ipv6') && !denied.check(ip, 'ipv6')
  );
}

// A fresh lookup on each connection, no HTTP proxy, no redirects. Dial only the
// validated numeric address, keeping the original hostname for TLS and Host.
export const post: Post = async (url, packet) => {
  callback(url.href);
  const signal = AbortSignal.timeout(10_000);
  const answers = await Promise.race([
    lookup(url.hostname, { all: true, order: 'ipv4first' }),
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    ),
  ]);
  if (!answers.length || answers.some((x) => !isPublic(x.address)))
    throw Error('Non-public destination');
  return postPinned(url, packet, answers[0].address, signal);
};
export function postPinned(
  url: URL,
  packet: Packet,
  ip: string,
  signal: AbortSignal,
  testCA?: Buffer,
  port = 443,
): ReturnType<Post> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: ip,
        port,
        servername: url.hostname,
        ca: testCA,
        rejectUnauthorized: true,
        path: url.pathname + url.search,
        method: 'POST',
        signal,
        agent: false,
        headers: { ...packet.headers, host: url.host },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 8192) res.destroy(Error('Oversize response'));
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end(packet.body);
  });
}
