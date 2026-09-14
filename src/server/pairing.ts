import { readFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { equalSecret } from './auth.js';

export function approvedPairingOrigin(path: string | undefined, origin: string) {
  if (!path) return false;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    return (
      record.origin === origin &&
      /^[a-f0-9]{64}$/.test(record.hash) &&
      Number.isFinite(record.expiresAt) &&
      record.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export function consumePairing(
  path: string | undefined,
  origin: string | undefined,
  secret: string,
) {
  if (!path || !origin || !/^[a-f0-9]{64}$/.test(secret)) return false;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (
      record.origin !== origin ||
      !/^[a-f0-9]{64}$/.test(record.hash) ||
      !Number.isFinite(record.expiresAt) ||
      record.expiresAt < Date.now()
    )
      return false;
    const hash = createHash('sha256').update(secret).digest('hex');
    if (!equalSecret(hash, record.hash)) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
