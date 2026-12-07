import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const defaults = {
  codexBin: 'codex',
  pollIntervalSeconds: 180,
  timeoutSeconds: 30,
  retryBaseSeconds: 30,
  retryMaxSeconds: 900,
  manualCooldownSeconds: 30,
  staleAfterSeconds: 420,
  lowAllowancePercent: 20,
  maxConcurrentAccounts: 4,
  autoUseResetCredits: false,
  accounts: [],
};

export function validateConfig(input = {}) {
  const c = { ...defaults, ...input };
  for (const [key, min, max] of [
    ['pollIntervalSeconds', 10, 86400],
    ['timeoutSeconds', 1, 600],
    ['retryBaseSeconds', 1, 86400],
    ['retryMaxSeconds', 1, 86400],
    ['manualCooldownSeconds', 1, 3600],
    ['staleAfterSeconds', 1, 604800],
    ['lowAllowancePercent', 0, 100],
    ['maxConcurrentAccounts', 1, 32],
  ])
    if (!Number.isInteger(c[key]) || c[key] < min || c[key] > max)
      throw new Error(`Invalid ${key}: expected integer ${min}–${max}.`);
  if (c.retryMaxSeconds < c.retryBaseSeconds)
    throw new Error('Maximum retry delay must be at least the base delay.');
  if (typeof c.autoUseResetCredits !== 'boolean')
    throw new Error('Choose whether to use expiring resets.');
  if (typeof c.codexBin !== 'string' || !c.codexBin) throw new Error('Invalid Codex executable.');
  const ids = new Set();
  if (!Array.isArray(c.accounts) || c.accounts.length > 32)
    throw new Error('A maximum of 32 accounts is supported.');
  c.accounts = c.accounts.map((account) => {
    if (
      typeof account?.id !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(account.id) ||
      ids.has(account.id)
    )
      throw new Error('Invalid or duplicate account ID.');
    if (
      typeof account.alias !== 'string' ||
      !account.alias.trim() ||
      account.alias.length > 80 ||
      /[\x00-\x1f]/.test(account.alias)
    )
      throw new Error('Choose a name between 1 and 80 printable characters.');
    ids.add(account.id);
    return { id: account.id, alias: account.alias.trim() };
  });
  return c;
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid private storage directory.');
  fs.chmodSync(dir, 0o700);
}
export function writePrivate(file, data) {
  privateDir(path.dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
export function accountHome(stateDir, id) {
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) throw new Error('Invalid account ID.');
  const home = path.join(stateDir, 'accounts', id);
  privateDir(stateDir);
  privateDir(path.join(stateDir, 'accounts'));
  privateDir(home);
  return home;
}
