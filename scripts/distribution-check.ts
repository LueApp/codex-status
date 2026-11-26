import { createServer } from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  copyFileSync,
  chmodSync,
  rmSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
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
  const clipboardReader = join(dir, 'app', 'native-dist', 'clipboard-read-' + process.arch);
  if (process.platform === 'linux') {
    assert.ok(
      existsSync(clipboardReader),
      'Native clipboard reader must be delivered by the existing installer.',
    );
    assert.ok(
      statSync(clipboardReader).mode & 0o100,
      'Bundled clipboard reader must remain executable.',
    );
  }
  const units = ['codex-status.service', 'codex-status-collector.service'].map((name) =>
    join(dir, 'units', name),
  );
  for (const unit of units) {
    const paths = readFileSync(unit, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('EnvironmentFile='))
      .map((line) => line.slice('EnvironmentFile='.length).replace(/^-/, '').replaceAll('%%', '%'));
    assert.equal(paths.length, 2);
    for (const path of paths)
      assert.ok(
        isAbsolute(path),
        'systemd EnvironmentFile must contain a literal absolute path; enclosing quotes are part of the path',
      );
  }
  const validation = spawnSync('systemd-analyze', ['verify', ...units], { encoding: 'utf8' });
  if (!validation.error) {
    const diagnostics = validation.stderr ?? '';
    assert.ok(
      !/codex-status(?:-collector)?\.service:\d+:.*(?:EnvironmentFile|path is not absolute|Invalid)/.test(
        diagnostics,
      ),
      'systemd rejected a generated unit directive',
    );
  }
  const configPath = join(dir, 'config', 'service.env'),
    config = parseEnv(readFileSync(configPath, 'utf8'));
  assert.equal(config.DB_PATH, join(dir, 'data', 'dashboard.sqlite'));
  assert.equal(config.SPOOL_PATH, join(dir, 'data', 'collector.sqlite'));
  assert.equal(config.PAIRING_PATH, join(dir, 'data', 'pairing.json'));
  service = spawn(process.execPath, [join(dir, 'app', 'dist', 'server', 'main.js')], {
    cwd: join(dir, 'app'),
    env: { PATH: join(dir, 'bin') + ':' + process.env.PATH, HOME: dir, ...config },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serviceOutput = '';
  service.stdout?.on('data', (chunk) => (serviceOutput += chunk));
  service.stderr?.on('data', (chunk) => (serviceOutput += chunk));
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      ready = r.ok;
      if (ready) break;
    } catch {}
    await delay(100);
  }
  assert.ok(
    ready,
    `Packaged runtime should boot without development dependencies: ${serviceOutput}`,
  );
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
  ).json()) as { authenticated: boolean; canExecute: boolean; canPasteFilePaths: boolean };
  assert.ok(auth.authenticated);
  assert.ok(auth.canExecute);
  assert.equal(auth.canPasteFilePaths, process.platform === 'linux');
  console.log(
    'Distribution PASS: installer/runtime hashes, web2local size limit, literal systemd environment paths, isolated-prefix installation, and authenticated production runtime without dev dependencies. No user services were installed.',
  );
} finally {
  service?.kill('SIGTERM');
  if (service && service.exitCode === null) await new Promise((r) => service!.once('close', r));
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
}
