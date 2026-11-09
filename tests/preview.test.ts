import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Previews } from '../src/server/previews.js';
import { localhostURL, PREVIEW_LIFETIME } from '../src/shared/preview.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';

const id = () => randomBytes(16).toString('hex');
test('preview targets accept only explicit loopback URLs and a narrow API transport', () => {
  for (const url of [
    '127.0.0.1:1234/page1/page2?x=1#part',
    'http://localhost:1234/',
    'https://[::1]:1234/',
  ])
    assert.ok(localhostURL(url), url);
  for (const url of [
    'http://example.com/',
    'http://127.1/',
    'http://2130706433/',
    'http://127.0.0.1.evil.test/',
    'http://user:pass@localhost/',
    'file:///tmp/a',
    'http://localhost:99999/',
    'http://localhost/\\evil',
    'http://localhost/\n',
  ])
    assert.equal(localhostURL(url), null, url);
  const key = id();
  assert.equal(allowedRemoteRequest('POST', `/api/previews/${key}/http`), true);
  assert.equal(allowedRemoteRequest('POST', `/api/previews/${key}/ws/${key}/send`), true);
  assert.equal(allowedRemoteRequest('GET', '/api/previews'), false);
  assert.equal(allowedRemoteRequest('POST', '/api/previews/../executions'), false);
});

test('PC preview capabilities stream HTTP and WebSockets, strip relay credentials and reject other grants', async () => {
  const seen: { url: string; cookie?: string; secret?: string; origin?: string }[] = [];
  const server = createServer(async (req, res) => {
    seen.push({
      url: req.url!,
      cookie: req.headers.cookie,
      secret: req.headers['x-codex-remote-internal'] as string,
      origin: req.headers.origin,
    });
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: first\n\n');
      setTimeout(() => res.end('data: second\n\n'), 150);
    } else if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/next', 'Set-Cookie': 'app=one; Path=/; HttpOnly' });
      res.end();
    } else {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(chunk);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.concat(parts).length ? Buffer.concat(parts) : Buffer.from([0, 1, 255]));
    }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    assert.equal(request.headers.cookie, 'app=one');
    socket.send('ready');
    socket.on('message', (data, binary) => socket.send(data, { binary }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const previews = new Previews(() => 4310),
    key = id(),
    other = id();
  const origin = `http://localhost:${port}`;
  try {
    previews.create({ id: key, origin, expiresAt: Date.now() + PREVIEW_LIFETIME });
    previews.create({ id: other, origin, expiresAt: Date.now() + PREVIEW_LIFETIME });
    assert.throws(
      () =>
        previews.create({
          id: id(),
          origin: 'http://localhost:4310',
          expiresAt: Date.now() + 10000,
        }),
      /cannot be previewed/,
    );
    assert.throws(
      () =>
        previews.create({
          id: id(),
          origin: 'http://localhost:7878',
          expiresAt: Date.now() + 10000,
        }),
      /cannot be previewed/,
    );
    await assert.rejects(
      previews.http(key, { method: 'GET', path: '//example.com/', headers: [] }),
    );
    const headers = [
      ['Cookie', '__Host-codex_preview=secret; dev_codex_preview=secret; app=one'],
      ['X-Codex-Remote-Internal', 'private'],
      ['Origin', 'https://preview.example.test'],
    ];
    const request = await previews.http(key, {
      method: 'POST',
      path: '/page1/page2?x=1',
      headers,
      body: Buffer.from('name=value').toString('base64'),
    });
    await assert.rejects(previews.readHTTP(other, request.id), /expired/);
    const chunks: Buffer[] = [];
    let done = false;
    while (!done) {
      const chunk = await previews.readHTTP(key, request.id);
      chunks.push(Buffer.from(chunk.data, 'base64'));
      done = chunk.done;
    }
    assert.equal(Buffer.concat(chunks).toString(), 'name=value');
    assert.deepEqual(seen[0], {
      url: '/page1/page2?x=1',
      cookie: 'app=one',
      secret: undefined,
      origin,
    });
    const redirect = await previews.http(key, { method: 'GET', path: '/redirect', headers: [] });
    assert.equal(redirect.status, 302);
    assert.ok(
      redirect.headers.some(
        ([key, value]) => key.toLowerCase() === 'location' && value === '/next',
      ),
    );
    previews.closeHTTP(key, redirect.id);
    const stream = await previews.http(key, { method: 'GET', path: '/stream', headers: [] });
    const first = await previews.readHTTP(key, stream.id);
    assert.equal(Buffer.from(first.data, 'base64').toString(), 'data: first\n\n');
    assert.equal(first.done, false);
    const second = await previews.readHTTP(key, stream.id);
    assert.equal(Buffer.from(second.data, 'base64').toString(), 'data: second\n\n');
    const socket = await previews.ws(key, { path: '/socket', headers, protocols: ['echo'] });
    assert.equal(socket.protocol, 'echo');
    const ready = await previews.readWS(key, socket.id);
    assert.equal(Buffer.from(ready.frames[0].data, 'base64').toString(), 'ready');
    await previews.sendWS(key, socket.id, {
      data: Buffer.from([0, 7, 255]).toString('base64'),
      binary: true,
    });
    const echo = await previews.readWS(key, socket.id);
    assert.equal(echo.frames[0].binary, true);
    assert.deepEqual(Buffer.from(echo.frames[0].data, 'base64'), Buffer.from([0, 7, 255]));
    previews.close(key);
    await assert.rejects(previews.readWS(key, socket.id), /expired/);
  } finally {
    previews.closeAll();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
