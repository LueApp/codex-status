import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { configuredRedactor } from '../../collector/redact.js';
import {
  profileRef,
  sessionPermission,
  type SessionPermission,
} from '../../shared/coordination.js';
import { executionSchema, type ExecutionRecord } from '../../shared/execution.js';
import { physicalDirectory, writerRoot } from '../coordination-workspace.js';
import { nativeWriterBusy } from '../native-writer.js';
import {
  ExecutionCapacityError,
  ExecutionSessionConflictError,
  type Executions,
} from '../execution.js';
import { policyScope } from './assignments.js';
import { digest, DotError, privatePath, type Grant, type SessionInput } from './binding.js';

// The tunnel identifies the caller. A separate, local opt-in identifies the
// checkout. Neither enrollment nor an automatic assignment policy enables it.
export const sessionFile = (spool: string) => join(spool + '.dot', 'session.json');
const targetSchema = z.strictObject({
  scope: z.string(),
  name: profileRef,
  cwd: z.string().max(4000),
  identity: z.string(),
  maximum: sessionPermission,
});
function identity(cwd: string) {
  const { dev, ino } = statSync(cwd, { bigint: true });
  return dev + ':' + ino;
}
export function prepareSession(b: Grant, name: string, cwd: string, maximum: SessionPermission) {
  if (b.mode !== 'review' || name === b.project || !profileRef.safeParse(name).success)
    throw new DotError('Choose a distinct session target name on a reviewed connection.');
  if (
    physicalDirectory(cwd) !== cwd ||
    cwd === b.cwd ||
    writerRoot({ cwd, sandbox: 'workspace-write', bypass: false }, true) !== cwd
  )
    throw new DotError('Select a separate physical Git checkout root.');
  return targetSchema.parse({ scope: policyScope(b), name, cwd, maximum, identity: identity(cwd) });
}
export function sessionTarget(spool: string, b: Grant) {
  if (b.mode !== 'review') return;
  try {
    const file = sessionFile(spool);
    privatePath(spool + '.dot', true);
    privatePath(file);
    const saved = targetSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (
      saved.scope === policyScope(b) &&
      saved.name !== b.project &&
      saved.cwd !== b.cwd &&
      physicalDirectory(saved.cwd) === saved.cwd &&
      identity(saved.cwd) === saved.identity
    )
      return saved;
  } catch {
    // Missing, replaced or no longer private. Never use a fallback directory.
  }
}

// Stable across restarts. The ordinary New task reservation checks the full
// request digest, including prompt, directory and settings, even on a race.
function executionId(b: Grant, target: string, key: string) {
  const h = digest(JSON.stringify(['standalone', b.id, target, key]));
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '8' + h.slice(13, 16),
    'a' + h.slice(17, 20),
    h.slice(20, 32),
  ].join('-');
}

type Target = z.infer<typeof targetSchema>;
const sessionRef = (t: Target, thread: string) =>
  'l-' + digest(JSON.stringify([t.scope, t.name, t.identity, thread])).slice(0, 32);

// Include ordinary sessions even before the collector's first catalog sync.
// Reject an enrolled participant, subagent or conflicting directory record.
function candidates(db: DatabaseSync, collector: string, machine: string, target: Target) {
  const rows = db
    .prepare(
      `
    WITH latest AS (
      SELECT json_extract(json,'$.sessionId') AS thread,max(rowid) AS last
      FROM executions WHERE json_extract(json,'$.sessionId') IS NOT NULL GROUP BY thread
    ), local AS (
      SELECT id AS thread, json AS saved FROM sessions WHERE collector=?
    ), all_threads AS (SELECT thread FROM local UNION SELECT thread FROM latest)
    SELECT t.thread, max(coalesce(json_extract(s.saved,'$.updatedAt'),''),
       coalesce(json_extract(e.json,'$.createdAt'),'')) AS updated
    FROM all_threads t LEFT JOIN local s USING(thread)
    LEFT JOIN latest l USING(thread) LEFT JOIN executions e ON e.rowid=l.last
    WHERE (s.thread IS NULL OR (json_extract(s.saved,'$.machine')=?
        AND json_extract(s.saved,'$.cwd')=? AND json_extract(s.saved,'$.archived')=0
        AND json_extract(s.saved,'$.subagent') IS NULL))
      AND (e.id IS NULL OR (json_extract(e.json,'$.cwd')=? AND json_extract(e.json,'$.coordination') IS NULL))
      AND NOT EXISTS (SELECT 1 FROM coord_members m WHERE m.thread=t.thread AND m.hash IS NOT NULL)
    ORDER BY updated DESC,t.thread`,
    )
    .all(collector, machine, target.cwd, target.cwd);
  return rows.flatMap(({ thread, updated }) =>
    typeof thread === 'string' && z.uuid().safeParse(thread).success
      ? [{ thread, session: sessionRef(target, thread), updatedAt: updated }]
      : [],
  );
}

