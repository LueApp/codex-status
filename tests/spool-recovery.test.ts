import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Spool } from '../src/collector/spool.js';

const created = {
  kind: 'created' as const,
  title: 'Survive sleep',
  objective: 'Keep the original execution',
  project: 'fixture',
  machine: 'test',
  demo: false,
};

test(
  'a live launcher survives an expired wall-clock lease and rejects duplicate resumes',
  {
    skip: process.platform !== 'linux',
  },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-sleep-'));
    const path = join(dir, 'spool.sqlite');
    const launcher = new Spool(path);
    const collector = new Spool(path);
    try {
      const task = launcher.start(created);
      const thread = randomUUID();
      launcher.enqueue(task, { kind: 'thread', threadId: thread });
      launcher.enqueue(task, { kind: 'started' });
      launcher.db.prepare('UPDATE runs SET lease=? WHERE id=?').run(Date.now() - 46 * 60_000, task);
      const before = launcher.batch();

      // On wake the daemon may run before the launcher's heartbeat timer.
      assert.throws(() => collector.attach(thread, created), /already monitored/);
      collector.recover();
      assert.deepEqual(collector.batch(), before, 'sleep must not emit a false interruption');
      assert.equal(collector.db.prepare('SELECT active FROM runs WHERE id=?').get(task)!.active, 1);
      assert.throws(() => collector.attach(thread, created), /already monitored/);
      launcher.lease(task);
      launcher.enqueue(task, { kind: 'progress', text: 'Still working after wake' });
      launcher.enqueue(task, { kind: 'run-ended', exitCode: 0, interrupted: false });
      assert.equal(collector.attach(thread, created), task, 'a real exit releases the session');
    } finally {
      launcher.close();
      collector.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('an exited launcher is interrupted once and its session can be claimed again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-dead-launcher-'));
  const path = join(dir, 'spool.sqlite');
  const thread = randomUUID();
  const module = new URL('../src/collector/spool.ts', import.meta.url).href;
  try {
    const task = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { Spool } from ${JSON.stringify(module)};
       const spool = new Spool(process.argv[1]);
       const task = spool.start(${JSON.stringify(created)});
       spool.enqueue(task, {kind: 'thread', threadId: process.argv[2]});
       console.log(task);
       spool.close();`,
        path,
        thread,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    ).trim();
    const collector = new Spool(path);
    try {
      collector.recover(Date.now() + 60_000);
      assert.equal(collector.batch().at(-1)!.data.kind, 'run-ended');
      assert.equal(collector.db.prepare('SELECT active FROM runs WHERE id=?').get(task)!.active, 0);
      const count = collector.batch().length;
      collector.recover(Date.now() + 120_000);
      assert.equal(collector.batch().length, count, 'recovery is idempotent');
      assert.equal(collector.attach(thread, created), task);
    } finally {
      collector.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'a reused PID does not preserve an abandoned launcher claim',
  {
    skip: process.platform !== 'linux',
  },
  () => {
    const spool = new Spool(':memory:');
    try {
      const task = spool.start(created);
      spool.db
        .prepare("UPDATE run_owners SET identity=identity || '-previous-boot' WHERE task=?")
        .run(task);
      spool.recover(Date.now() + 60_000);
      assert.equal(spool.batch().at(-1)!.data.kind, 'run-ended');
      assert.equal(spool.db.prepare('SELECT * FROM run_owners WHERE task=?').get(task), undefined);
    } finally {
      spool.close();
    }
  },
);
