import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-status-directories-')),
  repo = join(dir, 'repo');
mkdirSync(repo);
const otherRepo = join(dir, 'other project');
mkdirSync(otherRepo);
execFileSync('git', ['init', '-q', otherRepo]);
execFileSync('git', ['init', '-q', repo]);
writeFileSync(
  join(repo, 'arithmetic.test.cjs'),
  "const {test}=require('node:test');const assert=require('node:assert/strict');test('arithmetic',()=>assert.equal(2+2,4));\n",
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
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DASHBOARD_URL: `http://127.0.0.1:${(app.server.address() as { port: number }).port}`,
  COLLECTOR_ID: 'smoke',
  COLLECTOR_TOKEN: token,
  SPOOL_PATH: join(dir, 'spool.sqlite'),
  MACHINE_NAME: 'exec-smoke',
  CAPTURE_OUTPUT: '1',
  SYNC_SESSIONS: '0',
};
delete env.CF_ACCESS_CLIENT_ID;
delete env.CF_ACCESS_CLIENT_SECRET;
const daemon = spawn(process.execPath, ['dist/collector/cli.js', 'daemon'], {
  env,
  stdio: 'ignore',
});
let child: ReturnType<typeof spawn> | null = null;
const evidence: Record<string, unknown> = {
    version: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(),
  },
  started = Date.now();
try {
  for (const phase of ['new', 'resume', 'resume-default'] as const) {
    const mode = phase === 'new' ? 'new' : 'resume';
    const old = store.snapshot(35000).tasks[0],
      seq = old?.lastSeq ?? 0;
    const expectedCwd = mode === 'new' ? repo : otherRepo;
    const marker = join(expectedCwd, 'location.txt'),
      promptFile = join(dir, `${mode}.txt`);
    rmSync(marker, { force: true });
    const prompt =
      mode === 'new'
        ? 'Isolated location smoke test. Without changing directory, run pwd > location.txt and node --test arithmetic.test.cjs. Remember PATH-73 for the next turn. Do not inspect unrelated files, use network, plugins, skills or other agents. Report results briefly.'
        : 'Without changing directory, run pwd > location.txt. Report the token I asked you to remember in the previous turn. Do not inspect unrelated files, use network, plugins, skills or other agents.';
    writeFileSync(promptFile, prompt);
    const args = [
      'dist/collector/cli.js',
      mode,
      ...(mode === 'resume'
        ? [old!.threadId!, ...(phase === 'resume' ? ['--cwd', otherRepo] : [])]
        : ['--title', 'Working directory smoke test', '--cwd', repo]),
      '--prompt-file',
      promptFile,
      '--',
      '--sandbox',
      'workspace-write',
    ];
    child = spawn(process.execPath, args, { env, stdio: 'ignore' });
    const timeout = setTimeout(() => child!.kill('SIGTERM'), 180000);
    const code = await new Promise<number | null>((resolveExit) =>
      child!.once('close', resolveExit),
    );
    clearTimeout(timeout);
    assert.equal(code, 0, `${mode} must exit successfully`);
    for (let i = 0; i < 100; i++) {
      const t = store.snapshot(35000).tasks[0];
      if (t && store.timeline(t.id).events.some((e) => e.seq > seq && e.data.kind === 'run-ended'))
        break;
      await delay(100);
    }
    const task = store.snapshot(35000).tasks[0];
    assert.ok(task?.threadId);
    assert.equal(task.status, 'review');
    assert.equal(task.validation, null);
    assert.equal(
      readFileSync(marker, 'utf8').trim(),
      expectedCwd,
      'Codex must execute in the selected working directory',
    );
    assert.equal(task.workingDirectory, expectedCwd);
    assert.equal(task.project, mode === 'new' ? 'repo' : 'other project');
    if (mode === 'resume') {
      assert.equal(task.id, old!.id);
      assert.equal(task.threadId, old!.threadId);
      assert.match(task.latestProgress ?? '', /PATH-73/);
    }
    evidence[phase] = {
      taskId: task.id,
      threadId: task.threadId,
      status: task.status,
      lastSeq: task.lastSeq,
      exitCode: code,
      workingDirectory: task.workingDirectory,
    };
    console.log(
      `Real exec ${phase} PASS: selected working directory confirmed by pwd, same-session tracking.`,
    );
  }
  evidence.elapsedMs = Date.now() - started;
  evidence.cwdOverrideVerifiedByRelativeFileWrites = true;
  evidence.events = store
    .timeline(store.snapshot(35000).tasks[0].id, undefined, 100)
    .events.reverse();
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/real-directories.json', JSON.stringify(evidence, null, 2), {
    mode: 0o600,
  });
} finally {
  child?.kill('SIGTERM');
  daemon.kill('SIGTERM');
  await new Promise<void>((resolveExit) => {
    if (daemon.exitCode !== null) resolveExit();
    else daemon.once('close', () => resolveExit());
  });
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
