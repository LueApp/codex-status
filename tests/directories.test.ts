import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { workingDirectory, listDirectories } from '../src/collector/working-directory.js';
import { Store } from '../src/server/store.js';
import type { TaskEvent } from '../src/shared/events.js';
import { Spool } from '../src/collector/spool.js';
import { directoryChoice, resumeDirectory } from '../src/collector/resume-directory.js';

test('last selected folders survive collector restarts and newer Codex context takes precedence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-saved-folder-')),
    path = join(dir, 'spool.sqlite'),
    id = randomUUID();
  try {
    const spool = new Spool(path);
    spool.rememberDirectory(id, '/projects/chosen', Date.parse('2026-01-02T00:00:00Z'));
    spool.close();
    const choice = directoryChoice(path, id);
    assert.equal(resumeDirectory('/projects/original', null, choice), '/projects/chosen');
    assert.equal(
      resumeDirectory(
        '/projects/original',
        {
          model: 'test',
          reasoningEffort: 'low',
          source: 'session-metadata',
          at: '2026-01-01T00:00:00Z',
          workingDirectory: '/projects/stale',
        },
        choice,
      ),
      '/projects/chosen',
    );
    assert.equal(
      resumeDirectory(
        '/projects/original',
        {
          model: 'test',
          reasoningEffort: 'low',
          source: 'session-metadata',
          at: '2026-01-03T00:00:00Z',
          workingDirectory: '/projects/newer',
        },
        choice,
      ),
      '/projects/newer',
    );
    assert.equal(directoryChoice(path, randomUUID()), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folder selection resolves home/symlinks, requires an existing directory, and bounds names-only browsing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-folders-'));
  try {
    const folder = join(root, 'project with 空格');
    mkdirSync(folder);
    writeFileSync(join(root, 'credentials.txt'), 'private contents');
    symlinkSync(folder, join(root, 'linked-folder'), 'dir');
    assert.equal(await workingDirectory('~'), realpathSync(homedir()));
    assert.equal(await workingDirectory(join(root, 'linked-folder')), realpathSync(folder));
    await assert.rejects(() => workingDirectory(relative(process.cwd(), folder)), /absolute/);
    assert.equal(
      await workingDirectory(relative(process.cwd(), folder), true),
      realpathSync(folder),
    );
    await assert.rejects(() => workingDirectory(join(root, 'missing')), /does not exist/);
    await assert.rejects(() => workingDirectory(join(root, 'credentials.txt')), /file/);
    await assert.rejects(() => workingDirectory('\0'), /folder path/);
    const listing = await listDirectories(root);
    assert.deepEqual(
      listing.folders.map((f) => f.name),
      ['linked-folder', 'project with 空格'],
    );
    assert.ok(!JSON.stringify(listing).includes('private contents'));
    assert.ok(!JSON.stringify(listing).includes('credentials.txt'));
    for (let i = 0; i < 105; i++) mkdirSync(join(root, `folder-${i}`));
    const bounded = await listDirectories(root);
    assert.equal(bounded.folders.length, 100);
    assert.equal(bounded.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a resumed task records its new working directory without losing previous timeline locations', () => {
  const store = new Store(':memory:'),
    id = randomUUID();
  let seq = 0;
  const event = (data: TaskEvent['data']): TaskEvent => ({
    version: 1,
    id: randomUUID(),
    taskId: id,
    seq: ++seq,
    at: new Date().toISOString(),
    data,
  });
  try {
    store.ingest('local', [
      event({
        kind: 'created',
        title: 'Task',
        objective: 'Test',
        project: 'first',
        machine: 'machine',
        demo: false,
        workingDirectory: '/projects/first',
      }),
      event({ kind: 'started', workingDirectory: '/projects/first', project: 'first' }),
      event({ kind: 'turn-ended', failed: false }),
      event({ kind: 'started', workingDirectory: '/projects/second', project: 'second' }),
    ]);
    assert.equal(store.task(id)!.workingDirectory, '/projects/second');
    assert.equal(store.task(id)!.project, 'second');
    assert.ok(
      store
        .timeline(id)
        .events.some(
          (e) => e.data.kind === 'started' && e.data.workingDirectory === '/projects/first',
        ),
    );
  } finally {
    store.close();
  }
});
