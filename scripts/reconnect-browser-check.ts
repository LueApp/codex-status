import { chromium, expect, type Page } from '@playwright/test';
import Fastify from 'fastify';
import staticPlugin from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { ServerResponse } from 'node:http';
import { decodeJwt, SignJWT } from 'jose';
import { buildApp } from '../src/server/app.js';
import { seedDemo } from '../src/server/demo-data.js';

const site = Fastify({ logger: false });
await site.register(staticPlugin, { root: resolve('web-dist') });
await site.listen({ host: '127.0.0.1', port: 0 });
const siteOrigin = `http://127.0.0.1:${(site.server.address() as { port: number }).port}`;
const password = randomUUID(),
  sessionSecret = randomUUID();
const { app, store } = await buildApp({
  mode: 'local',
  viewerPassword: password,
  sessionSecret,
  collectors: { local: randomUUID() },
  dbPath: ':memory:',
  allowedOrigins: [siteOrigin],
});
seedDemo(store);
const streams = new Set<ServerResponse>();
app.server.on('request', (request, response) => {
  if (request.url !== '/api/events') return;
  streams.add(response);
  response.on('close', () => streams.delete(response));
});
await app.listen({ host: '127.0.0.1', port: 0 });
const service = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
const login = await app.inject({
  method: 'POST',
  url: '/api/login',
  headers: { origin: siteOrigin, 'x-codex-status': '1' },
  payload: { password },
});
expect(login.statusCode).toBe(200);
const session = login.json().session as string;
const browser = await chromium.launch({ headless: true });
const errors: string[] = [];
const live = (page: Page) => expect(page.locator('.feed-status')).toHaveText('Live updates');
const failAuth = (page: Page) =>
  expect(page.getByText('Reconnecting to your dashboard automatically…')).toBeVisible();
const sessionKey = `codex-status-session:${service}`;
const openSession = async (token = session) => {
  const context = await browser.newContext();
  await context.addInitScript(
    ({ service, token }) => {
      sessionStorage.setItem('codex-status-active-target', service);
      if (!sessionStorage.getItem(`codex-status-session:${service}`))
        sessionStorage.setItem(`codex-status-session:${service}`, token);
      localStorage.setItem(
        'codex-status-connections',
        JSON.stringify([{ address: service, label: 'Test PC' }]),
      );
    },
    { service, token },
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page };
};
const unavailable = (page: Page, healthy: () => boolean) =>
  page.route(`${service}/api/auth`, async (route) => {
    if (healthy()) await route.continue();
    else await route.abort('connectionfailed');
  });

