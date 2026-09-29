import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/server/store.js';
import { Uploads } from '../src/server/uploads.js';
import { UPLOAD_CHUNK, UPLOAD_LIMIT, uploadCreateSchema } from '../src/shared/uploads.js';
import { buildApp } from '../src/server/app.js';

test('large transfers preserve bytes, survive reopening, and replay chunks safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uploads-'));
  const store = new Store(join(dir, 'store.sqlite'));
  try {
    let uploads = new Uploads(store, join(dir, 'spool'));
    const bytes = Buffer.alloc(9 * 1024 * 1024 + 13, 19);
    const input = {
      id: randomUUID(),
      files: [
        { path: 'folder/nested/large.bin', size: bytes.length, type: 'application/octet-stream' },
        { path: 'folder/empty.txt', size: 0, type: 'text/plain' },
      ],
    };
    assert.deepEqual(uploads.create(input).offsets, [0, 0]);
    assert.throws(() => uploads.finish(input.id), /incomplete/);
    assert.throws(() => uploads.references([input.id]), /Finish uploading/);
    assert.throws(
      () => uploads.chunk(input.id, { index: 0, offset: 1, data: 'aGk=' }),
      /out of order/,
    );
    for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK) {
      const data = bytes.subarray(offset, offset + UPLOAD_CHUNK).toString('base64');
      const chunk = { index: 0, offset, data };
      const result = uploads.chunk(input.id, chunk);
      assert.deepEqual(uploads.chunk(input.id, chunk), result);
      if (offset === 0) {
        assert.throws(
          () =>
            uploads.chunk(input.id, {
              ...chunk,
              data: Buffer.alloc(UPLOAD_CHUNK, 20).toString('base64'),
            }),
          /does not match/,
        );
        uploads = new Uploads(store, join(dir, 'spool'));
        assert.equal(uploads.create(input).offsets[0], UPLOAD_CHUNK);
      }
    }
    const result = uploads.finish(input.id);
    assert.deepEqual(uploads.finish(input.id), result);
    assert.deepEqual(readFileSync(join(result.path, input.files[0].path)), bytes);
    assert.equal(statSync(join(result.path, input.files[0].path)).mode & 0o777, 0o600);
    assert.match(result.url, /^file:\/\//);
    assert.throws(
      () => uploads.chunk(input.id, { index: 0, offset: 0, data: 'aGk=' }),
      /already complete/,
    );
    const refs = uploads.references([input.id]);
    assert.equal(refs.files[0].path, result.path);
    assert.throws(() => uploads.cancel(input.id), /used by a task/);
    store.db
      .prepare("UPDATE uploads SET json=json_set(json,'$.updatedAt',0) WHERE id=?")
      .run(input.id);
    uploads.prune();
    assert.ok(existsSync(result.path));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transfers reject unsafe manifests, enforce size limits, and clean up unused files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uploads-'));
  const store = new Store(':memory:');
  try {
    const uploads = new Uploads(store, join(dir, 'spool'));
    const file = { path: 'one.txt', type: 'text/plain', size: 0 };
    for (const files of [
      [{ ...file, path: '../escape' }],
      [file, file],
      [file, { ...file, path: 'one.txt/child' }],
      [{ ...file, size: UPLOAD_LIMIT + 1 }],
    ])
      assert.equal(uploadCreateSchema.safeParse({ id: randomUUID(), files }).success, false);
    const id = randomUUID();
    uploads.create({ id, files: [file] });
    const ready = uploads.finish(id);
    uploads.cancel(id);
    uploads.cancel(id);
    assert.equal(existsSync(ready.path), false);
    uploads.create({ id, files: [file] });
    store.db.prepare("UPDATE uploads SET json=json_set(json,'$.updatedAt',0) WHERE id=?").run(id);
    assert.throws(() => uploads.finish(id), /expired/);
    uploads.prune();
    assert.equal(existsSync(ready.path), false);
    assert.throws(() => uploads.finish(id), /not found/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upload routes require operator access and reject unfinished execution references', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'upload-routes-'));
  const password = randomUUID();
  const { app } = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: password,
    sessionSecret: randomUUID(),
    collectors: { test: randomUUID() },
    execution: {
      enabled: true,
      collectorId: 'test',
      collectorToken: randomUUID(),
      machine: 'test',
      spoolPath: join(dir, 'spool'),
      backendUrl: 'http://127.0.0.1:1',
    },
  });
  try {
    const id = randomUUID();
    const payload = { id, files: [{ path: 'test.txt', type: 'text/plain', size: 2 }] };
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/uploads', payload })).statusCode,
      401,
    );
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password } });
    const headers = { authorization: `Bearer ${login.json().session}` };
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/uploads', headers, payload })).statusCode,
      200,
    );
    const result = await app.inject({
      method: 'POST',
      url: '/api/executions',
      headers,
      payload: {
        id: randomUUID(),
        mode: 'new',
        cwd: dir,
        prompt: 'Inspect',
        uploadIds: [id],
        skipGitRepoCheck: true,
      },
    });
    assert.equal(result.statusCode, 400);
    assert.match(result.json().error, /Finish uploading/);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/uploads/${id}/chunk`,
          headers,
          payload: { index: 0, offset: 0, data: 'aGk=' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: `/api/uploads/${id}/finish`, headers, payload: {} }))
        .statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: `/api/uploads/${id}/cancel`, headers, payload: {} }))
        .statusCode,
      200,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
