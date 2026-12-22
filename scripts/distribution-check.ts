import { createServer } from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  copyFileSync,
  chmodSync,
  rmSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv, promisify } from 'node:util';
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
  const privateFiles = ['service.env', 'collector.env'].map((name) => join(dir, 'config', name));
  for (const path of privateFiles)
    appendFileSync(path, '# Preserve operator comments on archive update.\n');
  const priorFiles = privateFiles.map((path) => readFileSync(path, 'utf8'));
  const update = spawnSync('bash', [join(dir, 'app', 'scripts', 'install-machine.sh')], {
    env: {
      ...process.env,
      PATH: join(dir, 'bin') + ':' + process.env.PATH,
      CODEX_STATUS_INSTALL_ROOT: dir,
      CODEX_STATUS_NO_SERVICE: '1',
    },
    encoding: 'utf8',
  });
  assert.equal(update.status, 0, update.stderr);
  assert.deepEqual(
    privateFiles.map((path) => readFileSync(path, 'utf8')),
    priorFiles,
  );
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
  assert.match(
    readFileSync(units[1], 'utf8'),
    /^After=.*\bcodex-status\.service\b/m,
    'A joint update must stop the collector first and start it after the server',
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
    env: {
      PATH: join(dir, 'bin') + ':' + process.env.PATH,
      HOME: dir,
      CODEX_STATUS_FIXTURE_CWD: dir,
      ...config,
    },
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
  const base = 'http://127.0.0.1:' + port;
  const api = async (path: string, body?: object) => {
    const res = await fetch(base + path, {
      headers: { authorization: 'Bearer ' + session, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const usage = await api('/api/usage');
  assert.equal(usage.accounts.length, 1);
  assert.equal(usage.accounts[0].source, 'machine');
  assert.equal(usage.accounts[0].canReset, false);
  if (process.platform === 'linux') {
    for (const file of ['widget.py', 'status_client.py', 'install.py'])
      assert.ok(existsSync(join(dir, 'app/native-dist/usage-widget', file)));
    assert.equal(
      usage.desktopWidget,
      false,
      'An isolated install must not control the user’s default desktop service',
    );
  }
  assert.deepEqual(usage.watch.accounts, []);
  assert.equal(usage.settings.autoUseResetCredits, false);
  const participants = [
    { thread: randomUUID(), role: 'coordinator' },
    { thread: randomUUID(), role: 'worker' },
  ];
  for (const { thread } of participants) {
    const id = randomUUID();
    await api('/api/executions', {
      id,
      mode: 'resume',
      sessionId: thread,
      cwd: dir,
      prompt: 'Packaged fixture',
      model: 'fixture-model',
      skipGitRepoCheck: true,
      sandbox: 'read-only',
    });
    let state;
    for (let i = 0; i < 100; i++) {
      state = (await api('/api/executions')).executions.find(
        (r: { id: string }) => r.id === id,
      )?.status;
      if (!['starting', 'running'].includes(state)) break;
      await delay(100);
    }
    assert.equal(state, 'ended');
  }
  const group = await api('/api/coordination/enroll', { participants, exclusive: true });
  const helper = group.participants[0].helper;
  const diagnostic = spawnSync(helper, ['inspect'], { cwd: dir, encoding: 'utf8', timeout: 10000 });
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).coordinator, participants[0].thread);
  assert.ok(
    (await (await fetch(base + '/coordination.md')).text()).includes('Worker onboarding text'),
  );
  assert.ok((await (await fetch(base + '/dot-mcp.md')).text()).includes('submit_project_task'));
  const dot = spawnSync(process.execPath, [join(dir, 'app/dist/server/dot/cli.js'), '--help'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(dot.status, 0, dot.stderr);
  assert.match(dot.stdout, /prepare --project/);
  assert.ok(existsSync(join(dir, 'app/scripts/codex-status-report.mjs')));
  // Exercise the same target-bound update command offered on All PCs.
  const device = 'a'.repeat(32);
  const db = new DatabaseSync(config.DB_PATH);
  const spool = new DatabaseSync(config.SPOOL_PATH);
  const updatePC = (portArg: string, id: string) =>
    promisify(execFile)(
      'bash',
      ['site-dist/downloads/install.sh', address, '--update', portArg, id],
      {
        env: {
          ...process.env,
          PATH: join(dir, 'bin') + ':' + process.env.PATH,
          CODEX_STATUS_INSTALL_ROOT: dir,
          CODEX_STATUS_NO_SERVICE: '1',
        },
      },
    );
  try {
    db.prepare('INSERT INTO remote_control(id,json) VALUES(1,?)').run(
      JSON.stringify({ deviceId: device, relayUrl: address }),
    );
    await assert.rejects(updatePC(String(port + 1), device), /selected port does not match/);
    await assert.rejects(updatePC('', 'b'.repeat(32)), /different paired PC/);
    spool.prepare('INSERT INTO runs(id,seq,active) VALUES(?,0,1)').run('update-guard');
    await assert.rejects(updatePC(String(port), device), /active collector runs/);
    spool.prepare('DELETE FROM runs WHERE id=?').run('update-guard');
    db.prepare('INSERT INTO executions(id,digest,json) VALUES(?,?,?)').run(
      'update-guard',
      'fixture',
      JSON.stringify({ status: 'starting' }),
    );
    await assert.rejects(updatePC('', device), /active runs/);
    db.prepare('DELETE FROM executions WHERE id=?').run('update-guard');
    await updatePC('', device);
    // Deliver the real published installer and archive through a fixture curl.
    // The paired relay deliberately differs from the trusted release origin.
    const downloads = resolve('site-dist/downloads');
    const fixtureManifest = join(dir, 'fixture-manifest.json');
    const fixtureCurl = join(dir, 'bin', 'curl');
    writeFileSync(
      fixtureCurl,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const urls = args.filter(arg => arg.startsWith('http'));
const prefix = 'https://codex-status.lue-app.com/downloads/';
if (urls.length !== 1 || !['manifest.json','install.sh','runtime.tar.gz'].some(file => urls[0] === prefix + file)) process.exit(2);
const file = urls[0].slice(prefix.length);
const path = file === 'manifest.json' ? ${JSON.stringify(fixtureManifest)} : ${JSON.stringify(downloads)} + '/' + file;
if (args.includes('-o')) fs.copyFileSync(path, args[args.indexOf('-o') + 1]);
else process.stdout.write(fs.readFileSync(path));
`,
      { mode: 0o700 },
    );
    const receipt = join(dir, 'update-result.json');
    const runRelayJob = (version: string) =>
      promisify(execFile)(
        process.execPath,
        [join(dir, 'app/dist/server/service-update-job.js'), version, device, address, receipt],
        {
          env: {
            ...process.env,
            PATH: join(dir, 'bin') + ':' + process.env.PATH,
            CODEX_STATUS_INSTALL_ROOT: dir,
            CODEX_STATUS_NO_SERVICE: '1',
          },
        },
      );
    const updateResult = () => JSON.parse(readFileSync(receipt, 'utf8'));
    writeFileSync(fixtureManifest, JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }));
    await assert.rejects(runRelayJob(manifest.version));
    assert.match(updateResult().message, /checksum/);
    copyFileSync(join(downloads, 'manifest.json'), fixtureManifest);
    await assert.rejects(runRelayJob('99.0.0'));
    assert.match(updateResult().message, /published version changed/);
    await assert.rejects(runRelayJob(manifest.version));
    assert.match(updateResult().message, /installed version changed/);
    const installedPackage = join(dir, 'app/package.json');
    writeFileSync(
      installedPackage,
      JSON.stringify({ ...JSON.parse(readFileSync(installedPackage, 'utf8')), version: '0.26.3' }),
    );
    spool.prepare('INSERT INTO runs(id,seq,active) VALUES(?,0,1)').run('relay-update-guard');
    await assert.rejects(runRelayJob(manifest.version));
    assert.match(updateResult().message, /Finish active runs/);
    spool.prepare('DELETE FROM runs WHERE id=?').run('relay-update-guard');
    await runRelayJob(manifest.version);
    assert.equal(updateResult().state, 'installed');
    assert.equal(JSON.parse(readFileSync(installedPackage, 'utf8')).version, manifest.version);
    assert.deepEqual(
      privateFiles.map((path) => readFileSync(path, 'utf8')),
      priorFiles,
    );
    assert.equal(
      db
        .prepare("SELECT json_extract(json,'$.deviceId') AS id FROM remote_control WHERE id=1")
        .get()?.id,
      device,
    );
  } finally {
    spool.close();
    db.close();
  }
  console.log(
    'Distribution PASS: relay update job, published version and checksum verification, targeted updates, busy-machine refusal, preserved private configuration, installer/runtime hashes, web2local size limit, literal systemd environment paths, isolated-prefix installation, authenticated production runtime, native enrollment and installed helper inspection from outside the app directory. No user services were installed.',
  );
} finally {
  service?.kill('SIGTERM');
  if (service && service.exitCode === null) await new Promise((r) => service!.once('close', r));
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
}
