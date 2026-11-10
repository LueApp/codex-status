import {
  body,
  hash,
  HttpError,
  json,
  ownedDevice,
  random,
  rate,
  requireUser,
  type Env,
} from './common.js';
import {
  authenticatedPreview,
  getPreview,
  previewAPI,
  previewDomain,
  previewOrigin,
} from './preview-common.js';
import {
  localhostURL,
  PREVIEW_BODY_LIMIT,
  PREVIEW_LIFETIME,
  bytesToBase64,
  base64ToBytes,
  previewCookieName,
  previewHeaders,
  type PreviewHead,
  type PreviewChunk,
} from '../src/shared/preview.js';

export async function createPreview(req: Request, env: Env, machineId: string) {
  previewDomain(env);
  const user = await requireUser(req, env),
    device = await ownedDevice(env, machineId, user);
  await rate(env, `preview-create:${user.id}`, 10);
  await env.ACCOUNT_DB.prepare('DELETE FROM previews WHERE expires_at<=?').bind(Date.now()).run();
  const input = await body(req);
  const target = typeof input.url === 'string' && localhostURL(input.url);
  if (!target) throw new HttpError(400, 'Enter an HTTP or HTTPS localhost URL.');
  const id = random(16),
    origin = previewOrigin(env, id),
    token = random();
  const expiresAt = Math.min(Date.now() + PREVIEW_LIFETIME, user.expiresAt);
  // Check capability before sending new APIs to an older PC agent.
  const authResponse = await env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(device.id)).fetch(
    'https://relay/internal/request',
    {
      method: 'POST',
      body: JSON.stringify({ method: 'GET', path: '/api/auth' }),
    },
  );
  const auth: any = await authResponse.json();
  if (!authResponse.ok) throw new HttpError(authResponse.status, auth.error ?? 'PC unavailable.');
  if (!auth.canPreview)
    throw new HttpError(409, 'Update this PC’s Codex Status service to use remote previews.');
  await previewAPI(env, device.id, '/api/previews', { id, origin: target.origin, expiresAt });
  try {
    const fresh = await requireUser(req, env);
    if (fresh.sessionHash !== user.sessionHash) throw new HttpError(401, 'Account changed.');
    await ownedDevice(env, device.id, fresh);
    const created = await env.ACCOUNT_DB.prepare(
      'INSERT INTO previews SELECT ?,?,?,?,?,?,?,?,NULL,? WHERE (SELECT count(*) FROM previews WHERE user_id=? AND expires_at>?)<16 RETURNING id',
    )
      .bind(
        id,
        device.id,
        user.sessionHash,
        user.id,
        target.origin,
        target.pathname + target.search + target.hash,
        await hash(token),
        Date.now() + 90000,
        expiresAt,
        user.id,
        Date.now(),
      )
      .first();
    if (!created) throw new HttpError(429, 'Close another preview before opening more.');
  } catch (error) {
    await previewAPI(env, device.id, `/api/previews/${id}/close`).catch(() => {});
    throw error;
  }
  return json({
    id,
    url: `${origin}/_codex_preview/connect#${token}`,
    pageUrl: `${origin}/_codex_preview/connect`,
    expiresAt,
    machine: device.name,
  });
}
export async function closePreview(req: Request, env: Env, id: string) {
  const user = await requireUser(req, env);
  const grant = await getPreview(env, id);
  if (grant.user_id !== user.id) throw new HttpError(404, 'Preview unavailable.');
  await env.ACCOUNT_DB.prepare('DELETE FROM previews WHERE id=? AND user_id=?')
    .bind(id, user.id)
    .run();
  await previewAPI(env, grant.device_id, `/api/previews/${id}/close`).catch(() => {});
  return json({ ok: true });
}
function bootstrapPage() {
  const nonce = random(16);
  const script = `const token=location.hash.slice(1);history.replaceState(null,'','/_codex_preview/connect');fetch(token?'/_codex_preview/connect':'/_codex_preview/session',token?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})}:{}).then(async r=>{const v=await r.json();if(!r.ok)throw Error(v.error);location.replace(v.path)}).catch(e=>document.getElementById('status').textContent=e.message);`;
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Opening private preview</title></head><body><p id="status">Opening your PC’s preview…</p><script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
async function requestBody(req: Request) {
  if (!req.body) return undefined;
  const reader = req.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0,
    timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, 10000);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (timedOut) throw new HttpError(408, 'Preview upload timed out.');
      if (done) break;
      size += value.length;
      if (size > PREVIEW_BODY_LIMIT)
        throw new HttpError(413, 'Preview request bodies are limited to 2 MiB.');
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    return bytesToBase64(all);
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => {});
  }
}
function responseHeaders(head: PreviewHead, localURL: URL, publicOrigin: string, env: Env) {
  const headers = new Headers();
  for (const [key, value] of previewHeaders.parse(head.headers)) {
    if (
      /^(?:connection|transfer-encoding|content-length|keep-alive|upgrade|trailer|proxy-.*|clear-site-data|service-worker-allowed)$/i.test(
        key,
      )
    )
      continue;
    if (/[\r\n\0]/.test(key + value)) throw new HttpError(502, 'Invalid local response headers.');
    if (key.toLowerCase() === 'set-cookie') {
      const name = value.split('=', 1)[0].trim();
      if (['__Host-codex_preview', 'dev_codex_preview'].includes(name)) continue;
      let cookie = value
        .split(';')
        .filter(
          (part, index) => index === 0 || part.split('=', 1)[0].trim().toLowerCase() !== 'domain',
        )
        .join(';');
      if (publicOrigin.startsWith('https:') && !/;\s*secure(?:;|$)/i.test(cookie))
        cookie += '; Secure';
      headers.append(key, cookie);
    } else if (key.toLowerCase() === 'location') {
      const target = new URL(value, localURL);
      if (!['http:', 'https:'].includes(target.protocol))
        throw new HttpError(409, 'This app redirected to an unsupported URL.');
      if (localhostURL(target.href)) {
        const original = localURL;
        if (target.port !== original.port || target.protocol !== original.protocol)
          throw new HttpError(
            409,
            'This app redirected to another local port. Open that address as a separate preview.',
          );
        headers.set(key, publicOrigin + target.pathname + target.search + target.hash);
      } else headers.set(key, value);
    } else headers.append(key, value);
  }
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Access-Control-Allow-Credentials');
  headers.append('Content-Security-Policy', `frame-ancestors 'self' ${env.APP_ORIGIN}`);
  return headers;
}
export async function servePreview(req: Request, env: Env) {
  try {
    const url = new URL(req.url),
      domain = previewDomain(env)!;
    const id = url.hostname.slice(0, -(domain.length + 1));
    if (url.origin !== previewOrigin(env, id)) throw new HttpError(403, 'Invalid preview origin.');
    const grant = await getPreview(env, id);
    if (url.pathname === '/_codex_preview/connect') {
      if (req.method === 'GET') return bootstrapPage();
      if (req.method !== 'POST' || req.headers.get('Origin') !== url.origin)
        throw new HttpError(403, 'Invalid preview connection request.');
      const input = await body(req);
      if (typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token))
        throw new HttpError(401, 'Open the preview link again from your dashboard.');
      const token = random();
      const accepted = await env.ACCOUNT_DB.prepare(
        'UPDATE previews SET cookie_hash=?,bootstrap_hash=NULL WHERE id=? AND bootstrap_hash=? AND bootstrap_expires_at>? RETURNING initial_path',
      )
        .bind(await hash(token), id, await hash(input.token), Date.now())
        .first<{ initial_path: string }>();
      if (!accepted)
        throw new HttpError(
          401,
          'Preview connection expired or already used. Open it again from your dashboard.',
        );
      const secure = url.protocol === 'https:';
      return json({ path: accepted.initial_path }, 200, {
        'Set-Cookie': `${previewCookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((grant.expires_at - Date.now()) / 1000))}${secure ? '; Secure' : ''}`,
      });
    }
    if (url.pathname === '/_codex_preview/session' && req.method === 'GET') {
      await authenticatedPreview(req, env, id);
      return json({ path: grant.initial_path });
    }
    if (url.pathname.startsWith('/_codex_preview/')) throw new HttpError(404, 'Not found.');
    await authenticatedPreview(req, env, id);
    if (req.headers.get('Service-Worker') === 'script')
      throw new HttpError(403, 'Service workers are unavailable in temporary previews.');
    await rate(env, `preview-requests:${grant.user_id}`, 600);
    if (req.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const protocols = (req.headers.get('Sec-WebSocket-Protocol') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      const headers = new Headers({
        Upgrade: 'websocket',
        'X-Codex-Preview': bytesToBase64(
          new TextEncoder().encode(
            JSON.stringify({
              id,
              path: url.pathname + url.search,
              headers: [...req.headers],
              protocols,
            }),
          ),
        ),
      });
      if (protocols.length) headers.set('Sec-WebSocket-Protocol', protocols.join(', '));
      return await env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(grant.device_id)).fetch(
        'https://relay/internal/preview-ws',
        { headers },
      );
    }
    const payload = await requestBody(req);
    const relay = env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(grant.device_id));
    const slotResponse = await relay.fetch('https://relay/internal/preview-slot', {
      method: 'POST',
      signal: req.signal,
      body: JSON.stringify({ expiresAt: grant.expires_at }),
    });
    const slot = (await slotResponse.json()) as { token: string; error?: string };
    if (!slotResponse.ok)
      throw new HttpError(slotResponse.status, slot.error ?? 'Preview PC unavailable.');
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await relay
        .fetch(`https://relay/internal/preview-slot/${slot.token}`, { method: 'DELETE' })
        .then((response) => response.arrayBuffer())
        .catch(() => {});
    };
    let head: PreviewHead;
    try {
      // A sign-out or revocation during upload/queueing must win. No app request
      // has been sent yet, including for forms and other non-idempotent methods.
      await authenticatedPreview(req, env, id);
      if (req.signal.aborted) throw new HttpError(499, 'Preview request cancelled.');
      head = await previewAPI(
        env,
        grant.device_id,
        `/api/previews/${id}/http`,
        {
          method: req.method,
          path: url.pathname + url.search,
          headers: [...req.headers],
          body: payload,
        },
        req.signal,
      );
    } catch (error) {
      await release();
      throw error;
    }
    const close = async () => {
      await previewAPI(env, grant.device_id, `/api/previews/${id}/http/${head.id}/close`).catch(
        () => {},
      );
      await release();
    };
    let headers: Headers;
    try {
      headers = responseHeaders(
        head,
        new URL(url.pathname + url.search, grant.origin),
        url.origin,
        env,
      );
    } catch (error) {
      await close();
      throw error;
    }
    if (req.method === 'HEAD' || [204, 205, 304].includes(head.status)) {
      await close();
      return new Response(null, { status: head.status, headers });
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await getPreview(env, id);
          const chunk: PreviewChunk = await previewAPI(
            env,
            grant.device_id,
            `/api/previews/${id}/http/${head.id}/read`,
          );
          await getPreview(env, id);
          if (chunk.data) controller.enqueue(base64ToBytes(chunk.data));
          if (chunk.done) {
            await release();
            controller.close();
          }
        } catch (error) {
          await close();
          controller.error(error);
        }
      },
      async cancel() {
        await close();
      },
    });
    return new Response(stream, { status: head.status, headers, encodeBody: 'manual' });
  } catch (error) {
    if (req.headers.get('Accept')?.includes('text/html')) {
      const escape = (value: string) =>
        value.replace(
          /[&<>"']/g,
          (char) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
        );
      const message =
        error instanceof HttpError
          ? error.message
          : 'The PC could not complete this preview request.';
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Preview unavailable</title></head><body><h1>Preview unavailable</h1><p>${escape(message)}</p><p><a href="${escape(env.APP_ORIGIN)}" rel="noopener noreferrer">Return to Codex Status</a></p></body></html>`,
        {
          status: error instanceof HttpError ? error.status : 502,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy':
              "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            'Cross-Origin-Opener-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }
    return json(
      { error: error instanceof HttpError ? error.message : 'Preview request failed.' },
      error instanceof HttpError ? error.status : 502,
    );
  }
}
