import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { UsageAccount, UsageSnapshot } from '../../shared/usage.js';
import { normalizeLimits, normalizeResetCredits } from './normalize.js';

export const watchPaths = () => ({
  config: join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'codex-usage-watch/config.json',
  ),
  data: join(
    process.env.XDG_DATA_HOME || join(homedir(), '.local/share'),
    'codex-usage-watch/accounts',
  ),
});
const watchConfig = z.object({
  port: z.number().int().min(1).max(65535).default(8791),
  staleAfterSeconds: z.number().int().positive().default(420),
  lowAllowancePercent: z.number().min(0).max(100).default(20),
  accounts: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
        alias: z.string().trim().min(1).max(80),
      }),
    )
    .max(32),
});

async function readJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid usage file');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

// Watch owns these accounts. Read only its public-shaped cache and never launch
// Codex in a monitored home or touch its login, settings or redemption journal.
export async function existingReadings(
  paths: ReturnType<typeof watchPaths>,
  now: number,
): Promise<UsageSnapshot['watch']> {
  const empty = { port: null, accounts: [], warning: null, lowAllowancePercent: 20 };
  let config;
  try {
    config = watchConfig.parse(await readJson(paths.config));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    return { ...empty, warning: 'Could not read the existing Usage Watch configuration.' };
  }
  const { port, lowAllowancePercent, staleAfterSeconds } = config;
  const accounts = await Promise.all(
    config.accounts.map(async ({ id, alias }) => {
      const account: UsageAccount = {
        id,
        alias,
        buckets: [],
        lastSuccessAt: null,
        stale: true,
        message: null,
        refreshing: false,
        canReset: false,
        resetCredits: null,
      };
      try {
        const cached = await readJson(join(paths.data, id, 'usage-cache.json'));
        if (
          !Number.isFinite(cached?.lastSuccessAt) ||
          cached.lastSuccessAt < 0 ||
          cached.lastSuccessAt > now
        )
          throw new Error('Invalid reading');
        const buckets = normalizeLimits(cached.limits);
        Object.assign(account, {
          buckets,
          resetCredits: normalizeResetCredits(cached.resetCredits),
          lastSuccessAt: cached.lastSuccessAt,
          stale: now - cached.lastSuccessAt >= staleAfterSeconds,
        });
      } catch {
        account.message = 'No saved usage reading is available for this account.';
      }
      return account;
    }),
  );
  return { port, accounts, lowAllowancePercent, warning: null };
}
