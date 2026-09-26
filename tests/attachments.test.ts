import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentsSchema, ATTACHMENT_LIMIT } from '../src/shared/attachments.js';
import { saveAttachments } from '../src/server/attachments.js';
import { execArguments } from '../src/collector/exec-runner.js';
import {
  droppedFiles,
  clipboardFiles,
  unreadableClipboardFiles,
} from '../src/web/attachment-files.js';

test('folder paths preserve nesting and reject traversal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'folder-attachments-'));
  const file = {
    name: 'notes.txt',
    type: 'text/plain',
    data: 'aGk=',
    relativePath: 'project/nested/notes.txt',
  };
  try {
    const saved = saveAttachments(join(dir, 'spool'), [file]);
    assert.ok(saved.files[0].path.endsWith('/folders/project/nested/notes.txt'));
    assert.equal(readFileSync(saved.files[0].path, 'utf8'), 'hi');
    for (const relativePath of [
      '../escape',
      '/absolute',
      'a/../escape',
      'a\\escape',
      'a//b',
      'a/./b',
    ]) {
      assert.equal(attachmentsSchema.safeParse([{ ...file, relativePath }]).success, false);
      assert.throws(() => saveAttachments(join(dir, 'spool'), [{ ...file, relativePath }]));
    }
    assert.throws(() => saveAttachments(join(dir, 'spool'), [file, file]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folder drops read every directory batch, preserve paths, and bound traversal', async () => {
  const file = (name: string) => ({
    name,
    isFile: true,
    isDirectory: false,
    file: (success: (file: File) => void) => success(new File(['hi'], name)),
  });
  const folder = (name: string, batches: unknown[][]) => ({
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let index = 0;
      return {
        readEntries: (success: (entries: unknown[]) => void) => success(batches[index++] ?? []),
      };
    },
  });
  const drop = (entry: unknown) =>
    droppedFiles(
      {
        items: [{ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => null }],
        files: [],
      } as unknown as DataTransfer,
      8,
    );
  const result = await drop(
    folder('project', [[file('one.txt')], [folder('nested', [[file('two.txt')]])]]),
  );
  assert.deepEqual(
    result.map((item) => item.relativePath),
    ['project/one.txt', 'project/nested/two.txt'],
  );
  await assert.rejects(drop(folder('empty', [])), /contains no files/);
  await assert.rejects(
    drop(folder('large', [Array.from({ length: 9 }, (_, i) => file(`${i}.txt`))])),
    /up to 8 files/,
  );
});

test('attachment validation bounds count, decoded total, and base64', () => {
  const file = { name: 'notes.txt', type: 'text/plain', data: 'aGk=' };
  assert.equal(attachmentsSchema.safeParse([file]).success, true);
  assert.equal(attachmentsSchema.safeParse([{ ...file, data: '%%%' }]).success, false);
  assert.equal(attachmentsSchema.safeParse(Array(9).fill(file)).success, false);
  const large = { ...file, data: Buffer.alloc(ATTACHMENT_LIMIT).toString('base64') };
  assert.equal(attachmentsSchema.safeParse([large]).success, true);
  assert.equal(attachmentsSchema.safeParse([large, file]).success, false);
});

test('files preserve bytes with safe unique paths and private permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attachments-'));
  try {
    const files = [
      {
        name: '../../notes.txt',
        type: 'text/plain',
        data: Buffer.from('hello').toString('base64'),
      },
      {
        name: '../../notes.txt',
        type: 'image/png',
        data: Buffer.from([0, 255, 12]).toString('base64'),
      },
    ];
    const saved = saveAttachments(join(dir, 'spool.sqlite'), files);
    assert.equal(readFileSync(saved.files[0].path, 'utf8'), 'hello');
    assert.deepEqual(readFileSync(saved.images[0]), Buffer.from([0, 255, 12]));
    assert.notEqual(saved.files[0].path, saved.files[1].path);
    for (const file of saved.files) {
      assert.ok(file.path.startsWith(join(dir, 'spool.sqlite.attachments', 'run-')));
      assert.equal(statSync(file.path).mode & 0o777, 0o600);
    }
    assert.notEqual(
      saveAttachments(join(dir, 'spool.sqlite'), files).files[0].path,
      saved.files[0].path,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('images reach the correct CLI subcommand for new tasks and replies', () => {
  const flags = ['--image', '/tmp/one.png', '--image', '/tmp/two.png', '--sandbox', 'read-only'];
  for (const session of [undefined, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']) {
    const args = execArguments('/tmp', flags, session);
    assert.deepEqual(
      args.slice(args.indexOf('--image'), args.indexOf('--image') + 4),
      flags.slice(0, 4),
    );
    if (session) assert.ok(args.indexOf('--image') > args.indexOf('resume'));
    assert.equal(args.at(-1), '-');
  }
});

test('clipboard folders use directory entries even with an empty flat file list', async () => {
  const nested = {
    name: 'notes.txt',
    isFile: true,
    file: (done: (file: File) => void) => done(new File(['clipboard'], 'notes.txt')),
  };
  const directory = {
    name: 'copied',
    isDirectory: true,
    createReader: () => {
      let read = false;
      return {
        readEntries: (done: (entries: unknown[]) => void) => {
          done(read ? [] : [nested]);
          read = true;
        },
      };
    },
  };
  const transfer = {
    items: [{ kind: 'file', webkitGetAsEntry: () => directory, getAsFile: () => null }],
    files: [],
  } as unknown as DataTransfer;
  const result = await clipboardFiles(transfer);
  assert.equal(result?.[0].relativePath, 'copied/notes.txt');
  assert.equal(await result?.[0].file.text(), 'clipboard');
  await assert.rejects(
    clipboardFiles({
      items: [{ kind: 'file', getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer)!,
    /Attach folder/,
  );
});

test('text clipboard remains text and inaccessible file URLs get guidance', () => {
  const transfer = (text: string) =>
    ({
      items: [{ kind: 'string' }],
      files: [],
      types: ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    }) as unknown as DataTransfer;
  assert.equal(clipboardFiles(transfer('ordinary text')), null);
  assert.equal(unreadableClipboardFiles(transfer('ordinary text')), false);
  assert.equal(clipboardFiles(transfer('file:///home/me/folder')), null);
  assert.equal(unreadableClipboardFiles(transfer('file:///home/me/folder')), true);
});
