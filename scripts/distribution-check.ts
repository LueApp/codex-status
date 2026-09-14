import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const dir = mkdtempSync(join(tmpdir(), 'codex-distribution-')),
  archive = readFileSync('site-dist/downloads/runtime.tar.gz'),
  installer = readFileSync('site-dist/downloads/install.sh'),
  manifest = JSON.parse(readFileSync('site-dist/downloads/manifest.json', 'utf8'));
assert.equal(createHash('sha256').update(archive).digest('hex'), manifest.runtimeSha256);
assert.equal(createHash('sha256').update(installer).digest('hex'), manifest.sha256);
assert.ok(installer.length < 1024 * 1024);
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/gzip' });
  res.end(archive);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const available = createServer();
await new Promise<void>((r) => available.listen(0, '127.0.0.1', r));
const port = (available.address() as { port: number }).port;
await new Promise<void>((r) => available.close(() => r()));
mkdirSync(join(dir, 'bin'));
copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
chmodSync(join(dir, 'bin', 'codex'), 0o700);
let service: ReturnType<typeof spawn> | undefined;
try {
  const install = spawn('bash', ['site-dist/downloads/install.sh', address, String(port)], {
    env: {
      ...process.env,
      PATH: join(dir, 'bin') + ':' + process.env.PATH,
      CODEX_STATUS_INSTALL_ROOT: dir,
      CODEX_STATUS_NO_SERVICE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  install.stdout.on('data', (b) => (output += b));
  install.stderr.on('data', (b) => (output += b));
  const code = await new Promise((r) => install.on('close', r));
  assert.equal(code, 0, output);
  const configPath = join(dir, 'config', 'service.env'),
    config = parseEnv(readFileSync(configPath, 'utf8'));
  service = spawn(
    process.execPath,
    [`--env-file=${configPath}`, join(dir, 'app', 'dist', 'server', 'main.js')],
    { cwd: join(dir, 'app'), stdio: 'ignore' },
  );
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      ready = r.ok;
      if (ready) break;
    } catch {}
    await delay(100);
  }
  assert.ok(ready, 'Packaged runtime should boot without development dependencies');
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: config.VIEWER_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const { session } = (await login.json()) as { session: string };
  const auth = (await (
    await fetch(`http://127.0.0.1:${port}/api/auth`, {
      headers: { authorization: `Bearer ${session}` },
    })
  ).json()) as { authenticated: boolean; canExecute: boolean };
  assert.ok(auth.authenticated);
  assert.ok(auth.canExecute);
  console.log(
    'Distribution PASS: installer/runtime hashes, web2local size limit, isolated-prefix installation, and authenticated production runtime without dev dependencies. No user services were installed.',
  );
} finally {
  service?.kill('SIGTERM');
  if (service && service.exitCode === null) await new Promise((r) => service!.once('close', r));
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
}
