const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const label = (value, fallback = null) =>
  typeof value === 'string' ? value.slice(0, 160) : fallback;

// Deliberate allowlist: never return raw account objects, errors, tokens or emails.
export function normalizeLimits(result) {
  if (!object(result) || (!object(result.rateLimits) && !object(result.rateLimitsByLimitId)))
    throw new Error('invalid_response');
  const entries = new Map();
  if (object(result.rateLimitsByLimitId)) {
    for (const [key, bucket] of Object.entries(result.rateLimitsByLimitId))
      if (object(bucket)) entries.set(key, bucket);
  }
  if (object(result.rateLimits)) {
    const legacy = result.rateLimits;
    const id = label(legacy.limitId, 'codex');
    if (!entries.has(id) && ![...entries.values()].some((b) => b.limitId === id))
      entries.set(id, legacy);
  }
  return [...entries].map(([id, bucket]) => {
    // Discover windows by their documented fields, including future window names.
    const windows = Object.entries(bucket)
      .filter(
        ([key, value]) =>
          object(value) &&
          (['primary', 'secondary'].includes(key) ||
            ['usedPercent', 'windowDurationMins', 'resetsAt'].some((f) => f in value)),
      )
      .map(([key, value]) => {
        const used = number(value.usedPercent);
        const duration = number(value.windowDurationMins);
        const reset = number(value.resetsAt);
        return {
          id: label(key),
          usedPercent: used,
          remainingPercent: used === null ? null : Math.max(0, Math.min(100, 100 - used)),
          windowDurationMins: duration !== null && duration > 0 ? duration : null,
          resetsAt: reset !== null && reset >= 0 && reset <= 8640000000000 ? reset : null,
        };
      });
    return {
      id: label(id),
      name: label(bucket.limitName, label(bucket.limitId, id)),
      planType: label(bucket.planType),
      reachedType: label(bucket.rateLimitReachedType),
      windows,
    };
  });
}

// Reset credits are account-level rewards, separate from scheduled quota windows.
export function normalizeResetCredits(summary) {
  if (
    !object(summary) ||
    !Number.isSafeInteger(summary.availableCount) ||
    summary.availableCount < 0
  )
    return null;
  const timestamp = (value) =>
    Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000 ? value : null;
  const seen = new Set();
  return {
    availableCount: summary.availableCount,
    credits: Array.isArray(summary.credits)
      ? summary.credits
          .filter((credit) => {
            if (
              !object(credit) ||
              typeof credit.id !== 'string' ||
              !credit.id ||
              credit.id.length > 1024 ||
              seen.has(credit.id)
            )
              return false;
            seen.add(credit.id);
            return true;
          })
          .map((credit) => ({
            id: credit.id,
            resetType: credit.resetType === 'codexRateLimits' ? credit.resetType : 'unknown',
            status: ['available', 'redeeming', 'redeemed'].includes(credit.status)
              ? credit.status
              : 'unknown',
            grantedAt: timestamp(credit.grantedAt),
            expiresAt: timestamp(credit.expiresAt),
            expiryKnown:
              credit.expiryKnown !== false &&
              (credit.expiresAt === null || timestamp(credit.expiresAt) !== null),
            title: label(credit.title),
            description: label(credit.description),
          }))
      : null,
  };
}

export function normalizeUsage(result) {
  return {
    buckets: normalizeLimits(result),
    resetCredits: normalizeResetCredits(result.rateLimitResetCredits),
  };
}

export class MonitorError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}
export function rpcError(error) {
  const msg = typeof error?.message === 'string' ? error.message.toLowerCase() : '';
  const code = error?.code;
  // Inspect privately; upstream text is never logged or returned to the browser.
  if (
    /error sending request|failed to (connect|resolve)|connection (refused|reset)|dns error|network.*unreachable|certificate|tls handshake/.test(
      msg,
    )
  )
    return new MonitorError('network_error');
  if (
    code === 401 ||
    /\b401\b|unauthorized|not (logged|signed) in|authentication|reauth|refresh.token|token.*(expired|revoked|invalid)|invalid.grant|login required|log in|sign in/.test(
      msg,
    )
  )
    return new MonitorError('login_required');
  if (code === -32601 || code === -32602) return new MonitorError('incompatible_cli');
  if (code === 403 || /\b403\b|forbidden/.test(msg)) return new MonitorError('access_denied');
  return new MonitorError('refresh_failed');
}
export const ERROR_TEXT = {
  login_required: 'Login required. Reconnect this account on Linux.',
  unsupported_auth:
    'ChatGPT subscription login required; this account uses another authentication type.',
  incompatible_cli: 'Installed Codex CLI does not support the required protocol.',
  access_denied: 'Codex denied access. Check account or workspace permissions.',
  timeout: 'Codex request timed out. Retrying automatically.',
  cli_unavailable: 'Cannot start Codex. Check codexBin and service PATH.',
  invalid_response: 'Codex returned an unreadable quota response.',
  refresh_failed: 'Refresh failed. Retrying automatically.',
  network_error:
    'Codex cannot reach its server. Check the Linux collector proxy, network, and certificate settings.',
};
