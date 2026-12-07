import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writePrivate } from './config.js';

export const RESET_LEAD_SECONDS = 300;
const terminal = new Set(['reset', 'alreadyRedeemed', 'noCredit']);
const outcomes = new Set(['pending', 'failed', 'unavailable', 'nothingToReset', ...terminal]);
const notices = new Set([
  'received',
  'reset',
  'alreadyRedeemed',
  'nothingToReset',
  'noCredit',
  'failed',
  'unavailable',
]);

// A separate durable journal makes an interrupted redemption safe to retry even
// if the subsequent usage read or cache write failed. Keys never leave Linux.
export class ResetTracker {
  constructor(home, now) {
    this.file = home ? path.join(home, 'reset-state.json') : null;
    this.now = now;
    this.error = null;
    this.data = { attempts: [], seen: [], count: null, notice: null };
    if (this.file) {
      try {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (
          !Array.isArray(data.attempts) ||
          !Array.isArray(data.seen) ||
          data.seen.some((id) => typeof id !== 'string') ||
          data.attempts.some(
            (a) =>
              !a ||
              typeof a.creditId !== 'string' ||
              !a.creditId ||
              typeof a.idempotencyKey !== 'string' ||
              !a.idempotencyKey ||
              !outcomes.has(a.outcome) ||
              !Number.isFinite(a.nextAttemptAt) ||
              !Number.isFinite(a.expiresAt),
          )
        )
          throw new Error('Invalid journal');
        this.data = {
          attempts: data.attempts,
          seen: data.seen,
          count: Number.isSafeInteger(data.count) ? data.count : null,
          notice:
            notices.has(data.notice?.kind) && Number.isFinite(data.notice.at)
              ? { kind: data.notice.kind, at: data.notice.at }
              : null,
        };
      } catch (e) {
        // Do not discard a possibly in-flight idempotency key on corruption.
        if (e.code !== 'ENOENT') {
          this.blocked = true;
          this.error = 'storage';
        }
      }
    }
  }
  save() {
    if (this.blocked || !this.file) {
      this.error = 'storage';
      return false;
    }
    try {
      writePrivate(this.file, JSON.stringify(this.data));
      this.error = null;
      return true;
    } catch {
      this.error = 'storage';
      return false;
    }
  }
  observe(summary) {
    if (!summary) return;
    const ids = (summary.credits || []).filter((c) => c.status === 'available').map((c) => c.id);
    if (
      summary.availableCount > 0 &&
      (this.data.count === null ||
        summary.availableCount > this.data.count ||
        ids.some((id) => !this.data.seen.includes(id)))
    )
      this.data.notice = { kind: 'received', at: this.now() };
    const changed =
      summary.availableCount !== this.data.count || ids.some((id) => !this.data.seen.includes(id));
    this.data.count = summary.availableCount;
    this.data.seen = [...new Set([...this.data.seen, ...ids])].slice(-1000);
    // Expired attempts cannot be redeemed again; retain a day for diagnostics.
    this.data.attempts = this.data.attempts.filter((a) => a.expiresAt > this.now() - 86400);
    if (changed && this.file) this.save();
  }
  eligible(summary) {
    if (!summary?.availableCount || this.blocked) return [];
    return (summary.credits || [])
      .filter(
        (c) =>
          c.status === 'available' &&
          c.resetType === 'codexRateLimits' &&
          c.expiryKnown &&
          Number.isFinite(c.expiresAt) &&
          c.expiresAt > this.now(),
      )
      .map((c) => {
        const attempt = this.data.attempts.find((a) => a.creditId === c.id);
        return {
          credit: c,
          attempt,
          due: Math.max(c.expiresAt - RESET_LEAD_SECONDS, attempt?.nextAttemptAt || 0),
        };
      })
      .filter((c) => !terminal.has(c.attempt?.outcome))
      .sort((a, b) => a.credit.expiresAt - b.credit.expiresAt);
  }
  dueAt(summary) {
    return Math.min(...this.eligible(summary).map((c) => c.due));
  }
  async redeem(summary, consume, manual = false) {
    const next = this.eligible(summary).find((c) => manual || c.due <= this.now());
    if (!next) return false;
    let attempt = next.attempt;
    if (!attempt) {
      attempt = { creditId: next.credit.id, expiresAt: next.credit.expiresAt };
      this.data.attempts.push(attempt);
    }
    // An uncertain network result reuses its key. A definitive no-op can start a
    // new logical attempt later if usage has become eligible in the meantime.
    if (!attempt.idempotencyKey || ['nothingToReset', 'unavailable'].includes(attempt.outcome))
      attempt.idempotencyKey = randomUUID();
    Object.assign(attempt, { outcome: 'pending', nextAttemptAt: this.now() + 30 });
    if (!this.save()) return false;
    try {
      const outcome = await consume({
        creditId: attempt.creditId,
        idempotencyKey: attempt.idempotencyKey,
      });
      if (!outcomes.has(outcome) || ['pending', 'failed'].includes(outcome))
        throw new Error('Invalid outcome');
      attempt.outcome = outcome;
    } catch {
      attempt.outcome = 'failed';
    }
    attempt.nextAttemptAt = this.now() + 30;
    this.data.notice = { kind: attempt.outcome, at: this.now() };
    this.save();
    return true;
  }
}
