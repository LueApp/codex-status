import { blocked, hash, HttpError, type Env } from './common.js';
import { previewCookieName } from '../src/shared/preview.js';

export interface PreviewGrant {
  id: string;
  device_id: string;
  session_hash: string;
  user_id: string;
  origin: string;
  initial_path: string;
  bootstrap_hash: string | null;
  bootstrap_expires_at: number;
  cookie_hash: string | null;
  expires_at: number;
}
export function previewDomain(env: Env) {
  const domain = env.PREVIEW_DOMAIN?.trim().toLowerCase();
  if (!domain) return null;
  const app = new URL(env.APP_ORIGIN);
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(domain) ||
    // The dashboard itself is not a child of this suffix. Its generated preview
    // subdomains remain separate origins; broader parents could capture it.
    app.hostname.endsWith('.' + domain)
  )
    throw new HttpError(503, 'Configure a separate wildcard domain for previews.');
  return domain;
}
export function isPreviewHost(url: URL, env: Env) {
  return (
    !!env.PREVIEW_DOMAIN && url.hostname.endsWith('.' + env.PREVIEW_DOMAIN.trim().toLowerCase())
  );
}
export function previewOrigin(env: Env, id: string) {
  const domain = previewDomain(env);
  if (!domain)
    throw new HttpError(
      503,
      'The website owner must configure the preview domain first. See the preview setup guide.',
    );
  const app = new URL(env.APP_ORIGIN);
  return `${app.protocol}//${id}.${domain}${app.port ? ':' + app.port : ''}`;
}
export async function getPreview(env: Env, id: string): Promise<PreviewGrant> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new HttpError(404, 'Preview unavailable.');
  const row = await env.ACCOUNT_DB.prepare(
    'SELECT previews.* FROM previews JOIN sessions ON sessions.hash=previews.session_hash JOIN devices ON devices.id=previews.device_id WHERE previews.id=? AND previews.expires_at>? AND sessions.expires_at>? AND devices.revoked_at IS NULL AND devices.owner_id=previews.user_id AND sessions.user_id=previews.user_id',
  )
    .bind(id, Date.now(), Date.now())
    .first<PreviewGrant>();
  if (!row || blocked(env, row.user_id))
    throw new HttpError(410, 'Preview closed or expired. Open the link again from Codex Status.');
  return row;
}
export async function authenticatedPreview(req: Request, env: Env, id: string) {
  const grant = await getPreview(env, id);
  const origin = previewOrigin(env, id);
  if (new URL(req.url).origin !== origin) throw new HttpError(403, 'Invalid preview origin.');
  if (req.headers.has('Origin') && req.headers.get('Origin') !== origin)
    throw new HttpError(403, 'Preview requests must come from their own page.');
  if (!['GET', 'HEAD'].includes(req.method) && req.headers.get('Origin') !== origin)
    throw new HttpError(403, 'Preview changes require their own page’s origin.');
  const site = req.headers.get('Sec-Fetch-Site');
  if (site && !['same-origin', 'none'].includes(site))
    throw new HttpError(403, 'Cross-origin preview requests are blocked.');
  const name = previewCookieName(origin.startsWith('https:'));
  const cookie = req.headers
    .get('Cookie')
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(name + '='))
    ?.slice(name.length + 1);
  if (
    !cookie ||
    !/^[a-f0-9]{64}$/.test(cookie) ||
    !grant.cookie_hash ||
    (await hash(cookie)) !== grant.cookie_hash
  )
    throw new HttpError(401, 'Open this preview from your signed-in Codex Status dashboard.');
  return grant;
}
export async function previewAPI(
  env: Env,
  deviceId: string,
  path: string,
  body: unknown = {},
  signal?: AbortSignal,
) {
  const response = await env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(deviceId)).fetch(
    'https://relay/internal/request',
    {
      method: 'POST',
      signal,
      body: JSON.stringify({ method: 'POST', path, body: JSON.stringify(body) }),
    },
  );
  const value: any = await response.json();
  if (!response.ok)
    throw new HttpError(response.status, value.error ?? 'The preview PC is unavailable.');
  return value;
}
