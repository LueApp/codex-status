import {
  assertConfigured,
  blocked,
  cookie,
  field,
  hash,
  headers,
  HttpError,
  limit,
  random,
  rate,
  readCookie,
  type Env,
} from './common.js';
import { sessionLifetimeSeconds } from '../src/shared/session.js';

export async function oauth(req: Request, env: Env): Promise<Response> {
  assertConfigured(env);
  const url = new URL(req.url),
    callback = `${env.APP_ORIGIN}/auth/github/callback`;
  await rate(env, 'oauth-global-daily', 2000, 86400000);
  await rate(env, `login:${req.headers.get('CF-Connecting-IP') ?? 'unknown'}`, 15);
  if (url.pathname === '/auth/github/start') {
    const state = random(),
      verifier = random();
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    );
    const challenge = btoa(String.fromCharCode(...digest))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    const now = Date.now();
    const saved = await env.ACCOUNT_DB.prepare(
      'INSERT INTO oauth_states SELECT ?,?,? WHERE (SELECT COUNT(*) FROM oauth_states WHERE expires_at>?)<1000',
    )
      .bind(await hash(state), verifier, now + 600000, now)
      .run();
    if (!saved.meta.changes)
      throw new HttpError(429, 'Too many sign-in requests. Try again later.');
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!,
      redirect_uri: callback,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: '',
      prompt: 'select_account',
    }).toString();
    return new Response(null, {
      status: 302,
      headers: {
        ...headers,
        Location: authorize.href,
        'Set-Cookie': cookie(env, 'oauth', state, 600, true),
      },
    });
  }
  const failure = () =>
    new Response(null, {
      status: 302,
      headers: {
        ...headers,
        Location: '/?signin=failed#remote',
        'Set-Cookie': cookie(env, 'oauth', '', 0, true),
      },
    });
  try {
    const state = field(url.searchParams.get('state'), /^[a-f0-9]{64}$/);
    if (readCookie(req, env, 'oauth') !== state) return failure();
    const pending = await env.ACCOUNT_DB.prepare(
      'DELETE FROM oauth_states WHERE hash=? AND expires_at>? RETURNING verifier',
    )
      .bind(await hash(state), Date.now())
      .first<{ verifier: string }>();
    if (!pending) return failure();
    const code = field(url.searchParams.get('code'), /^[A-Za-z0-9_-]{1,512}$/);
    const exchange = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID!,
        client_secret: env.GITHUB_CLIENT_SECRET!,
        code,
        redirect_uri: callback,
        code_verifier: pending.verifier,
      }),
    });
    const token = (await exchange.json()) as { access_token?: unknown; scope?: string };
    if (!exchange.ok || typeof token.access_token !== 'string' || token.access_token.length > 2048)
      return failure();
    const identity = await fetch('https://api.github.com/user', {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'codex-status',
      },
    });
    const profile = (await identity.json()) as { id?: number; login?: string };
    // Provider tokens are used only to identify the user; never persisted or sent to the PC/browser.
    if (
      !identity.ok ||
      !Number.isSafeInteger(profile.id) ||
      profile.id! <= 0 ||
      typeof profile.login !== 'string' ||
      !/^[A-Za-z0-9-]{1,100}$/.test(profile.login)
    )
      return failure();
    const id = `github:${profile.id}`;
    if (blocked(env, id)) return failure();
    await env.ACCOUNT_DB.prepare(
      'INSERT INTO users SELECT ?,?,? WHERE (SELECT COUNT(*) FROM users)<? ON CONFLICT(id) DO UPDATE SET login=excluded.login',
    )
      .bind(id, profile.login, Date.now(), limit(env.MAX_ACCOUNTS, 100, 10000))
      .run();
    // Existing users can still sign in when registration capacity is full.
    const exists = await env.ACCOUNT_DB.prepare('SELECT id FROM users WHERE id=?').bind(id).first();
    if (!exists) return failure();
    await env.ACCOUNT_DB.prepare('UPDATE users SET login=? WHERE id=?')
      .bind(profile.login, id)
      .run();
    const raw = random();
    await env.ACCOUNT_DB.batch([
      env.ACCOUNT_DB.prepare(
        'DELETE FROM sessions WHERE hash IN (SELECT hash FROM sessions WHERE user_id=? ORDER BY expires_at DESC LIMIT -1 OFFSET 9)',
      ).bind(id),
      env.ACCOUNT_DB.prepare('INSERT INTO sessions VALUES (?,?,?)').bind(
        await hash(raw),
        id,
        Date.now() + sessionLifetimeSeconds * 1000,
      ),
    ]);
    const responseHeaders = new Headers({ ...headers, Location: '/#remote' });
    responseHeaders.append('Set-Cookie', cookie(env, 'account', raw, sessionLifetimeSeconds));
    responseHeaders.append('Set-Cookie', cookie(env, 'oauth', '', 0, true));
    return new Response(null, { status: 302, headers: responseHeaders });
  } catch {
    return failure();
  }
}
