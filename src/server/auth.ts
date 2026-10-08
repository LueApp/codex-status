import { createHash, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { FastifyRequest } from 'fastify';
import { allowedRemoteRequest } from '../shared/remote.js';
import { sessionLifetimeSeconds, sessionRenewWindowSeconds } from '../shared/session.js';

export interface AuthConfig {
  mode: 'local' | 'cloudflare';
  viewerPassword: string;
  sessionSecret: string;
  collectors: Record<string, string>;
  cfIssuer?: string;
  cfViewerAudience?: string;
  cfIngestAudience?: string;
  accessVerifier?: (token: string, audience: string) => Promise<JWTPayload>;
  operatorEmails?: string[];
}
export function equalSecret(a: string, b: string) {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  );
}
export function createAuth(config: AuthConfig, remoteSecret?: string) {
  const isRemote = (req: FastifyRequest) =>
    !!remoteSecret &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip) &&
    typeof req.headers['x-codex-remote-internal'] === 'string' &&
    equalSecret(req.headers['x-codex-remote-internal'], remoteSecret) &&
    allowedRemoteRequest(req.method, req.url);
  if (
    !Object.keys(config.collectors).length ||
    Object.values(config.collectors).some((t) => typeof t !== 'string' || t.length < 32)
  )
    throw new Error('Configure collector tokens of at least 32 characters');
  if (
    config.mode === 'local' &&
    (config.viewerPassword.length < 16 || config.sessionSecret.length < 32)
  )
    throw new Error('Configure a viewer password and session secret');
  if (
    config.mode === 'cloudflare' &&
    (!config.cfIssuer ||
      !config.cfViewerAudience ||
      !config.cfIngestAudience ||
      config.cfViewerAudience === config.cfIngestAudience)
  )
    throw new Error('Configure distinct Cloudflare viewer and ingestion audiences');
  if (config.cfIssuer && !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(config.cfIssuer))
    throw new Error('Invalid Cloudflare team issuer');
  const jwks = config.cfIssuer
    ? createRemoteJWKSet(new URL(`${config.cfIssuer}/cdn-cgi/access/certs`))
    : null;
  const verify =
    config.accessVerifier ??
    (async (token: string, audience: string) =>
      (await jwtVerify(token, jwks!, { issuer: config.cfIssuer, audience, algorithms: ['RS256'] }))
        .payload);
  const key = new TextEncoder().encode(config.sessionSecret);
  const localSession = async (req: FastifyRequest) => {
    const bearer = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null;
    const cookie = req.headers.cookie
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith('dashboard_session='))
      ?.slice(18);
    const token = bearer ?? cookie;
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: 'codex-status',
        audience: 'viewer',
        algorithms: ['HS256'],
      });
      const origin = req.headers.origin ?? `${req.protocol}://${req.headers.host}`;
      if (payload.origin && payload.origin !== origin) return null;
      return payload;
    } catch {
      return null;
    }
  };
  const issue = (origin?: string, role: 'operator' | 'viewer' = 'operator') => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ role, ...(origin ? { origin } : {}) })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(issuedAt)
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime(issuedAt + sessionLifetimeSeconds)
      .sign(key);
  };
  return {
    isRemote,
    issue,
    async renew(req: FastifyRequest) {
      if (config.mode !== 'local' || isRemote(req)) return null;
      const payload = await localSession(req);
      if (
        !payload ||
        (payload.role !== 'operator' && payload.role !== 'viewer') ||
        typeof payload.exp !== 'number' ||
        payload.exp - Math.floor(Date.now() / 1000) > sessionRenewWindowSeconds
      )
        return null;
      return issue(typeof payload.origin === 'string' ? payload.origin : undefined, payload.role);
    },
    async login(password: string, origin?: string) {
      if (config.mode !== 'local' || !equalSecret(password, config.viewerPassword)) return null;
      return issue(origin);
    },
    async viewer(req: FastifyRequest) {
      if (isRemote(req)) return true;
      try {
        if (config.mode === 'cloudflare') {
          const token = req.headers['cf-access-jwt-assertion'];
          if (typeof token !== 'string') return false;
          const payload = await verify(token, config.cfViewerAudience!);
          return typeof payload.email === 'string' && payload.email.length > 0;
        }
        const payload = await localSession(req);
        return payload?.role === 'viewer' || payload?.role === 'operator';
      } catch {
        return false;
      }
    },
    async operator(req: FastifyRequest) {
      if (isRemote(req)) return true;
      if (config.mode === 'local') return (await localSession(req))?.role === 'operator';
      try {
        const token = req.headers['cf-access-jwt-assertion'];
        if (typeof token !== 'string') return false;
        const payload = await verify(token, config.cfViewerAudience!);
        return (
          typeof payload.email === 'string' && !!config.operatorEmails?.includes(payload.email)
        );
      } catch {
        return false;
      }
    },
    async collector(req: FastifyRequest): Promise<string | null> {
      const id = req.headers['x-collector-id'];
      if (typeof id !== 'string' || !Object.hasOwn(config.collectors, id)) return null;
      if (!equalSecret(req.headers.authorization ?? '', `Bearer ${config.collectors[id]}`))
        return null;
      if (config.mode === 'cloudflare') {
        try {
          const token = req.headers['cf-access-jwt-assertion'];
          if (typeof token !== 'string') return null;
          await verify(token, config.cfIngestAudience!);
        } catch {
          return null;
        }
      }
      return id;
    },
  };
}
