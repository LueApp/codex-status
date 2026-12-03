import assert from 'node:assert/strict';
import test from 'node:test';
import { reportDuration, formatReportTiming } from '../src/shared/time-remaining.js';

test('read bounded worker durations with shared or explicit units and qualified ranges', () => {
  for (const [value, low, high] of [
    ['roughly 5–10 minutes, assuming checks pass.', 5, 10],
    ['About 5 to 10 min.', 5, 10],
    ['5 min to 10', 5, 10],
    ['roughly 8–16 minutes for the layout and tests, assuming the build runs normally.', 8, 16],
    ['4–6 minutes (depending on the test run)', 4, 6],
    ['30 min — 1.5 hours', 30, 90],
    ['~90 seconds', 1.5, 1.5],
    ['2h', 120, 120],
  ] as const)
    assert.deepEqual(reportDuration(value), { low: low * 60000, high: high * 60000 }, value);
  for (const value of [
    'unknown — checkpoint in 5 minutes',
    'complete',
    'at least 5 min',
    '10 min or more',
    '5 min to the next checkpoint',
    '1h 15m',
    '20–5 min',
    '5',
    '0 min',
  ])
    assert.equal(reportDuration(value), null, value);
});

test('report timing counts down from absolute times and loses its bound when any worker is overdue', () => {
  const base = {
    pending: 2,
    queued: 0,
    missing: 0,
    blocked: 0,
    earliest: 10 * 60000,
    latest: 15 * 60000,
    firstExpiry: 7 * 60000,
  };
  assert.equal(formatReportTiming(base, 3 * 60000), 'About 7–12 min');
  assert.match(formatReportTiming(base, 8 * 60000), /overdue/);
  assert.match(formatReportTiming({ ...base, queued: 1 }, 0), /ETA unavailable · 1 queued/);
  assert.equal(formatReportTiming({ ...base, pending: 0 }, 0), 'Worker update ready for delivery');
});
