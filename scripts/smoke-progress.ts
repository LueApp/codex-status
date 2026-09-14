// Opt-in live integration check. Uses the installed Codex login, a fresh saved
// session and an isolated temporary repo/backend/spool. Never resumes user work.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';
import { Store } from '../src/server/store.js';
import type { TaskEvent } from '../src/shared/events.js';
import { smokeEnvironment, smokeRuntime } from './codex-smoke-env.js';

const selectedRuntime = smokeEnvironment();
const runtime = smokeRuntime(selectedRuntime.env, selectedRuntime.source);
console.log(`Progress smoke runtime: ${runtime.version} (${runtime.source}; ${runtime.binary})`);

const dir = mkdtempSync(join(tmpdir(), 'codex-status-progress-'));
const repo = join(dir, 'repo');
mkdirSync(repo);
execFileSync('git', ['init', '-q', repo]);
writeFileSync(join(repo, 'add.cjs'), 'module.exports = (a, b) => a - b;\n');
writeFileSync(
  join(repo, 'add.test.cjs'),
  "const {test}=require('node:test');const assert=require('node:assert/strict');const add=require('./add.cjs');test('positive numbers',()=>assert.equal(add(2,2),4));\n",
);
const token = randomUUID(),
  dbPath = join(dir, 'server.sqlite');
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { smoke: token },
  dbPath,
});
await app.listen({ host: '127.0.0.1', port: 0 });
const env: NodeJS.ProcessEnv = {
  ...selectedRuntime.env,
  DASHBOARD_URL: `http://127.0.0.1:${(app.server.address() as { port: number }).port}`,
  COLLECTOR_ID: 'smoke',
  COLLECTOR_TOKEN: token,
  SPOOL_PATH: join(dir, 'spool.sqlite'),
  MACHINE_NAME: 'progress-smoke',
  CAPTURE_OUTPUT: '0',
  SYNC_SESSIONS: '0',
  CODEX_STATUS_PROGRESS: '1',
};
delete env.CF_ACCESS_CLIENT_ID;
delete env.CF_ACCESS_CLIENT_SECRET;
const daemon = spawn(process.execPath, ['dist/collector/cli.js', 'daemon'], {
  env,
  stdio: 'ignore',
});
let child: ChildProcess | null = null;
const evidence: Record<string, unknown> = {
  version: runtime.version,
  runtime,
  reportingRequestedOnlyByWrapper: true,
};
const started = Date.now();
try {
  for (const mode of ['new', 'resume'] as const) {
    const previous = store.snapshot(35000).tasks[0];
    const seq = previous?.lastSeq ?? 0;
    // No request for a plan/progress here: the shared launcher instructions must
    // cause native or fallback plan reports without a specially crafted task.
    const prompt =
      mode === 'new'
        ? 'Inspect add.cjs and add.test.cjs, fix the arithmetic bug, run the tests and report the observed result. Remember IRIS-29 for the next request. Stay in this temporary repository; do not inspect unrelated files, use network, skills, plugins or other agents.'
        : 'Extend add.test.cjs to cover negative numbers and zero, then run the tests. Report the observed result and the token I asked you to remember. Stay in this temporary repository; do not inspect unrelated files, use network, skills, plugins or other agents.';
    const args = [
      'dist/collector/cli.js',
      mode,
      ...(mode === 'resume'
        ? [previous!.threadId!]
        : ['--title', 'Automatic milestone smoke', '--cwd', repo]),
      '--',
      '--sandbox',
      'workspace-write',
    ];
    child = spawn(process.execPath, args, { env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin!.end(prompt);
    const timeout = setTimeout(() => child!.kill('SIGTERM'), 240000);
    let lastPlanSeq = 0;
    const watcher = setInterval(() => {
      const task = store.snapshot(35000).tasks[0];
      if (task?.milestones && task.lastSeq > lastPlanSeq) {
        lastPlanSeq = task.lastSeq;
        console.log(
          `Real ${mode}: ${task.milestones.filter((m) => m.completed).length}/${task.milestones.length} reported milestones complete (${task.status}).`,
        );
      }
    }, 3000);
    let code: number | null;
    try {
      code = await new Promise<number | null>((resolve) => child!.once('close', resolve));
    } finally {
      clearTimeout(timeout);
      clearInterval(watcher);
    }
    assert.equal(code, 0, `${mode} must exit successfully`);
    for (let i = 0; i < 100; i++) {
      const task = store.snapshot(35000).tasks[0];
      if (
        task &&
        store.timeline(task.id).events.some((e) => e.seq > seq && e.data.kind === 'run-ended')
      )
        break;
      await delay(100);
    }
    const task = store.snapshot(35000).tasks[0];
    assert.ok(task?.threadId);
    const events: TaskEvent[] = store
      .timeline(task.id, undefined, 100)
      .events.filter((e) => e.seq > seq)
      .reverse();
    const plans = events.filter((e) => e.data.kind === 'plan');
    assert.ok(plans.length >= 2, `${mode} must emit an initial plan and completion updates`);
    assert.ok(plans[0].data.kind === 'plan' && plans[0].data.milestones.some((m) => !m.completed));
    const finalPlan = plans.at(-1)!.data;
    assert.ok(finalPlan.kind === 'plan' && finalPlan.milestones.every((m) => m.completed));
    const command = events.find((e) => e.data.kind === 'command');
    assert.ok(command && plans[0].seq < command.seq, 'reported plan must arrive before commands');
    assert.ok(
      events.some((e) => e.data.kind === 'progress' && e.seq < command.seq),
      'initial progress must arrive before commands',
    );
    assert.ok(events.filter((e) => e.data.kind === 'progress').length >= 2);
    assert.ok(task.progressRequested);
    assert.equal(task.codexVersion, runtime.version);
    assert.equal(
      task.status,
      'review',
      'reported plan completion does not imply confirmed overall task completion',
    );
    assert.equal(task.validation, null);
    assert.ok(task.milestones!.every((m) => m.completed));
    assert.ok(
      store.snapshot(35000).collectors[0]?.lastHeartbeat,
      'authenticated collector delivery and heartbeat',
    );
    assert.ok(
      !JSON.stringify(events).includes('Codex Status reporting instructions'),
      'reporting prompt must not be uploaded',
    );
    const checks = execFileSync(process.execPath, ['--test', 'add.test.cjs'], {
      cwd: repo,
      encoding: 'utf8',
    });
    if (mode === 'resume') {
      assert.equal(task.id, previous!.id);
      assert.equal(task.threadId, previous!.threadId);
      assert.match(task.latestProgress ?? '', /IRIS-29/);
      assert.ok(
        readFileSync(join(repo, 'add.test.cjs'), 'utf8').includes('-'),
        'negative test added',
      );
    }
    evidence[mode] = {
      taskId: task.id,
      threadId: task.threadId,
      plans: plans.length,
      finalMilestones: task.milestones,
      planSources: [
        ...new Set(
          plans.map((e) => (e.data.kind === 'plan' ? (e.data.source ?? 'native') : 'unknown')),
        ),
      ],
      status: task.status,
      tests: checks,
      events,
    };
    console.log(
      `Real ${mode} PASS: ${task.planSource ?? 'native'} plan before commands, live updates, authenticated delivery, verified arithmetic tests.`,
    );
  }
  const before = store.snapshot(35000).tasks[0];
  const recovered = new Store(dbPath);
  try {
    assert.deepEqual(recovered.task(before.id), before);
  } finally {
    recovered.close();
  }
  evidence.reloadedFromDatabase = true;
  evidence.elapsedMs = Date.now() - started;
  mkdirSync('artifacts', { recursive: true });
  writeFileSync(
    runtime.source === 'running-service'
      ? 'artifacts/real-progress-service.json'
      : 'artifacts/real-progress.json',
    JSON.stringify(evidence, null, 2),
    { mode: 0o600 },
  );
} finally {
  child?.kill('SIGTERM');
  daemon.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    if (daemon.exitCode !== null) resolve();
    else daemon.once('close', () => resolve());
  });
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
