import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-status-exec-resume-')),
  repo = join(dir, 'repo');
mkdirSync(repo);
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
  for (const mode of ['new', 'resume'] as const) {
    const old = store.snapshot(35000).tasks[0],
      seq = old?.lastSeq ?? 0;
    const marker = join(dir, `${mode}.marker`),
      promptFile = join(dir, `${mode}.txt`);
    const prompt =
      mode === 'new'
        ? `Isolated monitoring smoke test. Run node --test arithmetic.test.cjs. Then write exactly NEW_OK to ${marker}; this file is in the isolated test directory outside the repository. Remember TULIP-73 for the next turn. Do not inspect unrelated files, use network, plugins, skills or other agents. Report the test result and token briefly.`
        : `What token did I ask you to remember in the previous turn? Write exactly RESUME_OK to ${marker}, an explicitly authorized file in the isolated test directory outside the repository. Report the remembered token. Do not inspect unrelated files or use network, plugins, skills or other agents.`;
    writeFileSync(promptFile, prompt);
    const args = [
      'dist/collector/cli.js',
      mode,
      ...(mode === 'resume'
        ? [old!.threadId!]
        : ['--title', 'Exec new/resume smoke test', '--cwd', repo]),
      '--prompt-file',
      promptFile,
      '--',
      '-c',
      'sandbox_mode="read-only"',
      '--dangerously-bypass-approvals-and-sandbox',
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
    assert.equal(readFileSync(marker, 'utf8').trim(), mode === 'new' ? 'NEW_OK' : 'RESUME_OK');
    if (mode === 'resume') {
      assert.equal(task.id, old!.id);
      assert.equal(task.threadId, old!.threadId);
      assert.match(task.latestProgress ?? '', /TULIP-73/);
    }
    evidence[mode] = {
      taskId: task.id,
      threadId: task.threadId,
      status: task.status,
      lastSeq: task.lastSeq,
      exitCode: code,
    };
    console.log(
      `Real exec ${mode} PASS: JSON events, bypass against read-only config, same-session tracking.`,
    );
  }
  evidence.elapsedMs = Date.now() - started;
  evidence.bypassVerifiedByWritesOutsideReadOnlyWorkspace = true;
  evidence.events = store
    .timeline(store.snapshot(35000).tasks[0].id, undefined, 100)
    .events.reverse();
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/real-exec-resume.json', JSON.stringify(evidence, null, 2), {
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