try {
  // An existing browser session adopts a renewed token and keeps it across refresh.
  {
    const aged = await new SignJWT({ role: 'operator', origin: siteOrigin })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 25 * 60 * 60)
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(new TextEncoder().encode(sessionSecret));
    const { context, page } = await openSession(aged);
    await page.goto(siteOrigin);
    await live(page);
    const renewed = await page.evaluate((key) => sessionStorage.getItem(key), sessionKey);
    expect(renewed).not.toBe(aged);
    const claims = decodeJwt(renewed!);
    expect(claims.exp! - claims.iat!).toBe(30 * 86400);
    expect(claims.origin).toBe(siteOrigin);
    await page.reload();
    await live(page);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBe(renewed);
    await context.close();
  }

  // A restored tab retries transient failures without losing its stored session.
  {
    const { context, page } = await openSession();
    let attempts = 0;
    await page.route(`${service}/api/auth`, async (route) => {
      attempts++;
      if (attempts === 1) await route.abort('connectionfailed');
      else if (attempts === 2)
        await route.fulfill({
          status: 503,
          headers: { 'access-control-allow-origin': siteOrigin },
          json: { error: 'Service temporarily unavailable' },
        });
      else await route.continue();
    });
    await page.goto(siteOrigin);
    await failAuth(page);
    await live(page);
    expect(attempts).toBe(3);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBe(session);
    await context.close();
  }

  // Wake events bypass a pending retry even while browser timers are suspended.
  for (const event of ['online', 'focus', 'pageshow', 'visibilitychange']) {
    const { context, page } = await openSession();
    let healthy = false;
    await unavailable(page, () => healthy);
    await page.goto(siteOrigin);
    await failAuth(page);
    await page.clock.pauseAt(new Date());
    healthy = true;
    await page.evaluate((event) => {
      const source = event === 'visibilitychange' ? document : window;
      source.dispatchEvent(new Event(event));
    }, event);
    await live(page);
    await context.close();
  }

  // Sleep can suspend a request timeout as well as the scheduled retry.
  {
    const { context, page } = await openSession();
    let attempts = 0;
    await page.route(`${service}/api/auth`, async (route) => {
      attempts++;
      if (attempts > 1) await route.continue();
      // Leave the first request pending until the wake handler aborts it.
    });
    await page.goto(siteOrigin);
    await expect.poll(() => attempts).toBe(1);
    await page.clock.pauseAt(new Date());
    await page.clock.setSystemTime(new Date(Date.now() + 8 * 60 * 60 * 1000));
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await live(page);
    expect(attempts).toBe(2);
    await context.close();
  }

  // A valid auth recheck must restart SSE, even though authenticated remains true.
  {
    const { context, page } = await openSession();
    await page.goto(siteOrigin);
    await live(page);
    await page.getByPlaceholder('Search tasks…').fill('Keep this search');
    let attempts = 0;
    await page.route(`${service}/api/auth`, async (route) => {
      attempts++;
      if (attempts <= 2) await route.abort('connectionfailed');
      else await route.continue();
    });
    await page.route(
      `${service}/api/events`,
      (route) =>
        route.fulfill({
          status: 401,
          headers: { 'access-control-allow-origin': siteOrigin },
          json: { error: 'Recheck authentication' },
        }),
      { times: 1 },
    );
    for (const stream of streams) stream.end();
    await expect(page.locator('.feed-status')).toHaveText('Reconnecting to dashboard');
    await expect.poll(() => attempts).toBeGreaterThanOrEqual(2);
    await expect(page.getByPlaceholder('Search tasks…')).toHaveValue('Keep this search');
    await live(page);
    expect(attempts).toBe(3);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBe(session);
    await context.close();
  }

  // Clock jumps after sleep must replace a stale stream without waiting for the watchdog.
  {
    const { context, page } = await openSession();
    let connections = 0;
    page.on('request', (request) => {
      if (request.url() === `${service}/api/events`) connections++;
    });
    await page.goto(siteOrigin);
    await live(page);
    const before = connections;
    await page.clock.pauseAt(new Date());
    await page.clock.setSystemTime(new Date(Date.now() + 8 * 60 * 60 * 1000));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => connections).toBe(before + 1);
    await live(page);
    await context.close();
  }

  // User-selected connection settings cancel background retries.
  {
    const { context, page } = await openSession();
    let healthy = false,
      attempts = 0;
    await page.route(`${service}/api/auth`, async (route) => {
      attempts++;
      if (healthy) await route.continue();
      else await route.abort('connectionfailed');
    });
    await page.goto(siteOrigin);
    await failAuth(page);
    await page.getByRole('button', { name: 'Connect a different machine' }).click();
    await expect(page.getByRole('button', { name: 'Open dashboard', exact: true })).toBeVisible();
    const before = attempts;
    healthy = true;
    await page.clock.pauseAt(new Date());
    await page.clock.runFor(5000);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect(attempts).toBe(before);
    await expect(page.getByRole('button', { name: 'Open dashboard', exact: true })).toBeVisible();
    await context.close();
  }

  // An actually expired token still requires authentication, rather than endless retries.
  {
    const expired = await new SignJWT({ role: 'operator', origin: siteOrigin })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1)
      .sign(new TextEncoder().encode(sessionSecret));
    const { context, page } = await openSession(expired);
    await page.goto(siteOrigin);
    await expect(page.getByRole('button', { name: 'Open dashboard', exact: true })).toBeVisible();
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBeNull();
    await context.close();
  }
  expect(errors).toEqual([]);
  console.log(
    'Reconnect browser PASS: renewable sessions across refresh, restored-session retries, temporary server errors, online/focus/pageshow/visibility recovery, SSE auth recheck with preserved dashboard state, sleep recovery, retry cancellation and expired-session handling.',
  );
} finally {
  await browser.close();
  await app.close();
  await site.close();
}
