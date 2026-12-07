import fs from 'node:fs';
import path from 'node:path';
import { accountHome, writePrivate } from './config.js';
import { readAccountUsage, consumeResetCredit } from './codex.js';
import { ERROR_TEXT, normalizeLimits, normalizeResetCredits } from './normalize.js';
import { ResetTracker } from './reset-credits.js';

export function retryDelay(config, failures, random = Math.random) {
  return (
    Math.min(config.retryMaxSeconds, config.retryBaseSeconds * 2 ** Math.min(failures - 1, 20)) *
    (0.8 + random() * 0.2)
  );
}
export class Collector {
  constructor(
    config,
    stateDir,
    {
      read = readAccountUsage,
      consume = consumeResetCredit,
      now = () => Date.now() / 1000,
      random = Math.random,
    } = {},
  ) {
    this.config = config;
    this.stateDir = stateDir;
    this.read = read;
    this.now = now;
    this.random = random;
    this.consume = consume;
    this.paused = false;
    this.stopped = false;
    this.active = 0;
    this.lastManual = -Infinity;
    this.jobs = new Set();
    this.abort = new AbortController();
    this.states = [
      this.createState({ id: '@machine', alias: 'This PC’s Codex account', source: 'machine' }),
      ...config.accounts.map((account) => this.createState(account)),
    ];
    for (const state of this.states) {
      if (!state.home) continue;
      try {
        const cached = JSON.parse(
          fs.readFileSync(path.join(state.home, 'usage-cache.json'), 'utf8'),
        );
        if (Number.isFinite(cached.lastSuccessAt) && cached.lastSuccessAt <= this.now()) {
          state.buckets = normalizeLimits(cached.limits);
          state.lastSuccessAt = cached.lastSuccessAt;
          state.resetCredits = normalizeResetCredits(cached.resetCredits);
          state.error = 'refresh_failed'; // Restarted cache remains stale until validated upstream.
        }
      } catch {
        /* Missing/corrupt cache must never stop monitoring. */
      }
    }
  }
  createState(account) {
    const machine = account.source === 'machine';
    const home = !machine && this.stateDir ? accountHome(this.stateDir, account.id) : null;
    return {
      ...account,
      home,
      buckets: [],
      resetCredits: null,
      resetTracker: machine ? null : new ResetTracker(home, this.now),
      lastSuccessAt: null,
      lastAttemptAt: null,
      nextPollAt: 0,
      failures: 0,
      error: null,
      refreshing: false,
      resetAttempts: new Set(),
    };
  }
  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.abort.abort();
    await Promise.allSettled([...this.jobs]);
  }
  tick() {
    if (this.stopped) return;
    const now = this.now();
    for (const state of this.states) {
      if (this.active >= this.config.maxConcurrentAccounts) break;
      if (state.refreshing || state.loginPending || this.paused) continue;
      const creditAt = this.config.autoUseResetCredits
        ? (state.resetTracker?.dueAt(state.resetCredits) ?? Infinity)
        : Infinity;
      const creditDue = creditAt <= now;
      const elapsed = now - (state.lastAttemptAt ?? -Infinity);
      if (elapsed < (creditDue ? 1 : this.config.manualCooldownSeconds)) continue;
      const expired = state.buckets
        .flatMap((b) =>
          b.windows.map((w) => ({ key: `${b.id}/${w.id}/${w.resetsAt}`, at: w.resetsAt })),
        )
        .filter((w) => w.at !== null && w.at <= now && !state.resetAttempts.has(w.key));
      // Errors honor per-account backoff, including reset-triggered refreshes.
      const retryAt =
        state.error && Number.isFinite(creditAt)
          ? Math.min(state.nextPollAt, Math.max(creditAt, (state.lastAttemptAt ?? 0) + 30))
          : state.nextPollAt;
      if (now >= retryAt || (!state.error && (expired.length || creditDue))) {
        for (const reset of expired) state.resetAttempts.add(reset.key);
        this.launch(state);
      }
    }
  }
  launch(state, manualReset = false) {
    const job = this.refresh(state, manualReset);
    this.jobs.add(job);
    job.finally(() => this.jobs.delete(job));
  }
  async refresh(state, manualReset = false) {
    if (state.refreshing || state.loginPending || this.stopped || this.paused) return;
    state.refreshing = true;
    this.active++;
    state.lastAttemptAt = this.now();
    try {
      const { buckets, resetCredits } = await this.read(this.config, state.home, this.abort.signal);
      state.resetCredits = resetCredits;
      state.resetTracker?.observe(resetCredits);
      state.buckets = buckets;
      state.lastSuccessAt = this.now();
      state.error = null;
      state.failures = 0;
      state.nextPollAt = this.now() + this.config.pollIntervalSeconds;
      const validResets = new Set(
        buckets.flatMap((b) => b.windows.map((w) => `${b.id}/${w.id}/${w.resetsAt}`)),
      );
      state.resetAttempts = new Set([...state.resetAttempts].filter((key) => validResets.has(key)));
      if (
        state.resetTracker &&
        (manualReset || this.config.autoUseResetCredits) &&
        !this.stopped &&
        !this.paused &&
        !state.loginPending
      ) {
        const attempted = await state.resetTracker.redeem(
          state.resetCredits,
          (attempt) =>
            this.consume(this.config, state.home, attempt, this.abort.signal, manualReset),
          manualReset,
        );
        if (manualReset && !attempted && !state.resetTracker.error) {
          state.resetTracker.data.notice = { kind: 'unavailable', at: this.now() };
          state.resetTracker.save();
        }
        if (attempted && !this.stopped) {
          // The consume response does not contain refreshed quotas or counts.
          const usage = await this.read(this.config, state.home, this.abort.signal);
          state.buckets = usage.buckets;
          state.resetCredits = usage.resetCredits;
          state.resetTracker.observe(state.resetCredits);
          state.lastSuccessAt = this.now();
        }
      }
      if (state.home) {
        const limits = {
          rateLimitsByLimitId: Object.fromEntries(
            state.buckets.map((b) => [
              b.id,
              {
                limitName: b.name,
                planType: b.planType,
                rateLimitReachedType: b.reachedType,
                ...Object.fromEntries(
                  b.windows.map((w) => [
                    w.id,
                    {
                      usedPercent: w.usedPercent,
                      windowDurationMins: w.windowDurationMins,
                      resetsAt: w.resetsAt,
                    },
                  ]),
                ),
              },
            ]),
          ),
        };
        try {
          writePrivate(
            path.join(state.home, 'usage-cache.json'),
            JSON.stringify({
              lastSuccessAt: state.lastSuccessAt,
              limits,
              resetCredits: state.resetCredits,
            }),
          );
        } catch {
          process.stderr.write('Usage cache could not be saved; monitoring continues in memory.\n');
        }
      }
    } catch (error) {
      state.error = Object.hasOwn(ERROR_TEXT, error.kind) ? error.kind : 'refresh_failed';
      if (
        state.source === 'machine' &&
        ['login_required', 'unsupported_auth'].includes(state.error)
      ) {
        state.buckets = [];
        state.resetCredits = null;
        state.lastSuccessAt = null;
        state.resetAttempts.clear();
      }
      state.failures++;
      state.nextPollAt = this.now() + retryDelay(this.config, state.failures, this.random);
      // A known expiring credit deserves another read before a long normal
      // backoff would let it expire. Redemption still requires a fresh success.
      if (
        this.config.autoUseResetCredits &&
        state.resetTracker &&
        state.resetTracker.dueAt(state.resetCredits) <= this.now()
      )
        state.nextPollAt = Math.min(state.nextPollAt, this.now() + 30);
    } finally {
      state.refreshing = false;
      this.active--;
    }
  }
  canReset(state, now) {
    return (
      !this.paused &&
      !this.stopped &&
      !!state.resetTracker &&
      !state.refreshing &&
      !state.loginPending &&
      !state.error &&
      state.lastSuccessAt !== null &&
      now - state.lastSuccessAt < this.config.staleAfterSeconds &&
      !state.resetTracker.error &&
      state.resetTracker.eligible(state.resetCredits).length > 0
    );
  }
  manualReset(accountId) {
    const state = this.states.find((s) => s.id === accountId);
    if (!state || !this.canReset(state, this.now())) return false;
    this.launch(state, true);
    return true;
  }
  manualRefresh() {
    const now = this.now();
    const retryAfter = Math.ceil(this.config.manualCooldownSeconds - (now - this.lastManual));
    if (retryAfter > 0) return { accepted: false, retryAfter };
    this.lastManual = now;
    let queued = 0;
    for (const state of this.states) {
      if (
        state.refreshing ||
        state.loginPending ||
        this.paused ||
        (state.error && state.nextPollAt > now)
      )
        continue;
      const eligible = (state.lastAttemptAt ?? -Infinity) + this.config.manualCooldownSeconds;
      state.nextPollAt = Math.min(state.nextPollAt, Math.max(now, eligible));
      queued++;
    }
    this.tick();
    return { accepted: true, queued, retryAfter: this.config.manualCooldownSeconds };
  }
  snapshot() {
    const now = this.now();
    return {
      paused: !!this.paused,
      serverTime: now,
      manualAvailableAt: Number.isFinite(this.lastManual)
        ? this.lastManual + this.config.manualCooldownSeconds
        : now,
      accounts: this.states.map((s) => ({
        id: s.id,
        alias: s.alias,
        source: s.source ?? 'managed',
        buckets: s.buckets,
        resetCredits: s.resetCredits,
        resetActivity: s.resetTracker?.data.notice ?? null,
        resetAutomationError: s.resetTracker?.error ?? null,
        lastSuccessAt: s.lastSuccessAt,
        lastAttemptAt: s.lastAttemptAt,
        nextPollAt: s.nextPollAt,
        canReset: this.canReset(s, now),
        refreshing: s.refreshing,
        status: s.error || (s.lastSuccessAt === null ? 'pending' : 'ok'),
        stale:
          s.lastSuccessAt === null ||
          !!s.error ||
          now - s.lastSuccessAt >= this.config.staleAfterSeconds,
        message:
          s.source === 'machine' && ['login_required', 'unsupported_auth'].includes(s.error)
            ? 'Run codex login on this PC and sign in with ChatGPT. Usage will appear automatically.'
            : s.error
              ? ERROR_TEXT[s.error]
              : null,
      })),
    };
  }
}
