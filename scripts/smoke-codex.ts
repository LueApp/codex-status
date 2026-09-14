import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-status-real-'));
const repo = join(dir, 'repo');
mkdirSync(repo);
execFileSync('git', ['init', '-q', repo]);
writeFileSync(
  join(repo, 'arithmetic.test.cjs'),
  `const {test}=require('node:test');const assert=require('node:assert/strict');test('arithmetic',()=>assert.equal(2+2,4));\n`,
);
writeFileSync(
  join(dir, 'prompt.txt'),
  'This is an isolated monitoring integration smoke test. Run node --test arithmetic.test.cjs in the current repository, then state what ran and whether it passed. Do not modify files. Do not inspect outside this repository. Do not use network, skills, plugins, agents, or MCP tools. Keep the final response to two sentences.',
);
const token = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { smoke: token },
  dbPath: join(dir, 'server.sqlite'),
});
await app.listen({ host: '127.0.0.1', port: 0 });
const { port } = app.server.address() as { port: number };
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DASHBOARD_URL: `http://127.0.0.1:${port}`,
  COLLECTOR_ID: 'smoke',
  COLLECTOR_TOKEN: token,
  SPOOL_PATH: join(dir, 'spool.sqlite'),
  MACHINE_NAME: 'isolated-smoke',
  CAPTURE_OUTPUT: '1',
  MAX_OUTPUT_CHARS: '4000',
  SYNC_SESSIONS: '0',
};
delete env.CF_ACCESS_CLIENT_ID;
delete env.CF_ACCESS_CLIENT_SECRET;
const daemon = spawn(process.execPath, ['dist/collector/cli.js', 'daemon'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let runner: ReturnType<typeof spawn> | undefined;
const started = Date.now();
try {
  runner = spawn(
    process.execPath,
    [
      'dist/collector/cli.js',
      'run',
      '--title',
      'Real Codex integration smoke test',
      '--objective',
      'Run an isolated arithmetic test and report its result',
      '--prompt-file',
      join(dir, 'prompt.txt'),
      '--cwd',
      repo,
      '--',
      '--ephemeral',
      '--sandbox',
      'read-only',
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  runner.stdout!.on('data', () => {});
  runner.stderr!.on('data', () => {});
  const exit = new Promise<number | null>((resolveExit) => runner!.once('close', resolveExit));
  const timer = setTimeout(() => runner!.kill('SIGTERM'), 180000);
  const code = await exit;
  clearTimeout(timer);
  for (let i = 0; i < 150; i++) {
    const current = store.snapshot(35000).tasks[0];
    if (current && store.timeline(current.id).events.some((e) => e.data.kind === 'run-ended'))
      break;
    await delay(100);
  }
  const task = store.snapshot(35000).tasks[0];
  const events = task ? store.timeline(task.id, undefined, 100).events.reverse() : [];
  mkdirSync('artifacts', { recursive: true });
  writeFileSync(
    'artifacts/real-codex-events.json',
    JSON.stringify(
      {
        version: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(),
        exitCode: code,
        elapsedMs: Date.now() - started,
        task,
        events,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  assert.equal(code, 0, 'Codex process must succeed');
  assert.ok(task?.threadId, 'Real thread.started event received');
  assert.ok(
    events.some((e) => e.data.kind === 'command'),
    'Real command events received',
  );
  assert.ok(
    events.some((e) => e.data.kind === 'progress'),
    'Real user-facing message received',
  );
  assert.ok(
    events.some((e) => e.data.kind === 'run-ended'),
    'Launcher exit event was delivered',
  );
  assert.equal(task.status, 'review', 'Turn completion must require overall outcome review');
  assert.equal(task.validation, null, 'A passed command must not fabricate overall validation');
  assert.ok(store.snapshot(35000).collectors.some((c) => c.id === 'smoke'));
  console.log(
    `Real integration PASS: installed Codex → wrapper → durable spool → outbound collector → backend SQLite. ${events.length} events; ${(Date.now() - started) / 1000}s. Evidence: artifacts/real-codex-events.json`,
  );
} finally {
  runner?.kill('SIGTERM');
  daemon.kill('SIGTERM');
  await new Promise<void>((resolveExit) => {
    if (daemon.exitCode !== null) resolveExit();
    else daemon.once('close', () => resolveExit());
  });
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
