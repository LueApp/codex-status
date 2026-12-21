import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitoredPrompt } from '../src/collector/progress-instructions.js';
import { userPrompt } from '../src/shared/titles.js';
import { progressEvent } from '../src/collector/progress-event.js';
import { extractNextCheckpointIn, extractTimeRemaining } from '../src/shared/time-remaining.js';
import { ExecAdapter } from '../src/collector/adapter.js';
import { Spool } from '../src/collector/spool.js';
import { Store } from '../src/server/store.js';
import type { EventData, TaskEvent } from '../src/shared/events.js';

test('native plans progress, survive duplicate delivery/restart, and reset for a follow-up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-status-plan-state-'));
  let store = new Store(join(dir, 'server.sqlite'));
  const id = randomUUID(),
    adapter = new ExecAdapter();
  let seq = 0;
  const emit = (data: EventData): TaskEvent => {
    const event: TaskEvent = {
      version: 1,
      id: randomUUID(),
      taskId: id,
      seq: ++seq,
      at: new Date().toISOString(),
      data,
    };
    store.ingest('local', [event]);
    return event;
  };
  const plan = (completed: boolean[]) =>
    adapter.parse({
      type: 'item.updated',
      item: {
        type: 'todo_list',
        items: ['Inspect', 'Fix', 'Verify'].map((text, i) => ({ text, completed: completed[i] })),
      },
    })[0];
  try {
    emit({
      kind: 'created',
      title: 'Plan test',
      objective: 'Fix a bug',
      project: 'fixture',
      machine: 'local',
      demo: false,
      progressRequested: true,
    });
    emit({ kind: 'started', progressRequested: true });
    const old = emit(plan([false, false, false]));
    emit(plan([true, false, false]));
    assert.equal(store.task(id)!.milestones!.filter((m) => m.completed).length, 1);
    assert.equal(store.task(id)!.stage, 'Next milestone: Fix');
    emit({
      kind: 'progress',
      text: 'Fixing it.\nTime remaining: 15–25 minutes\nNext checkpoint in: 5–10 minutes',
    });
    assert.equal(store.task(id)!.timeRemaining, '15–25 minutes');
    assert.ok(store.task(id)!.timeRemainingAt);
    assert.equal(store.task(id)!.nextCheckpointIn, '5–10 minutes');
    assert.ok(store.task(id)!.nextCheckpointAt);
    emit({ kind: 'progress', text: 'A new finding requires more inspection.' });
    assert.equal(store.task(id)!.timeRemaining, null, 'a new reply clears a stale estimate');
    assert.equal(store.task(id)!.nextCheckpointIn, null, 'a new reply clears a stale checkpoint');
    emit({
      kind: 'progress',
      text: 'Fixing it.\nTime remaining: unknown — external wait\nNext checkpoint in: 5–10 minutes after tests',
    });
    assert.equal(store.task(id)!.timeRemaining, 'unknown — external wait');
    assert.equal(store.task(id)!.nextCheckpointIn, '5–10 minutes after tests');
    store.ingest('local', [old]);
    assert.equal(store.task(id)!.milestones![0].completed, true);
    emit(plan([true, true, true]));
    emit({ kind: 'turn-ended', failed: false });
    emit({ kind: 'run-ended', exitCode: 0, interrupted: false });
    assert.equal(
      store.task(id)!.status,
      'review',
      'completed plan is not confirmed overall completion',
    );
    const before = store.task(id);
    store.close();
    store = new Store(join(dir, 'server.sqlite'));
    assert.deepEqual(store.task(id), before);
    emit({ kind: 'report', text: 'Previous result', validation: 'Old check passed' });
    emit({ kind: 'started', progressRequested: true });
    assert.equal(store.task(id)!.milestones, null);
    assert.equal(store.task(id)!.validation, null);
    assert.equal(store.task(id)!.latestProgress, null);
    assert.equal(store.task(id)!.timeRemaining, null);
    assert.equal(store.task(id)!.timeRemainingAt, null);
    assert.equal(store.task(id)!.nextCheckpointIn, null);
    assert.equal(store.task(id)!.nextCheckpointAt, null);
    assert.equal(store.task(id)!.outcome, null);
    assert.equal(store.task(id)!.progressRequested, true);
    assert.equal(store.task(id)!.status, 'running');
    assert.ok(
      store.timeline(id).events.some((e) => e.data.kind === 'plan'),
      'previous plan remains in timeline',
    );
    emit({ kind: 'turn-ended', failed: false });
    assert.equal(
      store.task(id)!.milestones,
      null,
      'no plan on the follow-up must not restore old milestones',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('time assessments come from explicit assistant lines, including long redacted replies', () => {
  assert.equal(extractTimeRemaining('I may need 20 minutes.'), null);
  assert.equal(extractTimeRemaining('**Time remaining:** 20–30 minutes'), '20–30 minutes');
  assert.equal(
    extractTimeRemaining(
      '> Time remaining: 1 minute\n```\nTime remaining: 2 minutes\n```\nTime remaining: unknown — after inspection',
    ),
    'unknown — after inspection',
  );
  assert.equal(
    extractTimeRemaining('Time remaining: 10 minutes\nTime remaining: 5 minutes'),
    '5 minutes',
  );
  assert.equal(extractNextCheckpointIn('**Next checkpoint in:** 5–10 minutes'), '5–10 minutes');
  assert.equal(
    extractNextCheckpointIn(
      '> Next checkpoint in: 1 minute\n```\nNext checkpoint in: 2 minutes\n```',
    ),
    null,
  );
  const message =
    'a'.repeat(9000) +
    '\nTime remaining: about 30 minutes with private-path\nNext checkpoint in: 5–10 minutes with private-path';
  const event = progressEvent(message, (text) => text.replaceAll('private-path', '[REDACTED]'));
  assert.equal(event.kind, 'progress');
  if (event.kind === 'progress') {
    assert.equal(event.text.length, 8000);
    assert.equal(event.timeRemaining, 'about 30 minutes with [REDACTED]');
    assert.equal(event.nextCheckpointIn, '5–10 minutes with [REDACTED]');
    assert.ok(!JSON.stringify(event).includes('private-path'));
  }
  const adapter = new ExecAdapter();
  assert.ok(
    !adapter
      .parse({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'test',
          aggregated_output: 'Time remaining: 1 minute',
        },
      })
      .some((item) => item.kind === 'progress'),
  );
});

test('malformed or empty plans and prose checklists cannot create milestone completion', () => {
  const adapter = new ExecAdapter();
  for (const items of [
    undefined,
    [],
    [{ text: '', completed: true }],
    [{ text: 'Verify' }],
    [{ text: 'Verify', completed: 'true' }],
    [null],
  ])
    assert.deepEqual(
      adapter.parse({ type: 'item.completed', item: { type: 'todo_list', items } }),
      [],
    );
  assert.deepEqual(
    adapter.parse({
      type: 'item.completed',
      item: { type: 'agent_message', text: '- [x] Verified' },
    }),
    [{ kind: 'progress', text: '- [x] Verified' }],
  );
});

test('actual CLI new/resume transport requests progress by default and honors explicit opt-out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-status-plan-cli-'));
  mkdirSync(join(dir, 'bin'));
  copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
  chmodSync(join(dir, 'bin', 'codex'), 0o700);
  const env = {
    ...process.env,
    HOME: dir,
    PATH: join(dir, 'bin') + ':' + process.env.PATH,
    CODEX_STATUS_FIXTURE_CWD: dir,
    CODEX_STATUS_FIXTURE_RECORD: join(dir, 'calls'),
    CODEX_STATUS_PROGRESS: '1',
    DASHBOARD_URL: 'http://127.0.0.1:4310',
    COLLECTOR_ID: 'fixture',
    COLLECTOR_TOKEN: randomUUID(),
    SPOOL_PATH: join(dir, 'spool.sqlite'),
  };
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const original = 'A private task\nKeep $literal `code` and 中文 exactly.';
  const promptPath = join(dir, 'prompt.txt');
  writeFileSync(promptPath, original);
  const preferences = join(dir, '.config', 'codex-status', 'launch-guidance.md');
  mkdirSync(join(dir, '.config', 'codex-status'), { recursive: true });
  try {
    for (const [mode, enabled, source, machineDisabled] of [
      ['new', true, 'stdin', false],
      ['resume', true, 'file', false],
      ['resume', false, 'flag', false],
      ['resume', false, 'stdin', true],
    ] as const) {
      const preference = `Check the ${mode} entry point and preserve literal $&.`;
      writeFileSync(preferences, preference);
      const args = [
        '--import',
        'tsx',
        'src/collector/cli.ts',
        mode,
        ...(mode === 'resume' ? [sessionId] : ['--cwd', dir]),
        '--skip-git-repo-check',
        ...(!enabled && !machineDisabled ? ['--no-progress-instructions'] : []),
        ...(source === 'file'
          ? ['--prompt-file', promptPath]
          : source === 'flag'
            ? ['--prompt', original]
            : []),
        '--',
        '--dangerously-bypass-approvals-and-sandbox',
      ];
      const child = spawn(process.execPath, args, {
        env: { ...env, CODEX_STATUS_PROGRESS: machineDisabled ? '0' : '1' },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const done = new Promise<number | null>((resolve) => child.once('close', resolve));
      if (mode === 'new' && source === 'stdin') {
        // Hold the nonblocking pipe open while the collector starts, including
        // a split UTF-8 character. The launcher may send EOF on a later tick.
        const bytes = Buffer.from(original);
        const split = bytes.indexOf('中') + 1;
        child.stdin.write(bytes.subarray(0, split));
        for (let i = 0; i < 200 && !existsSync(env.SPOOL_PATH) && child.exitCode === null; i++)
          await delay(10);
        await delay(100);
        if (child.stdin.writable) child.stdin.end(bytes.subarray(split));
      } else child.stdin.end(source === 'stdin' ? original : undefined);
      const code = await done;
      assert.equal(code, 0);
      const call = JSON.parse(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').at(-1)!);
      assert.equal(call.progressRequested, enabled);
      const expected = monitoredPrompt(original, enabled, call.planRunId, dir);
      assert.equal(expected.includes(preference), enabled);
      assert.equal(userPrompt(expected), original);
      assert.equal(call.promptHash, createHash('sha256').update(expected).digest('hex'));
      assert.ok(!JSON.stringify(call).includes(original));
      assert.ok(call.args.includes('--dangerously-bypass-approvals-and-sandbox'));
      if (mode === 'resume') assert.ok(call.args.includes(sessionId));
    }
    const spool = new Spool(env.SPOOL_PATH);
    try {
      const events = spool.batch();
      assert.equal(new Set(events.map((e) => e.taskId)).size, 1);
      assert.deepEqual(
        events
          .filter((e) => e.data.kind === 'started')
          .map((e) => e.data.kind === 'started' && e.data.progressRequested),
        [true, true, false, false],
      );
      assert.equal(
        events.filter((e) => e.data.kind === 'notice' && e.data.text.includes('did not emit one'))
          .length,
        2,
      );
      assert.ok(
        !JSON.stringify(events).includes('<codex_status_reporting>'),
        'launcher reporting instructions are not uploaded with the request',
      );
      assert.deepEqual(
        events
          .filter((event) => event.data.kind === 'started')
          .map((event) => event.data.kind === 'started' && event.data.request),
        [original, original, original, original],
      );
      assert.equal(readFileSync(promptPath, 'utf8'), original, 'original prompt file is unchanged');
    } finally {
      spool.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
