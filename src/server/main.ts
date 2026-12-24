import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { installedUsageWidget } from './usage-widget.js';
import { installedServiceUpdater } from './service-update.js';
import { buildApp } from './app.js';
import { seedDemo, demoHeartbeat } from './demo-data.js';

process.umask(0o077);

const mode = process.env.AUTH_MODE ?? 'local';
if (mode !== 'local' && mode !== 'cloudflare') throw new Error('Invalid AUTH_MODE');
const host = process.env.HOST ?? '127.0.0.1';
let collectors: Record<string, string>;
try {
  const parsed: unknown = JSON.parse(process.env.COLLECTOR_TOKENS ?? '{}');
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== 'string')
  )
    throw new Error();
  collectors = parsed as Record<string, string>;
} catch {
  throw new Error(
    'Invalid COLLECTOR_TOKENS: expected a JSON object mapping collector IDs to tokens',
  );
}
if (
  mode === 'local' &&
  !['127.0.0.1', '::1', 'localhost'].includes(host) &&
  process.env.ALLOW_CONTAINER_BIND !== '1'
)
  throw new Error(
    'Local mode binds to loopback; container binding requires ALLOW_CONTAINER_BIND=1',
  );
const { app, store } = await buildApp({
  mode,
  // Only loopback installations can consult the owner's grant-specific CLI policy.
  artifactHandoff:
    mode === 'local' && ['127.0.0.1', '::1', 'localhost'].includes(host) ? 'owner' : undefined,
  serviceUpdater: mode === 'local' ? installedServiceUpdater() : undefined,
  dbPath: process.env.DB_PATH ?? './data/dashboard.sqlite',
  runSummary: {
    keyFile:
      process.env.CODEX_STATUS_SUMMARY_KEY_FILE ||
      resolve(homedir(), '.config/codex-status/openai-summary.key'),
    model: process.env.CODEX_STATUS_SUMMARY_MODEL || 'gpt-6-luna',
  },
  webRoot: resolve('web-dist'),
  viewerPassword: process.env.VIEWER_PASSWORD ?? '',
  sessionSecret: process.env.SESSION_SECRET ?? '',
  collectors,
  cfIssuer: process.env.CF_ACCESS_ISSUER,
  cfViewerAudience: process.env.CF_VIEWER_AUD,
  cfIngestAudience: process.env.CF_INGEST_AUD,
  secureCookie: process.env.COOKIE_SECURE === '1',
  allowedOrigins: JSON.parse(process.env.ALLOWED_ORIGINS ?? '[]'),
  allowedHosts: JSON.parse(process.env.ALLOWED_HOSTS ?? '[]'),
  operatorEmails: JSON.parse(process.env.OPERATOR_EMAILS ?? '[]'),
  pairingPath: process.env.PAIRING_PATH,
  usage:
    process.env.EXECUTION_ENABLED === '1'
      ? {
          directory: resolve(dirname(process.env.DB_PATH ?? './data/dashboard.sqlite'), 'usage'),
          configureWidget: mode === 'local' ? installedUsageWidget() : undefined,
        }
      : undefined,
  execution: {
    enabled: process.env.EXECUTION_ENABLED === '1',
    maxConcurrentRuns:
      process.env.MAX_CONCURRENT_RUNS === undefined
        ? undefined
        : Number(process.env.MAX_CONCURRENT_RUNS),
    collectorId: process.env.LOCAL_COLLECTOR_ID ?? 'local',
    collectorToken: collectors[process.env.LOCAL_COLLECTOR_ID ?? 'local'] ?? '',
    spoolPath: resolve(process.env.SPOOL_PATH ?? './data/collector.sqlite'),
    machine: process.env.MACHINE_NAME ?? 'local-machine',
    backendUrl: `http://127.0.0.1:${process.env.PORT ?? 4310}`,
  },
});
if (process.env.ENABLE_DEMO === '1') {
  seedDemo(store);
  const demoTimer = setInterval(() => demoHeartbeat(store), 10000);
  app.addHook('onClose', async () => clearInterval(demoTimer));
}
await app.listen({ host, port: Number(process.env.PORT ?? 4310) });
console.log(
  `Codex Status listening on ${host}:${process.env.PORT ?? 4310} (${mode} authentication)`,
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
