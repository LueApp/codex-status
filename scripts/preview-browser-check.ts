import { chromium, expect, type BrowserContext } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { buildApp } from '../src/server/app.js';
import { githubFixture, localRelay, login, post, until } from '../tests/remote-harness.js';
import type { TaskEvent } from '../src/shared/events.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-preview-browser-'));
const github = githubFixture();
const relay = await localRelay(join(dir, 'relay'), github, 0, true, {
  PREVIEW_DOMAIN: 'preview.localhost',
});
const owner = await login(relay.origin, github, { id: 101, login: 'alice' });
const pc = await buildApp({
  dbPath: ':memory:',
  mode: 'local',
  viewerPassword: randomUUID(),
  sessionSecret: randomUUID(),
  collectors: { local: randomUUID() },
});
const seenHeaders: Record<string, string | string[] | undefined>[] = [];
const local = createServer(async (req, res) => {
  seenHeaders.push(req.headers);
  const path = new URL(req.url!, 'http://localhost').pathname;
  if (path === '/style.css') {
    res.writeHead(200, { 'Content-Type': 'text/css' });
    res.end('h1 { color: rgb(10, 80, 150); }');
  } else if (path === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(`
    document.getElementById('increment').onclick=async()=>{const r=await fetch('/api/count',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:7})});document.getElementById('count').textContent=await r.text()};
    document.getElementById('socket').onclick=()=>{window.testSocket=new WebSocket('ws://'+location.host+'/socket','echo');testSocket.onopen=()=>testSocket.send('hello');testSocket.onmessage=e=>document.getElementById('socket-result').textContent=e.data};
    const events=new EventSource('/events');events.onmessage=e=>{document.getElementById('event-result').textContent=e.data;events.close()};
  `);
  } else if (path === '/api/count') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('count=7; cookie=' + (req.headers.cookie ?? ''));
  } else if (path === '/submit') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(
      `<h1>Form received</h1><p>${Buffer.concat(chunks).toString().replaceAll('<', '&lt;')}</p>`,
    );
  } else if (path === '/redirect') {
    res.writeHead(302, {
      Location: `http://localhost:${(local.address() as { port: number }).port}/page1/page2?redirected=yes`,
    });
    res.end();
  } else if (path === '/page1/redirect-relative') {
    res.writeHead(302, { Location: 'page2?relative=yes' });
    res.end();
  } else if (path === '/components/panel') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><style>
      body { margin: 0; } #panel { display: grid; grid-template-columns: 80px 120px; gap: 16px; }
      #panel.expanded { gap: 32px; }
      </style></head><body><div id="panel"><button id="expand">Expand</button><span id="label">Embedded component</span></div>
      <script>document.getElementById('expand').onclick=()=>document.getElementById('panel').classList.add('expanded')</script></body></html>`);
  } else if (path === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: streaming works\n\n');
    setTimeout(() => res.end(), 100);
  } else if (path === '/binary') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.from([0, 7, 255]));
  } else {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': 'app_session=hello; Domain=localhost; Path=/; HttpOnly',
    });
    res.end(
      `<!doctype html><html><head><title>PC local preview</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head><body><h1>Interactive app on PC A</h1><a href="/redirect">Navigate</a><a href="/page1/redirect-relative">Relative navigation</a><iframe title="Component" src="/components/panel"></iframe><form action="/submit" method="post"><label>Message<input name="message"></label><button>Submit form</button></form><button id="increment">Call API</button><p id="count"></p><button id="socket">Connect socket</button><p id="socket-result"></p><p id="event-result"></p></body></html>`,
    );
  }
});
const sockets = new WebSocketServer({ server: local });
sockets.on('connection', (socket, request) => {
  seenHeaders.push(request.headers);
  socket.on('message', (data) => socket.send('echo:' + data.toString()));
});
const browser = await chromium.launch({ headless: true });
let context: BrowserContext | undefined;
try {
  await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
  const appPort = (local.address() as { port: number }).port;
  await pc.app.listen({ host: '127.0.0.1', port: 0 });
  const pair = (await pc.remote.startPair(relay.origin)).pairing!;
  expect(
    (await post(relay.origin, '/remote/enrollment/claim', { code: pair.code }, owner)).status,
  ).toBe(200);
  await pc.remote.confirm(pair.id, 'github:101');
  await until(() => pc.remote.status().state === 'connected', 'PC not connected');
  const deviceId = JSON.parse(
    (pc.store.db.prepare('SELECT json FROM remote_control').get() as { json: string }).json,
  ).deviceId;
  const taskId = randomUUID();
  const url = `http://127.0.0.1:${appPort}/page1/page2?name=test#section`;
  const data: TaskEvent['data'][] = [
    {
      kind: 'created',
      title: 'Preview fixture',
      objective: 'Open a PC-local app',
      project: 'fixture',
      machine: 'PC A',
      demo: false,
    },
    {
      kind: 'progress',
      text: `Open [local app](${url}) or use \`127.0.0.1:${appPort}/page1/page2\`.`,
    },
  ];
  pc.store.ingest(
    'local',
    data.map((data, i) => ({
      version: 1,
      id: randomUUID(),
      taskId,
      seq: i + 1,
      at: new Date().toISOString(),
      data,
    })),
  );
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([
    {
      name: 'dev_codex_account',
      value: owner.split('=')[1],
      url: relay.origin,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
  const errors: string[] = [];
  context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));
  // Browser may reach only the relay port, never the app or PC service directly.
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.port === new URL(relay.origin).port &&
      (url.hostname === '127.0.0.1' || url.hostname.endsWith('.preview.localhost'))
      ? route.continue()
      : route.abort();
  });
  const page = await context.newPage();
  await page.goto(`${relay.origin}/#remote`);
  await page.getByRole('button', { name: 'All PCs overview', exact: true }).click();
  const link = page.getByRole('button', { name: 'local app Open preview ↗', exact: true }).first();
  await expect(link).toBeVisible();
  const popupEvent = context.waitForEvent('page');
  await link.click();
  const preview = await popupEvent;
  preview.on('console', (message) => {
    if (message.type() === 'error') console.log('Preview browser:', message.text());
  });
  preview.on('websocket', (socket) =>
    socket.on('socketerror', (error) => console.log('Preview socket:', error)),
  );
  await expect(preview.getByRole('heading', { name: 'Interactive app on PC A' })).toBeVisible({
    timeout: 20000,
  });
  expect(new URL(preview.url()).hostname).toMatch(/^[a-f0-9]{32}\.preview\.localhost$/);
  expect(new URL(preview.url()).pathname).toBe('/page1/page2');
  expect(new URL(preview.url()).search).toBe('?name=test');
  expect(new URL(preview.url()).hash).toBe('#section');
  expect(await preview.evaluate(() => window.opener)).toBeNull();
  await expect(preview.locator('h1')).toHaveCSS('color', 'rgb(10, 80, 150)');
  const component = preview.frameLocator('iframe[title="Component"]');
  await expect(component.locator('#label')).toHaveText('Embedded component');
  await expect(component.locator('#panel')).toHaveCSS('column-gap', '16px');
  await component.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(component.locator('#panel')).toHaveCSS('column-gap', '32px');
  await expect(preview.locator('#event-result')).toHaveText('streaming works');
  await preview.getByRole('button', { name: 'Call API', exact: true }).click();
  await expect(preview.locator('#count')).toHaveText('count=7; cookie=app_session=hello');
  await preview.getByRole('button', { name: 'Connect socket', exact: true }).click();
  await expect(preview.locator('#socket-result'))
    .toHaveText('echo:hello', { timeout: 10000 })
    .catch((error) => {
      console.log(
        'Local WebSocket opens:',
        seenHeaders.filter((headers) => headers.upgrade).length,
      );
      throw error;
    });
  expect(
    await preview.evaluate(async () => [
      ...new Uint8Array(await (await fetch('/binary')).arrayBuffer()),
    ]),
  ).toEqual([0, 7, 255]);
  mkdirSync('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/remote-preview-launch.png', fullPage: true });
  await preview.screenshot({ path: 'artifacts/remote-preview-interaction.png', fullPage: true });
  const reopenedEvent = context.waitForEvent('page');
  await link.click();
  const reopened = await reopenedEvent;
  await expect(reopened.getByRole('heading', { name: 'Interactive app on PC A' })).toBeVisible();
  expect(new URL(reopened.url()).origin).toBe(new URL(preview.url()).origin);
  expect(await relay.db.prepare('SELECT count(*) AS n FROM previews').first('n')).toBe(1);
  await reopened.close();
  await preview.getByRole('link', { name: 'Relative navigation', exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'Interactive app on PC A' })).toBeVisible();
  expect(new URL(preview.url()).pathname).toBe('/page1/page2');
  expect(new URL(preview.url()).search).toBe('?relative=yes');
  await preview.getByRole('link', { name: 'Navigate', exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'Interactive app on PC A' })).toBeVisible();
  expect(new URL(preview.url()).search).toBe('?redirected=yes');
  await preview.getByLabel('Message', { exact: true }).fill('remote interaction');
  await preview.getByRole('button', { name: 'Submit form', exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'Form received' })).toBeVisible();
  await expect(preview.locator('p')).toHaveText('message=remote+interaction');
  const cookies = await context.cookies(preview.url());
  expect(cookies.find((cookie) => cookie.name === 'dev_codex_preview')?.httpOnly).toBe(true);
  expect(cookies.some((cookie) => cookie.name === 'dev_codex_account')).toBe(false);
  expect(
    seenHeaders.every(
      (headers) =>
        !String(headers.cookie).includes('codex_preview') && !headers['x-codex-remote-internal'],
    ),
  ).toBe(true);
  const unauthenticated = await browser.newContext();
  const rejected = await unauthenticated.request.get(preview.url());
  expect(rejected.status()).toBe(401);
  await unauthenticated.close();
  expect(
    (
      await post(
        relay.origin,
        `/remote/machines/${deviceId}/previews`,
        { url: 'http://192.168.1.1/' },
        owner,
      )
    ).status,
  ).toBe(400);
  const otherUser = await login(relay.origin, github, { id: 202, login: 'bob' });
  expect(
    (await post(relay.origin, `/remote/machines/${deviceId}/previews`, { url }, otherUser)).status,
  ).toBe(404);
  await preview.goto(new URL('/page1/page2', preview.url()).href);
  await preview.getByRole('button', { name: 'Connect socket', exact: true }).click();
  await expect(preview.locator('#socket-result')).toHaveText('echo:hello');
  await page.getByRole('button', { name: 'Stop preview', exact: true }).first().click();
  await expect.poll(() => preview.evaluate(() => (window as any).testSocket.readyState)).toBe(3);

  const closed = await preview.reload();
  expect(closed?.status()).toBe(410);
  expect(errors).toEqual([]);
  console.log(
    'Remote previews PASS: isolated popup, nested path/query/hash, CSS/JS, interactive iframe layout, forms, fetch, cookies, absolute/relative redirects, SSE, WebSocket echo, binary bytes, account isolation, no relay credential forwarding, and explicit close. Real local relay and PC service; browser has no direct app route.',
  );
} finally {
  await context?.close();
  await browser.close();
  await pc.app.close();
  for (const socket of sockets.clients) socket.terminate();
  await new Promise<void>((resolve) => sockets.close(() => resolve()));
  await new Promise<void>((resolve) => local.close(() => resolve()));
  await relay.mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
