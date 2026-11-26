import type { LimitScope } from '../src/shared/remote.js';
import { sessionLifetimeSeconds, sessionRenewWindowSeconds } from '../src/shared/session.js';

export interface Env {
  ACCOUNT_DB: D1Database;
  MACHINE_RELAY: DurableObjectNamespace;
  ASSETS: Fetcher;
  APP_ORIGIN: string;
  PREVIEW_DOMAIN?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  MAX_ACCOUNTS?: string;
  MAX_MACHINES?: string;
  MAX_MACHINES_PER_USER?: string;
  DAILY_RELAY_REQUESTS?: string;
  DAILY_RELAY_BYTES?: string;
  BLOCKED_GITHUB_IDS?: string;
}
export interface User {
  id: string;
  login: string;
}
export interface AccountSession extends User {
  sessionHash: string;
  expiresAt: number;
}
export interface Device {
  id: string;
  owner_id: string;
  name: string;
  agent_hash: string;
  pairing_id: string;
  created_at: number;
  revoked_at: number | null;
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export class RelayLimit extends HttpError {
  constructor(
    message: string,
    readonly scope: LimitScope,
    readonly retryAt: number,
  ) {
    super(429, message);
  }
  response() {
    return json({ error: this.message, scope: this.scope, retryAt: this.retryAt }, 429, {
      'Retry-After': String(Math.max(1, Math.ceil((this.retryAt - Date.now()) / 1000))),
    });
  }
}
export const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
export const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { ...headers, ...extra } });
export function random(bytes = 32) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}
export async function hash(value: string) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}
export function limit(value: string | undefined, fallback: number, max = 100000000000) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || +value < 1 || +value > max)
    throw new HttpError(503, 'Invalid service limit configuration');
  return +value;
}
export function blocked(env: Env, id: string) {
  return (env.BLOCKED_GITHUB_IDS ?? '')
    .split(',')
    .map((v) => v.trim())
    .includes(id.replace(/^github:/, ''));
}
export function configured(env: Env) {
  return !!env.GITHUB_CLIENT_ID && !!env.GITHUB_CLIENT_SECRET && !!env.ACCOUNT_DB;
}
export function assertConfigured(env: Env) {
  if (!configured(env))
    throw new HttpError(
      503,
      'The website owner must configure GitHub sign-in and the account database first.',
    );
}
export function assertOrigin(req: Request, env: Env) {
  const url = new URL(req.url),
    canonical = new URL(env.APP_ORIGIN);
  if (
    canonical.origin !== env.APP_ORIGIN ||
    (canonical.protocol !== 'https:' &&
      !(canonical.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(canonical.hostname)))
  )
    throw new HttpError(503, 'Invalid website origin configuration');
  if (
    url.origin !== env.APP_ORIGIN ||
    (req.headers.has('Origin') && req.headers.get('Origin') !== env.APP_ORIGIN)
  )
    throw new HttpError(403, 'Website origin is not authorized');
}
export function csrf(req: Request, env: Env) {
  if (req.headers.get('Origin') !== env.APP_ORIGIN || req.headers.get('X-Codex-Status') !== '1')
    throw new HttpError(403, 'Explicit same-origin application request required');
}
export function cookieName(env: Env, name: string) {
  return `${env.APP_ORIGIN.startsWith('https:') ? '__Host-' : 'dev_'}codex_${name}`;
}
export function cookie(env: Env, name: string, value: string, seconds: number, lax = false) {
  return `${cookieName(env, name)}=${value}; Path=/; HttpOnly; SameSite=${lax ? 'Lax' : 'Strict'}; Max-Age=${seconds}${env.APP_ORIGIN.startsWith('https:') ? '; Secure' : ''}`;
}
export function readCookie(req: Request, env: Env, name: string) {
  return (
    req.headers
      .get('Cookie')
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(cookieName(env, name) + '='))
      ?.split('=')[1] ?? ''
  );
}
export async function bodyText(req: Request, maximum = 256 * 1024) {
  if (!req.body) return '';
  const reader = req.body.getReader(),
    parts: Uint8Array[] = [];
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 10000);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (timedOut) throw new HttpError(408, 'Request upload timed out. Try again.');
      if (done) break;
      length += value.length;
      if (length > maximum) throw new HttpError(413, 'Request is too large');
      parts.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } finally {
    clearTimeout(deadline);
    await reader.cancel().catch(() => {});
  }
}
export async function body(req: Request) {
  let value: unknown;
  try {
    value = JSON.parse(await bodyText(req, 8192));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'Invalid request');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'Invalid request');
  return value as Record<string, unknown>;
}
export function field(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new HttpError(400, 'Invalid request');
  return value;
}
export async function rate(
  env: Env,
  key: string,
  maximum: number,
  windowMs = 60000,
  scope: LimitScope = 'account',
) {
  const now = Date.now(),
    bucket = Math.floor(now / windowMs);
  // Only hashes of client/IP identifiers are stored, and expired counters are pruned.
  const id = `${await hash(key)}:${bucket}`;
  const result = await env.ACCOUNT_DB.prepare(
    'INSERT INTO rate_limits VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET count=count+excluded.count RETURNING count',
  )
    .bind(id, 1, (bucket + 1) * windowMs)
    .first<{ count: number }>();
  if (!result || result.count > maximum)
    throw new RelayLimit(
      windowMs === 86400000 ? 'Daily relay request limit reached.' : 'Request rate limit reached.',
      scope,
      (bucket + 1) * windowMs,
    );
}
export async function prune(env: Env) {
  const now = Date.now();
  await env.ACCOUNT_DB.batch([
    env.ACCOUNT_DB.prepare('DELETE FROM previews WHERE expires_at<=?').bind(now),
    env.ACCOUNT_DB.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(now),
    env.ACCOUNT_DB.prepare('DELETE FROM oauth_states WHERE expires_at<=?').bind(now),
    env.ACCOUNT_DB.prepare(
      "DELETE FROM pairings WHERE expires_at<=? AND (status!='approved' OR created_at<?)",
    ).bind(now, now - 86400000),
    env.ACCOUNT_DB.prepare('DELETE FROM rate_limits WHERE expires_at<=?').bind(now),
    env.ACCOUNT_DB.prepare('DELETE FROM devices WHERE revoked_at<?').bind(now - 30 * 86400000),
  ]);
}
export async function session(req: Request, env: Env): Promise<AccountSession | null> {
  const raw = readCookie(req, env, 'account');
  if (!/^[a-f0-9]{64}$/.test(raw)) return null;
  const sessionHash = await hash(raw);
  const user = await env.ACCOUNT_DB.prepare(
    'SELECT users.id,users.login,sessions.expires_at AS expiresAt FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.hash=? AND sessions.expires_at>?',
  )
    .bind(sessionHash, Date.now())
    .first<User & { expiresAt: number }>();
  return user && !blocked(env, user.id) ? { ...user, sessionHash } : null;
}
export async function renewAccountSession(
  req: Request,
  env: Env,
  user: AccountSession,
  response: Response,
) {
  const now = Date.now();
  if (!response.ok || user.expiresAt - now > sessionRenewWindowSeconds * 1000) return response;
  try {
    // Update only a still-valid, unchanged record. Sign-out and expiry must win.
    const renewed = await env.ACCOUNT_DB.prepare(
      'UPDATE sessions SET expires_at=? WHERE hash=? AND expires_at=? AND expires_at>?',
    )
      .bind(now + sessionLifetimeSeconds * 1000, user.sessionHash, user.expiresAt, now)
      .run();
    if (!renewed.meta.changes) return response;
    const result = new Response(response.body, response);
    result.headers.append(
      'Set-Cookie',
      cookie(env, 'account', readCookie(req, env, 'account'), sessionLifetimeSeconds),
    );
    return result;
  } catch {
    // A renewal failure must not hide an acknowledged machine command.
    return response;
  }
}
export async function requireUser(req: Request, env: Env) {
  const user = await session(req, env);
  if (!user) throw new HttpError(401, 'Sign in to your account to continue.');
  return user;
}
export async function ownedDevice(env: Env, id: string, user: User) {
  const device = await env.ACCOUNT_DB.prepare(
    'SELECT * FROM devices WHERE id=? AND owner_id=? AND revoked_at IS NULL',
  )
    .bind(id, user.id)
    .first<Device>();
  if (!device || blocked(env, user.id))
    throw new HttpError(404, 'Machine is unavailable or does not belong to your account.');
  return device;
}
