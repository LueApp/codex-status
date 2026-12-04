import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { SessionMetrics } from '../shared/sessions.js';

export const MAX_METRICS_BYTES = 2 * 1024 * 1024;
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

// Select only cumulative counters and their timestamp. Never sum token_count
// events: Codex can repeat the same cumulative snapshot for rate-limit updates.
export function parseSessionUsage(tail: string): Omit<SessionMetrics, 'fileSizeBytes'> {
  const empty = { usage: null, contextWindowTokens: null, recordedAt: null };
  const lines = tail.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const event = JSON.parse(lines[index]);
      if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      const info = event.payload.info;
      if (!info || typeof info !== 'object') continue;
      const total = info.total_token_usage;
      const usage = {
        totalTokens: count(total?.total_tokens),
        inputTokens: count(total?.input_tokens),
        cachedInputTokens: count(total?.cached_input_tokens),
        outputTokens: count(total?.output_tokens),
        reasoningOutputTokens: count(total?.reasoning_output_tokens),
      };
      if (
        usage.inputTokens !== null &&
        usage.cachedInputTokens !== null &&
        usage.cachedInputTokens > usage.inputTokens
      )
        usage.cachedInputTokens = null;
      if (
        usage.outputTokens !== null &&
        usage.reasoningOutputTokens !== null &&
        usage.reasoningOutputTokens > usage.outputTokens
      )
        usage.reasoningOutputTokens = null;
      const contextWindow = count(info.model_context_window);
      const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
      return {
        usage: Object.values(usage).some((value) => value !== null) ? usage : null,
        contextWindowTokens: contextWindow !== null && contextWindow > 0 ? contextWindow : null,
        recordedAt: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
      };
    } catch {
      // A truncated last line or an unsupported entry supplies no metrics.
    }
  }
  return empty;
}

export class SessionMetricsReader {
  private cache = new Map<string, { stamp: string; metrics: SessionMetrics }>();

  read(thread: any): SessionMetrics | null {
    if (typeof thread?.path !== 'string' || !isAbsolute(thread.path)) return null;
    let fd: number | undefined;
    try {
      fd = openSync(thread.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = this.cache.get(thread.path);
      if (cached?.stamp === stamp) return cached.metrics;
      const length = Math.min(stat.size, MAX_METRICS_BYTES);
      const start = stat.size - length;
      const bytes = Buffer.alloc(length);
      const read = readSync(fd, bytes, 0, length, start);
      let tail = bytes.subarray(0, read).toString('utf8');
      if (start > 0) {
        const newline = tail.indexOf('\n');
        tail = newline < 0 ? '' : tail.slice(newline + 1);
      }
      const metrics = { ...parseSessionUsage(tail), fileSizeBytes: stat.size };
      if (this.cache.size >= 1000) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(thread.path, { stamp, metrics });
      return metrics;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

// The App Server's total is cumulative across model calls. Its last field
// describes one call and can be repeated. Subtract the pre-turn snapshot once.
type Counters = NonNullable<SessionMetrics['usage']>;
const fields = [
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
] as const;
export class ExecutionUsage {
  private baseline: Counters | null;
  private previous: Counters | null;
  constructor(fresh: boolean, saved: SessionMetrics | null) {
    this.baseline = fresh
      ? {
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        }
      : (saved?.usage ?? null);
    this.previous = this.baseline;
  }
  update(total: Partial<Counters> | null) {
    const delta = {} as Counters;
    const next = {} as Counters;
    for (const key of fields) {
      const value = count(total?.[key]),
        base = this.baseline?.[key],
        previous = this.previous?.[key];
      if (value === null || previous == null || value < previous) {
        if (this.baseline) this.baseline[key] = null;
        delta[key] = null;
      } else delta[key] = base == null ? null : value - base;
      next[key] = value;
    }
    this.previous = next;
    if (
      delta.cachedInputTokens != null &&
      delta.inputTokens != null &&
      delta.cachedInputTokens > delta.inputTokens
    )
      delta.cachedInputTokens = null;
    if (
      delta.reasoningOutputTokens != null &&
      delta.outputTokens != null &&
      delta.reasoningOutputTokens > delta.outputTokens
    )
      delta.reasoningOutputTokens = null;
    return { counters: delta, measuredAt: new Date().toISOString() };
  }
}
