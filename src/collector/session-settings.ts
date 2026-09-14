import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { UsedSettings } from '../shared/models.js';

export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const clean = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;

// Version-specific metadata fallback, not a session subscription or log upload.
// Only model/effort/cwd/time are selected; prompts, reasoning and commands are discarded.
export function parseTurnSettings(tail: string, minimumAt = 0): UsedSettings | null {
  const lines = tail.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const event = JSON.parse(lines[index]);
      if (event.type !== 'turn_context') continue;
      const timestamp = Date.parse(event.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < minimumAt) continue;
      const model = clean(event.payload?.model, 200),
        reasoningEffort = clean(event.payload?.effort, 32);
      if (!model && !reasoningEffort) return null;
      return {
        model,
        reasoningEffort,
        source: 'session-metadata',
        at: new Date(timestamp).toISOString(),
        workingDirectory: clean(event.payload?.cwd, 4000),
      };
    } catch {
      /* A partial first line or invalid entry cannot supply settings. */
    }
  }
  return null;
}

export class SessionSettingsReader {
  private cache = new Map<string, { stamp: string; settings: UsedSettings | null }>();
  read(thread: any, minimumAt = 0): UsedSettings | null {
    // Prefer a future supported metadata field when supplied. Never substitute
    // machine defaults for a recorded session's settings.
    if (typeof thread?.model === 'string') {
      return {
        model: clean(thread.model, 200),
        reasoningEffort: clean(thread.reasoningEffort, 32),
        source: 'app-server',
        at: null,
      };
    }
    if (
      thread?.cliVersion !== '0.128.0' ||
      typeof thread.path !== 'string' ||
      !isAbsolute(thread.path)
    )
      return null;
    let fd: number | undefined;
    try {
      fd = openSync(thread.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${minimumAt}`;
      const cached = this.cache.get(thread.path);
      if (cached?.stamp === stamp) return cached.settings;
      const length = Math.min(stat.size, MAX_SETTINGS_BYTES),
        start = stat.size - length;
      const bytes = Buffer.alloc(length);
      const read = readSync(fd, bytes, 0, length, start);
      let tail = bytes.subarray(0, read).toString('utf8');
      if (start > 0) tail = tail.slice(tail.indexOf('\n') + 1);
      const settings = parseTurnSettings(tail, minimumAt);
      if (this.cache.size >= 1000) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(thread.path, { stamp, settings });
      return settings;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
