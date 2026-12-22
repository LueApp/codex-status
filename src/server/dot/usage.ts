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
  counters?: Counts;
  pending: boolean;
  task: string;
  revision: number;
};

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
  return { executions: runs.length, ...counters };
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
    SELECT m.seq,m.task,m.revision,m.execution,m.state,s.shared,e.json
    FROM scoped s JOIN coord_messages m ON m.seq=s.seq
    LEFT JOIN executions e ON e.id=m.execution ORDER BY m.seq`,
    )
    .all(grant.group, key, grant.id, grant.coordinator);
  if (!rows.length) return;
  const scoped = new Set(rows.filter((m) => !m.shared).map((m) => m.seq));
  const seen = new Set<string>();
  const runs: Run[] = [];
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
      review: c.reporting === 'review' && !!record.turnStarted,
      task: String(m.task),
      revision: Number(m.revision),
      counters: record.usage?.counters,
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
