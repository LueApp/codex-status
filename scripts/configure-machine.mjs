import { homedir, hostname } from 'node:os';
import { resolve, join } from 'node:path';
import { existsSync, readFileSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';

process.umask(0o077);
const [originText = '', portText = '', pairHash = ''] = process.argv.slice(2);
const installRoot = process.env.CODEX_STATUS_INSTALL_ROOT;
const configDir = installRoot
  ? resolve(installRoot, 'config')
  : join(homedir(), '.config', 'codex-status');
const dataDir = installRoot
  ? resolve(installRoot, 'data')
  : join(homedir(), '.local', 'share', 'codex-status');
mkdirSync(configDir, { recursive: true, mode: 0o700 });
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const serverPath = join(configDir, 'service.env'),
  collectorPath = join(configDir, 'collector.env');
const previous = existsSync(serverPath) ? parseEnv(readFileSync(serverPath, 'utf8')) : {};
const collector = existsSync(collectorPath) ? parseEnv(readFileSync(collectorPath, 'utf8')) : {};
let origin = '';
if (originText) {
  const u = new URL(originText);
  if (
    u.origin !== originText ||
    u.username ||
    u.password ||
    (u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
  )
    throw new Error('Use an HTTPS website origin or loopback preview');
  origin = u.origin;
}
const port = Number(portText || previous.PORT || 4310);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('Use a port from 1024 to 65535');
const random = () => randomBytes(32).toString('hex');
const parsePrivate = (value, fallback) => {
  try {
    return JSON.parse(value || fallback);
  } catch {
    throw new Error('Invalid private service configuration; inspect it on the machine.');
  }
};
if (pairHash && (!origin || !/^[a-f0-9]{64}$/.test(pairHash)))
  throw new Error('Invalid pairing setup');
const tokens = parsePrivate(previous.COLLECTOR_TOKENS, '{}'),
  id = previous.LOCAL_COLLECTOR_ID || collector.COLLECTOR_ID || 'local';
const token = tokens[id] || collector.COLLECTOR_TOKEN || random();
const allowed = [
  ...new Set([...parsePrivate(previous.ALLOWED_ORIGINS, '[]'), ...(origin ? [origin] : [])]),
];
const server = {
  ...previous,
  HOST: previous.HOST || '127.0.0.1',
  PORT: String(port),
  AUTH_MODE: previous.AUTH_MODE || 'local',
  VIEWER_PASSWORD: previous.VIEWER_PASSWORD || random(),
  SESSION_SECRET: previous.SESSION_SECRET || random(),
  COLLECTOR_TOKENS: JSON.stringify({ ...tokens, [id]: token }),
  DB_PATH: join(dataDir, 'dashboard.sqlite'),
  SPOOL_PATH: join(dataDir, 'collector.sqlite'),
  PAIRING_PATH: join(dataDir, 'pairing.json'),
  LOCAL_COLLECTOR_ID: id,
  MACHINE_NAME: previous.MACHINE_NAME || hostname(),
  EXECUTION_ENABLED: '1',
  ALLOWED_ORIGINS: JSON.stringify(allowed),
  ALLOWED_HOSTS: previous.ALLOWED_HOSTS || '[]',
  ENABLE_DEMO: '0',
  COOKIE_SECURE: previous.COOKIE_SECURE || '0',
};
const client = {
  ...collector,
  DASHBOARD_URL: `http://127.0.0.1:${port}`,
  COLLECTOR_ID: id,
  COLLECTOR_TOKEN: token,
  MACHINE_NAME: server.MACHINE_NAME,
  SPOOL_PATH: server.SPOOL_PATH,
  CAPTURE_OUTPUT: collector.CAPTURE_OUTPUT || '0',
  MAX_OUTPUT_CHARS: collector.MAX_OUTPUT_CHARS || '4000',
  SYNC_SESSIONS: '1',
};
// Env values are configuration, not shell source. Reject line breaks and delimiters.
const encode = (values) =>
  Object.entries(values)
    .map(([key, value]) => {
      if (/[\r\n']/.test(String(value)))
        throw new Error('Configuration contains an unsupported env delimiter');
      return `${key}='${value}'`;
    })
    .join('\n') + '\n';
writeFileSync(serverPath, encode(server), { mode: 0o600 });
writeFileSync(collectorPath, encode(client), { mode: 0o600 });
chmodSync(serverPath, 0o600);
chmodSync(collectorPath, 0o600);
const network = Object.fromEntries(
  [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
  ]
    .filter((key) => process.env[key])
    .map((key) => [key, process.env[key]]),
);
if (Object.keys(network).length)
  writeFileSync(join(configDir, 'network.env'), encode(network), { mode: 0o600 });
if (pairHash) {
  if (!origin || !/^[a-f0-9]{64}$/.test(pairHash)) throw new Error('Invalid pairing setup');
  writeFileSync(
    server.PAIRING_PATH,
    JSON.stringify({ hash: pairHash, origin, expiresAt: Date.now() + 15 * 60000 }),
    { mode: 0o600 },
  );
}
console.log('Private configuration saved. Return to the website to connect.');
