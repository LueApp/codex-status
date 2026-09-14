import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function localRelay(
  directory: string,
  enrollmentKey: string,
  port = 0,
  assets = false,
) {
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
    bindings: { RELAY_ENROLLMENT_KEY: enrollmentKey },
    durableObjects: { REMOTE_RELAY: { className: 'RemoteRelay', useSQLite: true } },
    ...(assets
      ? {
          assets: {
            directory: resolve('site-dist'),
            binding: 'ASSETS',
            run_worker_first: ['/remote/*', '/api/*'],
            routerConfig: { has_user_worker: true },
          },
        }
      : {}),
    log: new Log(LogLevel.ERROR),
    cf: false,
  });
  options.resourcePersistencePath = directory;
  options.telemetry = { enabled: false };
  const mf = new Miniflare(options);
  const origin = (await mf.ready).origin;
  return { mf, origin };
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
