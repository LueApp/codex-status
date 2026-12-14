import {
  blocked,
  body,
  csrf,
  field,
  hash,
  HttpError,
  json,
  limit,
  random,
  rate,
  requireUser,
  type Device,
  type Env,
} from './common.js';
interface Pairing {
  id: string;
  device_id: string;
  name: string;
  agent_hash: string;
  user_id: string | null;
  status: string;
  expires_at: number;
  created_at: number;
}

export async function enrollment(req: Request, env: Env) {
  const path = new URL(req.url).pathname;
  const input = await body(req),
    now = Date.now();
  if (path === '/remote/enrollment/start') {
    await rate(env, 'pair-start-global-daily', 1000, 86400000);
    await rate(env, `pair-start:${req.headers.get('CF-Connecting-IP') ?? 'unknown'}`, 5);
    const deviceId = field(input.deviceId, /^[a-f0-9]{32}$/),
      agentHash = field(input.agentHash, /^[a-f0-9]{64}$/),
      pollHash = field(input.pollHash, /^[a-f0-9]{64}$/);
    const name = field(input.name, /^[^\x00-\x1f]{1,100}$/);
    if (await env.ACCOUNT_DB.prepare('SELECT id FROM devices WHERE id=?').bind(deviceId).first())
      throw new HttpError(409, 'Machine identity is already registered');
    const id = random(16),
      code = random(6).toUpperCase(),
      expiresAt = now + 600000;
    const saved = await env.ACCOUNT_DB.prepare(
      "INSERT INTO pairings SELECT ?,?,?,?,?,?,NULL,'pending',?,? WHERE (SELECT COUNT(*) FROM pairings WHERE expires_at>? AND status!='approved')<1000",
    )
      .bind(id, await hash(code), pollHash, deviceId, name, agentHash, expiresAt, now, now)
      .run();
    if (!saved.meta.changes) throw new HttpError(429, 'Too many pending pairing requests');
    return json({ id, code: `${code.slice(0, 6)}-${code.slice(6)}`, expiresAt });
  }
  if (path === '/remote/enrollment/claim') {
    csrf(req, env);
    const user = await requireUser(req, env);
    await rate(env, `claim:${user.id}`, 10);
    await rate(env, `claim-daily:${user.id}`, 20, 86400000);
    const code = field(input.code, /^[A-Fa-f0-9-]{12,13}$/)
      .replaceAll('-', '')
      .toUpperCase();
    const pairing = await env.ACCOUNT_DB.prepare(
      "UPDATE pairings SET user_id=?,status='claimed' WHERE code_hash=? AND expires_at>? AND status='pending' RETURNING id,name",
    )
      .bind(user.id, await hash(code), now)
      .first<{ id: string; name: string }>();
    if (!pairing)
      throw new HttpError(
        409,
        'Pairing code is incorrect, expired, or already claimed. Start a new pairing on the PC.',
      );
    return json({
      name: pairing.name,
      owner: { id: user.id, login: user.login },
      awaitingLocalApproval: true,
    });
  }
  const id = field(input.id, /^[a-f0-9]{32}$/);
  const pollSecret = field(
    (req.headers.get('Authorization') ?? '').replace(/^Bearer /, ''),
    /^[a-f0-9]{64}$/,
  );
  const pair = await env.ACCOUNT_DB.prepare('SELECT * FROM pairings WHERE id=? AND poll_hash=?')
    .bind(id, await hash(pollSecret))
    .first<Pairing>();
  if (!pair) throw new HttpError(401, 'PC pairing authentication required');
  await rate(env, `pair-poll:${id}`, 60);
  if (path === '/remote/enrollment/cancel') {
    if (pair.status === 'approved')
      throw new HttpError(409, 'Pairing was already approved. Disable remote access to revoke it.');
    await env.ACCOUNT_DB.prepare('DELETE FROM pairings WHERE id=?').bind(id).run();
    return json({ ok: true });
  }
  if (pair.expires_at <= now && (pair.status !== 'approved' || pair.created_at < now - 86400000))
    throw new HttpError(410, 'Pairing expired. Start a new pairing on the PC.');
  const owner = pair.user_id
    ? await env.ACCOUNT_DB.prepare('SELECT id,login FROM users WHERE id=?')
        .bind(pair.user_id)
        .first<{ id: string; login: string }>()
    : null;
  if (owner && blocked(env, owner.id)) throw new HttpError(403, 'Account is suspended');
  if (path === '/remote/enrollment/status')
    return json({ status: pair.status, owner, expiresAt: pair.expires_at });
  if (path !== '/remote/enrollment/finish') throw new HttpError(404, 'Not found');
  if (!owner || input.ownerId !== owner.id || !['claimed', 'approved'].includes(pair.status))
    throw new HttpError(409, 'Account confirmation does not match this pairing');
  // D1 batches are transactions. Capacity checks and first ownership assignment happen atomically.
  await env.ACCOUNT_DB.batch([
    env.ACCOUNT_DB.prepare(
      "UPDATE pairings SET status='approved' WHERE id=? AND status='claimed' AND expires_at>? AND user_id=? AND (SELECT COUNT(*) FROM devices WHERE owner_id=? AND revoked_at IS NULL)<? AND (SELECT COUNT(*) FROM devices WHERE revoked_at IS NULL)<? AND NOT EXISTS(SELECT id FROM devices WHERE id=?)",
    ).bind(
      id,
      now,
      owner.id,
      owner.id,
      limit(env.MAX_MACHINES_PER_USER, 3, 100),
      limit(env.MAX_MACHINES, 300, 10000),
      pair.device_id,
    ),
    env.ACCOUNT_DB.prepare(
      "INSERT OR IGNORE INTO devices SELECT device_id,user_id,name,agent_hash,id,?,NULL FROM pairings WHERE id=? AND user_id=? AND status='approved'",
    ).bind(now, id, owner.id),
  ]);
  const device = await env.ACCOUNT_DB.prepare(
    'SELECT * FROM devices WHERE id=? AND pairing_id=? AND owner_id=? AND revoked_at IS NULL',
  )
    .bind(pair.device_id, id, owner.id)
    .first<Device>();
  if (!device)
    throw new HttpError(
      409,
      'Machine limit reached or this pairing was revoked. Remove an unused machine and try again.',
    );
  const relay = env.MACHINE_RELAY.get(env.MACHINE_RELAY.idFromName(device.id));
  const initialized = await relay.fetch('https://relay/internal/init', {
    method: 'POST',
    body: JSON.stringify(device),
  });
  if (!initialized.ok) throw new HttpError(409, 'Machine was revoked. Start a new pairing.');
  return json({ deviceId: device.id, owner });
}
