import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeJwt, SignJWT } from 'jose';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { sessionLifetimeSeconds, sessionRenewalHeader } from '../src/shared/session.js';

const origin = 'https://codex-status.lue-app.com';
const config: AppConfig = {
  mode: 'local',
  dbPath: ':memory:',
  viewerPassword: 'p'.repeat(32),
  sessionSecret: 's'.repeat(32),
  collectors: { local: 'c'.repeat(32) },
  allowedOrigins: [origin],
};
const header = sessionRenewalHeader.toLowerCase();
const token = (role: string, expiry: number, boundOrigin?: string) =>
  new SignJWT({ role, ...(boundOrigin ? { origin: boundOrigin } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('codex-status')
    .setAudience('viewer')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 25 * 60 * 60)
    .setExpirationTime(expiry)
    .sign(new TextEncoder().encode(config.sessionSecret));

test('local login lasts 30 days and fresh sessions do not renew on every request', async () => {
  const { app } = await buildApp(config);
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    const session = login.json().session as string;
    const claims = decodeJwt(session);
    assert.equal(claims.exp! - claims.iat!, sessionLifetimeSeconds);
    assert.match(String(login.headers['set-cookie']), /HttpOnly; SameSite=Strict; Max-Age=2592000/);
    const auth = await app.inject({
      url: '/api/auth',
      headers: { authorization: `Bearer ${session}` },
    });
    assert.equal(auth.json().authenticated, true);
    assert.equal(auth.headers[header], undefined);
  } finally {
    await app.close();
  }
});

test('legacy and aged sessions renew without changing role or approved origin', async () => {
  const { app } = await buildApp(config);
  try {
    for (const role of ['viewer', 'operator']) {
      const old = await token(role, Math.floor(Date.now() / 1000) + 3600, origin);
      const response = await app.inject({
        url: '/api/auth',
        headers: { origin, authorization: `Bearer ${old}` },
      });
      assert.equal(response.json().authenticated, true);
      const renewed = String(response.headers[header]);
      assert.notEqual(renewed, old);
      const claims = decodeJwt(renewed);
      assert.equal(claims.role, role);
      assert.equal(claims.origin, origin);
      assert.equal(claims.exp! - claims.iat!, sessionLifetimeSeconds);
      assert.equal(response.headers['access-control-expose-headers'], sessionRenewalHeader);
      assert.match(String(response.headers['set-cookie']), /Max-Age=2592000/);
      assert.equal(
        (
          await app.inject({
            url: '/api/snapshot',
            headers: { origin, authorization: `Bearer ${renewed}` },
          })
        ).statusCode,
        200,
      );
      assert.equal(
        (
          await app.inject({ url: '/api/auth', headers: { authorization: `Bearer ${renewed}` } })
        ).json().authenticated,
        false,
      );
    }
  } finally {
    await app.close();
  }
});

test('same-origin cookie sessions renew, while expired tokens and sign-out do not renew', async () => {
  const { app } = await buildApp(config);
  try {
    const old = await token('operator', Math.floor(Date.now() / 1000) + 3600);
    const headers = { cookie: `dashboard_session=${old}` };
    const renewed = await app.inject({ url: '/api/snapshot', headers });
    assert.equal(renewed.statusCode, 200);
    assert.ok(renewed.headers[header]);
    assert.match(String(renewed.headers['set-cookie']), /Max-Age=2592000/);
    const logout = await app.inject({ method: 'POST', url: '/api/logout', headers });
    assert.equal(logout.statusCode, 200);
    assert.equal(logout.headers[header], undefined);
    assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
    const expired = await token('operator', Math.floor(Date.now() / 1000) - 1);
    for (const url of ['/api/auth', '/api/snapshot']) {
      const result = await app.inject({ url, headers: { authorization: `Bearer ${expired}` } });
      assert.equal(result.headers[header], undefined);
      assert.equal(result.headers['set-cookie'], undefined);
      if (url === '/api/auth') assert.equal(result.json().authenticated, false);
      else assert.equal(result.statusCode, 401);
    }
  } finally {
    await app.close();
  }
});