export async function laptopSession(
  db: DatabaseSync,
  runs: Executions,
  input: SessionInput,
  authorize: () => Grant,
) {
  const b = authorize();
  const { spoolPath, machine, enabled, collectorId } = runs.config;
  const target = sessionTarget(spoolPath, b);
  const modes = sessionPermission.options;
  if (input.op === 'list_session_targets')
    return {
      service: 'online',
      unavailable: !enabled ? 'execution-disabled' : !target ? 'no-active-target' : undefined,
      targets:
        target && enabled
          ? [
              {
                machine,
                target: target.name,
                permissions: modes.slice(0, modes.indexOf(target.maximum) + 1),
              },
            ]
          : [],
    };
  if (!target || target.name !== input.target)
    throw new DotError(
      'Session target unavailable. Check list_session_targets. Do not submit to a different project.',
      403,
    );
  const saved = () => candidates(db, collectorId, machine, target);
  if (input.op === 'list_sessions') {
    const offset = input.offset ?? 0;
    const rows = saved();
    return {
      machine,
      target: target.name,
      sessions: rows
        .slice(offset, offset + 20)
        .map(({ session, updatedAt }) => ({ session, updatedAt })),
      nextOffset: rows.length > offset + 20 ? offset + 20 : undefined,
    };
  }
  const { key } = input;
  const id = executionId(b, target.name, key);
  const title = 'Dot · ' + target.name + ' · ' + key;
  let record: ExecutionRecord;
  if (input.op === 'get_session_status') {
    const row = db.prepare('SELECT json FROM executions WHERE id=?').get(id);
    if (!row) throw new DotError('No session recorded for this target and key.', 404);
    record = JSON.parse(String(row.json));
  } else {
    if (!enabled) throw new DotError('Execution is disabled on this laptop.', 403);
    const permission = input.permission ?? 'read-only';
    if (modes.indexOf(permission) > modes.indexOf(target.maximum))
      throw new DotError('Permission exceeds the local maximum for this session target.', 403);
    const redact = configuredRedactor();
    if ([input.prompt, key].some((s) => redact(s) !== s || /\b[A-Za-z0-9_-]{43}\b/.test(s)))
      throw new DotError('Remove credentials before starting a session.', 400);
    const resolveSession = () => {
      if (input.op !== 'resume_session') return;
      const matches = saved().filter((s) => s.session === input.session);
      if (matches.length !== 1)
        throw new DotError('Refresh list_sessions and choose an exact standalone session.', 403);
      return matches[0].thread;
    };
    const sessionId = resolveSession();
    const request = executionSchema.parse({
      id,
      mode: sessionId ? 'resume' : 'new',
      sessionId,
      cwd: target.cwd,
      sandbox: permission === 'read-only' ? 'read-only' : 'workspace-write',
      bypass: permission === 'full-access',
      skipGitRepoCheck: false,
      title,
      prompt: input.prompt,
    });
    try {
      record = await runs.launch(request, undefined, (cwd) => {
        const latest = sessionTarget(spoolPath, authorize());
        if (
          cwd !== target.cwd ||
          !latest ||
          latest.name !== target.name ||
          latest.cwd !== cwd ||
          latest.identity !== target.identity ||
          latest.scope !== target.scope ||
          latest.maximum !== target.maximum ||
          resolveSession() !== sessionId
        )
          throw new DotError('Session target changed before launch.');
        if (sessionId && nativeWriterBusy(sessionId)) throw new ExecutionSessionConflictError();
      });
    } catch (error) {
      if (error instanceof DotError) throw error;
      if (error instanceof ExecutionCapacityError || error instanceof ExecutionSessionConflictError)
        throw new DotError(error.message);
      if (error instanceof Error && error.message === 'Request ID conflict')
        throw new DotError(
          'Session key already used with different input. Check get_session_status.',
        );
      throw new DotError(
        'Launch unconfirmed. Check get_session_status with the original target and key.',
      );
    }
  }
  if (
    !record.standaloneDot ||
    record.cwd !== target.cwd ||
    record.coordination ||
    !record.runSettings
  )
    throw new DotError('Session unavailable for this target.', 403);
  return {
    machine,
    target: target.name,
    key,
    mode: record.mode,
    state: record.status,
    permission: record.runSettings.bypass ? 'full-access' : record.runSettings.sandbox,
    session: record.sessionId ? sessionRef(target, record.sessionId) : undefined,
    turnStarted: record.turnStarted === true,
    needsInput: !!(record.taskId && runs.taskControls(record.taskId)?.questionControl),
    exitCode: record.exitCode,
    title: record.mode === 'new' ? title : undefined,
    details: 'Open this task in Codex Status for output, questions and Stop.',
  };
}
