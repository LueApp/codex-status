import test from 'node:test';
import assert from 'node:assert/strict';
import { remoteApiClient } from '../src/web/api-client.js';

test('PC-scoped clients keep requests, retries and credentials on their original device', async (t) => {
  const requests: { url: string; options: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, options });
    return Response.json({ ok: true });
  });
  const a = remoteApiClient('https://example.test', 'a'.repeat(32));
  const b = remoteApiClient('https://example.test', 'b'.repeat(32));
  for (const path of [
    '/api/executions/shared/stop',
    '/api/executions/shared/steer',
    '/api/uploads',
    '/api/tasks/shared/review',
    '/api/response-image',
    '/api/directories',
    '/api/execution-options',
  ]) {
    await Promise.all([
      a.api(path, { method: 'POST', headers: { Authorization: 'private local token' } }),
      b.api(path, { method: 'POST' }),
    ]);
  }
  for (const [index, request] of requests.entries()) {
    assert.ok(
      request.url.includes(`/remote/machines/${(index % 2 === 0 ? 'a' : 'b').repeat(32)}/api/`),
    );
    const headers = new Headers(request.options.headers);
    assert.equal(headers.has('Authorization'), false);
    assert.equal(headers.get('X-Codex-Status'), '1');
    assert.equal(request.options.credentials, 'same-origin');
  }
  assert.notEqual(a.connectionScope(), b.connectionScope());
  assert.equal(a.isLocalConnection(), false);
  requests.length = 0;
  await Promise.all([
    a.openPreview!('http://localhost:1234/page'),
    b.openPreview!('http://localhost:1234/page'),
  ]);
  assert.deepEqual(
    requests.map((request) => request.url),
    [
      `https://example.test/remote/machines/${'a'.repeat(32)}/previews`,
      `https://example.test/remote/machines/${'b'.repeat(32)}/previews`,
    ],
  );
  await assert.rejects(a.api('/api/../auth/logout'), /Invalid machine API path/);
});

test('unavailable and disposed PC clients cannot fall back to another device', async (t) => {
  let available = true;
  const lifetime = new AbortController();
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const client = remoteApiClient(
    'https://example.test',
    'a'.repeat(32),
    () => available,
    lifetime.signal,
  );
  available = false;
  await assert.rejects(client.openPreview!('http://localhost:1234/'), /unavailable/);
  await assert.rejects(client.api('/api/executions', { method: 'POST' }), /unavailable/);
  assert.equal(request.mock.callCount(), 0);
  available = true;
  await client.api('/api/executions', { method: 'POST' });
  lifetime.abort();
  assert.equal(client.isAvailable(), false);
  await assert.rejects(client.api('/api/executions', { method: 'POST' }), { name: 'AbortError' });
  assert.equal(request.mock.callCount(), 1);
});
