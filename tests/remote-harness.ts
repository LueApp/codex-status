import {
  Miniflare,
  convertV4MiniflareOptions,
  Log,
  LogLevel,
  Response as WorkerResponse,
} from 'miniflare';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

export interface FixtureUser {
  id: number;
  login: string;
}
export function githubFixture() {
  const codes = new Map<string, { user: FixtureUser; challenge: string; redirect: string }>(),
    tokens = new Map<string, FixtureUser>();
  let exchanges = 0;
  const requests: string[] = [];
  return {
    get exchanges() {
      return exchanges;
    },
    get requests() {
      return requests;
    },
    authorize(url: string, user: FixtureUser) {
      const request = new URL(url);
      if (
        request.origin !== 'https://github.com' ||
        request.searchParams.get('code_challenge_method') !== 'S256' ||
        request.searchParams.get('scope') !== '' ||
        request.searchParams.get('client_id') !== 'fixture-client'
      )
        throw new Error('Invalid OAuth authorization request');
      const code = randomUUID();
      codes.set(code, {
        user,
        challenge: request.searchParams.get('code_challenge')!,
        redirect: request.searchParams.get('redirect_uri')!,
      });
      const callback = new URL(request.searchParams.get('redirect_uri')!);
      callback.search = new URLSearchParams({
        code,
        state: request.searchParams.get('state')!,
      }).toString();
      return callback.href;
    },
    async fetch(request: {
      url: string;
      headers: { get: (key: string) => string | null };
      text: () => Promise<string>;
    }) {
      requests.push(new URL(request.url).origin + new URL(request.url).pathname);
      if (request.url === 'https://github.com/login/oauth/access_token') {
        const form = new URLSearchParams(await request.text()),
          code = form.get('code') ?? '',
          entry = codes.get(code);
        codes.delete(code);
        exchanges++;
        if (
          !entry ||
          form.get('client_secret') !== 'fixture-client-secret' ||
          form.get('redirect_uri') !== entry.redirect ||
          createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url') !== entry.challenge
        )
          return WorkerResponse.json({ error: 'invalid_grant' }, { status: 401 });
        const token = 'fixture-provider-token-' + randomUUID();
        tokens.set(token, entry.user);
        return WorkerResponse.json({ access_token: token, scope: '' });
      }
      if (request.url === 'https://api.github.com/user') {
        const user = tokens.get(
          (request.headers.get('Authorization') ?? '').replace('Bearer ', ''),
        );
        return WorkerResponse.json(user ?? { error: 'unauthorized' }, { status: user ? 200 : 401 });
      }
      throw new Error('Unexpected outbound request in local OAuth fixture');
    },
  };
}
export async function localRelay(
  directory: string,
  github: ReturnType<typeof githubFixture>,
  port = 0,
  assets = false,
  overrides: Record<string, string> = {},
) {
  if (!port) {
    const socket = createServer();
    await new Promise<void>((r) => socket.listen(0, '127.0.0.1', r));
    port = (socket.address() as { port: number }).port;
    await new Promise<void>((r) => socket.close(() => r()));
  }
  const bundle = await build({
    entryPoints: ['worker/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    write: false,
  });
  const options = convertV4MiniflareOptions({
    name: 'codex-status-remote-test',
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-09-13',
    host: '127.0.0.1',
    port,
    bindings: {
      APP_ORIGIN: `http://127.0.0.1:${port}`,
      GITHUB_CLIENT_ID: 'fixture-client',
      GITHUB_CLIENT_SECRET: 'fixture-client-secret',
      ...overrides,
    },
    d1Databases: { ACCOUNT_DB: 'account-db' },
    durableObjects: { MACHINE_RELAY: { className: 'MachineRelay', useSQLite: true } },
    ...(assets
      ? {
          assets: {
            directory: resolve('site-dist'),
            binding: 'ASSETS',
            run_worker_first: true,
            routerConfig: { has_user_worker: true },
          },
        }
      : {}),
    outboundService: (request) => github.fetch(request),
    log: new Log(LogLevel.ERROR),
    cf: false,
  });
  options.resourcePersistencePath = directory;
  options.telemetry = { enabled: false };
  const mf = new Miniflare(options),
    origin = (await mf.ready).origin;
  const db = await mf.getD1Database('ACCOUNT_DB');
  try {
    await db.batch(
      readdirSync('worker/migrations')
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .map((name) => readFileSync(`worker/migrations/${name}`, 'utf8'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((sql) => db.prepare(sql)),
    );
  } catch (e) {
    await mf.dispose();
    throw e;
  }
  return { mf, origin, db };
}
export async function login(
  origin: string,
  github: ReturnType<typeof githubFixture>,
  user: FixtureUser,
) {
  const start = await fetch(origin + '/auth/github/start', { redirect: 'manual' });
  if (start.status !== 302)
    throw new Error('OAuth start failed: ' + start.status + ' ' + (await start.text()));
  const oauthCookie = start.headers.get('set-cookie')!.split(';')[0],
    callback = github.authorize(start.headers.get('location')!, user);
  const response = await fetch(callback, { redirect: 'manual', headers: { Cookie: oauthCookie } });
  const cookie = response.headers
    .getSetCookie()
    .find((v) => v.startsWith('dev_codex_account='))
    ?.split(';')[0];
  if (!cookie)
    throw new Error(
      'OAuth callback failed: ' + response.status + ' ' + response.headers.get('location'),
    );
  return cookie;
}
export async function until(check: () => boolean | Promise<boolean>, message: string) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(message);
}
export function post(origin: string, path: string, body: unknown, cookie = '') {
  return fetch(origin + path, {
    method: 'POST',
    headers: {
      Origin: origin,
      'X-Codex-Status': '1',
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
}
export async function read(origin: string, path: string, cookie = '') {
  const response = await fetch(origin + path, {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(15000),
  });
  return new Response(await response.arrayBuffer(), response);
}
