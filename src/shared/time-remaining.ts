// Time assessments are explicit assistant reports, not calculations from
// elapsed time or milestone counts. Ignore examples inside quotes/code blocks.
function extractReportedLine(message: string, label: 'Time remaining' | 'Next checkpoint in') {
  let fence: '`' | '~' | null = null;
  let assessment: string | null = null;
  const pattern = new RegExp(`^(?:\\*\\*)?${label}:(?:\\*\\*)?\\s+(.+)$`, 'i');
  for (const line of message.split(/\r?\n/)) {
    const trimmed = line.trim();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (marker) {
      const kind = marker[0] as '`' | '~';
      if (!fence) fence = kind;
      else if (fence === kind) fence = null;
      continue;
    }
    if (fence || trimmed.startsWith('>')) continue;
    const match = pattern.exec(trimmed);
    if (!match) continue;
    const value = match[1].replace(/^\*\*(.+)\*\*$/, '$1').trim();
    if (value) assessment = value.slice(0, 240);
  }
  return assessment;
}

export const extractTimeRemaining = (message: string) =>
  extractReportedLine(message, 'Time remaining');
export const extractNextCheckpointIn = (message: string) =>
  extractReportedLine(message, 'Next checkpoint in');

// Read a single duration or a closed range at the start of the worker's
// assessment. Do not substitute a checkpoint or add up phases described in prose.
const amount = '(\\d+(?:\\.\\d+)?)';
const unit = '(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)';
const prefix = '(?:(?:about|around|roughly|approximately|approx\\.?)\\s+|[~≈]\\s*)?';
const durationPattern = new RegExp(
  `^${prefix}${amount}\\s*${unit}?(?:\\s*(?:[-–—]|to)\\s*${amount}\\s*${unit}?)?`,
  'i',
);
const millis: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
export function reportDuration(value: string) {
  const text = value.trim();
  const match = durationPattern.exec(text);
  if (!match) return null;
  const tail = text.slice(match[0].length).trim();
  if (tail && !/^[.!]$/.test(tail)) {
    const qualifier = tail.replace(/^[,;(–—-]\s*/, '');
    if (
      !/^(?:assuming|depending|if|including|provided|based on|for|to|with)\b/i.test(qualifier) ||
      /\b(?:checkpoint|unknown|unbounded|plus|another|additional)\b/i.test(qualifier)
    )
      return null;
  }
  const [, first, firstUnit, last, lastUnit] = match;
  const highUnit = lastUnit ?? firstUnit;
  if (!highUnit) return null;
  const low = +first * millis[(firstUnit ?? highUnit)[0].toLowerCase()];
  const high = last ? +last * millis[highUnit[0].toLowerCase()] : low;
  return low > 0 && high >= low && Number.isSafeInteger(Math.ceil(high)) ? { low, high } : null;
}

export interface ReportTiming {
  pending: number;
  queued: number;
  missing: number;
  blocked: number;
  // Use absolute times so a cached snapshot can count down on the service clock.
  earliest: number;
  latest: number;
  firstExpiry: number;
}

export function formatReportTiming(timing: ReportTiming, now: number) {
  if (!timing.pending) return 'Worker update ready for delivery';
  const reasons: string[] = [];
  if (timing.queued) reasons.push(`${timing.queued} queued`);
  if (timing.blocked) reasons.push(`${timing.blocked} awaiting input`);
  if (timing.missing) reasons.push(`${timing.missing} without a current estimate`);
  if (timing.firstExpiry && now > timing.firstExpiry) reasons.push('worker estimate overdue');
  if (reasons.length) return 'ETA unavailable · ' + reasons.join(' · ');
  return formatRemainingRange(timing.earliest, timing.latest, now);
}

export function formatRemainingRange(earliest: number, latest: number, now: number) {
  const upper = Math.ceil((latest - now) / 60000);
  const lower = Math.ceil((earliest - now) / 60000);
  if (upper <= 1) return 'Within 1 min';
  if (lower <= 1) return `Within ${upper} min`;
  return lower === upper ? `About ${upper} min` : `About ${lower}–${upper} min`;
}
