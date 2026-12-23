import { publicSetting, profileSettings } from '../../collector/dot-models.js';
import { configuredRedactor } from '../../collector/redact.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ExecutionRecord } from '../../shared/execution.js';
import { messageField } from '../coordination-payload.js';
import type { Grant } from './binding.js';

const fields = [
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
] as const;
type Counts = Record<(typeof fields)[number], number | null>;
type Run = {
  role: string;
  review: boolean;
  resultReview: boolean;
  metrics: ReturnType<typeof turnMetrics>;
  counters?: Counts;
  pending: boolean;
  task: string;
  revision: number;
};

function validCounters(c: Counts) {
  const counts = {} as Counts;
  for (const field of fields) {
    const n = c[field];
    counts[field] = n != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (
    counts.inputTokens != null &&
    counts.cachedInputTokens != null &&
    counts.cachedInputTokens > counts.inputTokens
  )
    counts.cachedInputTokens = null;
  if (
    counts.outputTokens != null &&
    counts.reasoningOutputTokens != null &&
    counts.reasoningOutputTokens > counts.outputTokens
  )
    counts.reasoningOutputTokens = null;
  return counts;
}

function uncached(c: Counts) {
  return c.inputTokens != null &&
    c.cachedInputTokens != null &&
    c.inputTokens >= c.cachedInputTokens
    ? c.inputTokens - c.cachedInputTokens
    : null;
}

export function turnMetrics(
  record: ExecutionRecord,
  enqueued?: number,
  redact = configuredRedactor(),
) {
  const clean = (v?: { model?: string; reasoningEffort?: string; serviceTier?: string }) =>
    v ? profileSettings(v, redact) : null;
  const meta = record.turnMetrics;
  const queuedAt = Number(enqueued),
    createdAt = Date.parse(record.createdAt);
  const run = meta?.runMs;
  const c = record.usage?.counters ? validCounters(record.usage.counters) : undefined;
  return {
    queueMs:
      Number.isSafeInteger(queuedAt) && queuedAt > 0 && createdAt >= queuedAt
        ? createdAt - queuedAt
        : null,
    runMs:
      record.status !== 'running' &&
      record.status !== 'unknown' &&
      record.completionObserved &&
      record.turnStarted &&
      run != null &&
      Number.isSafeInteger(run) &&
      run >= 0
        ? run
        : null,
    settings: meta
      ? {
          requested: {
            ...clean(meta.requested),
            workload: publicSetting(meta.requested.workload, redact),
          },
          submitted: clean(meta.submitted),
          ...(record.standaloneDot && meta.billingPolicy
            ? {
                billingPolicy: meta.billingPolicy,
                ...(meta.requested.serviceTier === 'fast'
                  ? {
                      fastRequest: meta.withheld
                        ? 'withheld'
                        : meta.fastRefusal
                          ? 'rejected'
                          : meta.fastAccepted
                            ? 'accepted'
                            : 'unconfirmed',
                      ...(meta.billingPolicy === 'metered-authorized'
                        ? {
                            billingDisclosure:
                              'Fast may consume metered usage or credits. Actual charge unknown.',
                          }
                        : {}),
                    }
                  : {}),
                admittedSpeed:
                  record.turnStarted &&
                  meta.fastAccepted &&
                  !meta.fastRefusal &&
                  meta.serviceTierForTurn === 'priority'
                    ? 'fast'
                    : record.turnStarted &&
                        !meta.standardRefusal &&
                        meta.serviceTierForTurn === 'default'
                      ? 'default'
                      : null,
                // Thread tier and historical totals cannot establish actual per-turn usage.
                observedSpeed: null,
                observedBilling: null,
              }
            : {}),
          ...(record.standaloneDot && meta.submitted
            ? {
                serviceTierForTurn:
                  meta.serviceTierForTurn === 'priority' || meta.serviceTierForTurn === 'default'
                    ? meta.serviceTierForTurn
                    : null,
              }
            : {}),
          thread: clean(meta.thread),
          inherited: meta.submitted
            ? (['model', 'reasoningEffort', 'serviceTier'] as const).filter(
                (k) => !meta.submitted?.[k],
              )
            : null,
          observed: meta.rerouted
            ? {
                model: publicSetting(meta.rerouted.to, redact),
                reroutedFrom: publicSetting(meta.rerouted.from, redact),
              }
            : null,
        }
      : null,
    usage: c ? { ...c, uncachedInputTokens: uncached(c) } : undefined,
  };
}

function summarize(runs: Run[]) {
  const counters = {} as Counts;
  for (const field of fields) {
    let sum: number | null = 0;
    for (const run of runs) {
      const value = run.counters?.[field];
      if (
        value == null ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        !Number.isSafeInteger(sum + value)
      ) {
        sum = null;
        break;
      }
      sum += value;
    }
    counters[field] = runs.length ? sum : null;
  }
  return {
    executions: runs.length,
    ...counters,
    uncachedInputTokens: runs.every((r) => r.counters && uncached(r.counters) != null)
      ? uncached(counters)
      : null,
  };
}

// One request can link multiple revisions and one review can consume several
// returns. Match the entire native batch before attributing it to this grant.
// Never split a shared execution or expose another request's usage.
export function requestUsage(db: DatabaseSync, grant: Grant, key: string) {
  const rows = db
    .prepare(
      `
    WITH request AS (
      SELECT seq,gid,task FROM coord_messages d WHERE gid=? AND kind='dot' AND task=?
        AND ${messageField('d', 'grant')}=?
    ), assignments AS (
      SELECT DISTINCT a.seq,a.task,a.revision,a.gid,
        EXISTS(SELECT 1 FROM coord_messages f WHERE f.gid=a.gid AND f.kind='dot-result'
          AND f.task<>d.task AND ${messageField('f', 'task')}=a.task
          AND ${messageField('f', 'revision')}=a.revision) AS shared
      FROM request d JOIN coord_messages r ON r.gid=d.gid AND r.kind='dot-result' AND r.task=d.task
      JOIN coord_messages a ON a.gid=d.gid AND a.kind='assignment' AND a.sender=?
        AND a.seq>d.seq AND r.seq>a.seq
        AND a.task=${messageField('r', 'task')} AND a.revision=${messageField('r', 'revision')}
    ), scoped AS (
      SELECT seq,0 AS shared FROM request UNION
      SELECT m.seq,a.shared FROM assignments a JOIN coord_messages m ON m.gid=a.gid AND m.task=a.task
        AND m.revision=a.revision AND (m.seq=a.seq OR (m.kind IN ('report','outcome') AND m.seq>a.seq))
    )
    SELECT m.seq,m.task,m.revision,m.execution,m.state,s.shared,e.json,m.enqueued,
    (m.kind='report' AND ${messageField('m', 'status')} IN ('ready','result')) AS resultReport
    FROM scoped s JOIN coord_messages m ON m.seq=s.seq
    LEFT JOIN executions e ON e.id=m.execution ORDER BY m.seq`,
    )
    .all(grant.group, key, grant.id, grant.coordinator);
  if (!rows.length) return;
  const scoped = new Set(rows.filter((m) => !m.shared).map((m) => m.seq));
  const seen = new Set<string>();
  const runs: Run[] = [];
  const redact = configuredRedactor();
  const results = new Set(rows.filter((m) => m.resultReport).map((m) => Number(m.seq)));
  let excluded = 0,
    pending = 0;
  for (const m of rows) {
    if (m.execution) {
      const id = String(m.execution);
      if (seen.has(id)) continue;
      seen.add(id);
    }
    if (!m.execution || !m.json) {
      if (['queued', 'approval', 'starting', 'running'].includes(String(m.state))) pending++;
      else if (m.execution) excluded++;
      continue;
    }
    const record = JSON.parse(String(m.json)) as ExecutionRecord;
    const c = record.coordination;
    if (
      c?.group !== grant.group ||
      !Array.isArray(c.sequences) ||
      !c.sequences.includes(Number(m.seq)) ||
      !c.sequences.every((seq) => scoped.has(seq)) ||
      record.status === 'unknown' ||
      !['worker', 'coordinator', 'integration'].includes(c.role)
    ) {
      excluded++;
      continue;
    }
    const active = record.status === 'running' || record.status === 'starting';
    if (active) pending++;
    runs.push({
      role: c.role,
      metrics: turnMetrics(record, Number(m.enqueued), redact),
      resultReview: c.sequences.some((seq) => results.has(seq)),
      review: c.reporting === 'review' && !!record.turnStarted,
      task: String(m.task),
      revision: Number(m.revision),
      counters: record.usage?.counters ? validCounters(record.usage.counters) : undefined,
      pending: active,
    });
  }
  const summary = summarize(runs);
  const roles = [...new Set(runs.map((r) => r.role))].map((role) => ({
    role,
    ...summarize(runs.filter((r) => r.role === role)),
  }));
  const assigned = runs.filter((r) => r.role !== 'coordinator');
  const complete = !pending && !excluded && summary.totalTokens !== null;
  return {
    status: pending ? 'pending' : complete ? 'complete' : 'incomplete',
    ...summary,
    totalTokens: complete ? summary.totalTokens : null,
    reviewTurns: runs.filter((r) => r.review).length,
    resultReviewTurns: runs.filter((r) => r.review && r.resultReview).length,
    turns: runs.slice(-12).map((r) => ({
      role: r.role,
      review: r.review,
      resultReview: r.review && r.resultReview,
      ...r.metrics,
    })),
    moreTurns: runs.length > 12,
    excludedExecutions: excluded,
    roles,
    assignments: assigned.slice(-32).map((run) => ({
      task: run.task,
      revision: run.revision,
      role: run.role,
      pending: run.pending,
      totalTokens: summarize([run]).totalTokens,
    })),
    moreAssignments: assigned.length > 32,
  };
}

export function usageNote(usage: NonNullable<ReturnType<typeof requestUsage>>) {
  if (usage.status !== 'complete')
    return (
      'Token usage ' + usage.status + '. Check get_project_request. Do not estimate a final total.'
    );
  const roles = usage.roles.map((r) => r.role + ' ' + r.totalTokens).join(', ');
  return (
    'Measured Codex tokens ' +
    usage.totalTokens +
    ' (' +
    roles +
    '). ' +
    (usage.cachedInputTokens == null
      ? 'Cached input unknown.'
      : 'Includes ' + usage.cachedInputTokens + ' cached input tokens.')
  );
}
