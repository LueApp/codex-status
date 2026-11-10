import test from 'node:test';
import assert from 'node:assert/strict';
import { directApiClient, remoteApiClient } from '../src/web/api-client.js';
import { sessionRenewalHeader } from '../src/shared/session.js';

test('direct clients isolate destinations and credentials through delayed renewal and rejection', async (t) => {
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'https://dashboard.test' },
  });
  t.after(() => {
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  let aToken = 'a-original',
    bToken = 'b-original';
  const a = directApiClient(
    'http://127.0.0.1:4310',
    () => aToken,
    (value) => {
      aToken = value;
    },
  );
  const b = directApiClient(
    'https://other-pc.test',
    () => bToken,
    (value) => {
      bToken = value;
    },
  );
  const calls: { url: string; headers: Headers; credentials?: RequestCredentials }[] = [];
  let finish: (response: Response) => void = () => {};
  t.mock.method(globalThis, 'fetch', (url: URL, options: RequestInit) => {
    calls.push({
      url: String(url),
      headers: new Headers(options.headers),
      credentials: options.credentials,
    });
    if (url.hostname === '127.0.0.1')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Promise.resolve(
      Response.json({ ok: true }, { headers: { [sessionRenewalHeader]: 'b-renewed' } }),
    );
  });
  const delayed = a.api('/api/uploads', { method: 'POST' });
  await b.api('/api/executions', { method: 'POST', headers: { Authorization: 'a-original' } });
  finish(Response.json({ ok: true }, { headers: { [sessionRenewalHeader]: 'a-renewed' } }));
  await delayed;
  assert.equal(aToken, 'a-renewed');
  assert.equal(bToken, 'b-renewed');
  const recheck = a.request('/api/events');
  finish(Response.json({ error: 'Recheck authentication' }, { status: 401 }));
  assert.equal((await recheck).status, 401);
  assert.equal(
    aToken,
    'a-renewed',
    'A stream must allow auth rechecking before discarding the login',
  );
  assert.deepEqual(
    calls
      .slice(0, 2)
      .map((call) => [call.url, call.headers.get('Authorization'), call.credentials]),
    [
      ['http://127.0.0.1:4310/api/uploads', 'Bearer a-original', 'omit'],
      ['https://other-pc.test/api/executions', 'Bearer b-original', 'omit'],
    ],
  );
  const rejected = a.api('/api/auth');
  aToken = 'a-new-login';
  finish(Response.json({ error: 'Expired' }, { status: 401 }));
  await assert.rejects(rejected, /Expired/);
  assert.equal(aToken, 'a-new-login');
  assert.equal(bToken, 'b-renewed');
  assert.equal(a.isLocalConnection(), true);
  await assert.rejects(a.api('/api/../auth/logout'), /Invalid machine API path/);
});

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
