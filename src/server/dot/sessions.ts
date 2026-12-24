import { capabilities, SelectionError } from '../../collector/dot-models.js';
import { turnMetrics } from './usage.js';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setImmediate as yieldToService } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { configuredRedactor } from '../../collector/redact.js';
import {
  profileRef,
  sessionPermission,
  type SessionPermission,
} from '../../shared/coordination.js';
import {
  executionSchema,
  runSettingsSchema,
  launchBlocker,
  tierRefusal,
  tierBlockers,
  type LaunchBlocker,
  type ExecutionRecord,
} from '../../shared/execution.js';
import { containsDirectory, physicalDirectory, writerRoot } from '../coordination-workspace.js';
import { nativeWriterBusy } from '../native-writer.js';
import {
  ExecutionCapacityError,
  ExecutionSessionConflictError,
  type Executions,
} from '../execution.js';
import { answerValues } from '../../shared/questions.js';
import { privateSessionAnswer, standaloneQuestion } from './live-questions.js';
import { recoverLegacyReply, replyPage } from './session-results.js';
import { resultGuidance } from './reporting.js';
import { turnRef } from './session-turns.js';
import { policyScope } from './assignments.js';
import { browseFolders, folderPolicy, identity, selectFolder } from './folders.js';
import { sharesDescriptions } from './discovery-policy.js';
import { descriptions, searchText, visibleTitle } from './session-descriptions.js';
import {
  digest,
  DotError,
  privatePath,
  type Grant,
  type SessionAction,
  type SessionInput,
} from './binding.js';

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
type Target = z.infer<typeof targetSchema>;
// 0.41 stored one object. Reading that file must never rewrite it or
// regenerate session references and request IDs during an upgrade.
const registry = z.union([
  targetSchema.transform((t) => [t]),
  z
    .strictObject({ version: z.literal(2), targets: z.array(targetSchema) })
    .transform((r) => r.targets),
]);
export function configuredTargets(spool: string): Target[] {
  const file = sessionFile(spool);
  privatePath(spool + '.dot', true);
  try {
    privatePath(file);
    const targets = registry.parse(JSON.parse(readFileSync(file, 'utf8')));
    for (const field of ['name', 'cwd', 'identity'] as const)
      if (new Set(targets.map((t) => t[field])).size !== targets.length)
        throw Error('Duplicate session target name or checkout. Check the local settings.');
    return targets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
export function available(t: Target, b: Grant) {
  if (b.mode !== 'review' || t.scope !== policyScope(b) || t.name === b.project || t.cwd === b.cwd)
    return false;
  try {
    return physicalDirectory(t.cwd) === t.cwd && identity(t.cwd) === t.identity;
  } catch {
    // An unmounted or replaced checkout must not disable other projects.
    return false;
  }
}
export function sessionTargets(spool: string, b: Grant, name?: string): Target[] {
  try {
    const saved = configuredTargets(spool);
    if (name?.startsWith('@')) {
      const policy = folderPolicy(spool, b);
      if (!policy) return [];
      const selected = selectFolder(policy, b, name.slice(name.indexOf('/') + 1));
      if (selected.name !== name || selected.cwd === policy.cwd) return [];
      // Always use the named checkout's permissions and session references
      // for an exact match. A second handle must never raise its ceiling.
      if (saved.some((t) => t.cwd === selected.cwd || t.identity === selected.identity)) return [];
      if (
        containsDirectory(selected.cwd, b.cwd) ||
        policy.excluded.some((x) => containsDirectory(selected.cwd, x)) ||
        saved.some(
          (t) => containsDirectory(selected.cwd, t.cwd) || containsDirectory(t.cwd, selected.cwd),
        )
      )
        selected.maximum = 'read-only';
      return [selected];
    }
    return saved.filter((t) => (name === undefined || t.name === name) && available(t, b));
  } catch {
    // A corrupt or non-private registry confers no authority.
    return [];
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

const sessionRef = (t: Target, thread: string) =>
  'l-' + digest(JSON.stringify([t.scope, t.name, t.identity, thread])).slice(0, 32);

// A date-stamped task label can have the same length as a 32-byte token.
// Allow ordinary multi-part labels only in the key field. The prompt, known
// credentials and configured redaction rules never get this exception.
const opaqueToken = /\b[A-Za-z0-9_-]{43}\b|(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
function taskLabel(key: string) {
  // Preserve the existing one-case 43-character keys on identical retries.
  if (
    key.length === 43 &&
    /^(?:[a-z0-9]+(?:[-_][a-z0-9]+){2,}|[A-Z0-9]+(?:[-_][A-Z0-9]+){2,})$/.test(key)
  )
    return true;
  // A hyphen also creates a word boundary inside a longer label. Only
  // extend the exception to short words, acronyms and numeric components.
  const parts = key.split(/[-_.]/);
  return (
    parts.length >= 3 &&
    parts.every((part) => part.length <= 16 && /^(?:(?:[A-Z]?[a-z]+|[A-Z]+)\d*|\d+)$/.test(part))
  );
}

// Project only fixed public guidance, never the native error or diagnostic text.
const withheldMessages: Record<LaunchBlocker, string> = {
  ...tierBlockers,
  'nonstandard-inherited-speed':
    'Nonstandard inherited speed. With explicit approval set Standard on this thread in the native desktop app and verify it before requesting a new turn. Do not retry automatically.',
  'selection-unverified':
    'Could not verify included-only settings. Check get_session_capabilities. Never bypass a billing refusal.',
  'fast-unverified':
    'Fast support or included-only eligibility could not be confirmed. Check get_session_capabilities. No fallback.',
  'model-unverified':
    'Could not verify the native provider, model or selected speed. Check get_session_capabilities.',
  'permissions-unverified':
    'Native permissions did not match the requested scope. Check the local session settings.',
  'session-unverified':
    'Could not confirm the native session identity. Check the original session locally.',
  'native-startup-failed': 'Local startup failed. Inspect the original task in Codex Status.',
  'thread-active':
    'The native thread is active. Wait for it to finish before requesting another turn.',
};
function launchIssue(record: ExecutionRecord) {
  const standard = record.turnMetrics?.standardRefusal;
  const refusal = tierRefusal.safeParse(standard ?? record.turnMetrics?.fastRefusal);
  if (refusal.success)
    return {
      code: (standard ? 'standard-' : 'fast-') + refusal.data,
      message:
        (record.turnStarted ? 'Turn started. ' : '') +
        {
          'request-rejected': standard
            ? 'App Server rejected the Standard turn request.'
            : 'App Server rejected the Fast turn request.',
          'access-denied': 'The provider denied access or rejected the request.',
          'limit-reached': 'The provider reported a usage or spend limit.',
        }[refusal.data] +
        ' Do not retry at another tier.',
    };
  if (record.turnStarted)
    return record.status === 'failed'
      ? {
          code: 'turn-failed',
          message: 'Turn started and failed. Inspect the original task in Codex Status.',
        }
      : undefined;
  const parsed = launchBlocker.safeParse(record.turnMetrics?.blocker);
  // A v0.49.0 receipt predates typed reasons. Only this exact local error
  // establishes that dispatch was withheld, never a substring or raw log.
  const code: LaunchBlocker | undefined =
    record.turnMetrics?.withheld === true
      ? parsed.success
        ? parsed.data
        : 'selection-unverified'
      : record.status === 'failed' &&
          typeof record.error === 'string' &&
          record.error.trim() === 'Nonstandard inherited speed. Turn withheld.'
        ? 'nonstandard-inherited-speed'
        : undefined;
  if (code) return { code, message: 'Turn withheld before launch. ' + withheldMessages[code] };
  if (record.status === 'failed' || record.status === 'unknown')
    return {
      code: 'launch-unconfirmed',
      message:
        'Turn start unconfirmed. Check the original key and local task. Do not launch a replacement.',
    };
}

function checkTurnInput(b: Grant, key: string, prompt: string) {
  const redact = configuredRedactor();
  if (redact(prompt) !== prompt || opaqueToken.test(prompt))
    throw new DotError(
      'Remove credentials or token-like values from the session prompt. No turn started.',
      400,
    );
  if (
    redact(key) !== key ||
    digest(key) === b.tokenHash ||
    (opaqueToken.test(key) && !taskLabel(key))
  )
    throw new DotError(
      'The session request key looks like a credential. Use a short task label such as review-1. No turn started.',
      400,
    );
}

// Include ordinary sessions even before the collector's first catalog sync.
// Reject an enrolled participant, subagent or conflicting directory record.
function* candidates(db: DatabaseSync, collector: string, machine: string, target: Target) {
  const rows = db
    .prepare(
      `
    WITH latest AS (
      SELECT json_extract(json,'$.sessionId') AS thread,max(rowid) AS last,
        max(CASE WHEN json_extract(json,'$.cwd') <> $cwd OR json_extract(json,'$.coordination') IS NOT NULL
                 THEN 1 ELSE 0 END) AS mixed,
        min(CASE WHEN json_extract(json,'$.mode')='new' AND json_extract(json,'$.cwd')=$cwd
            AND json_extract(json,'$.coordination') IS NULL THEN json_extract(json,'$.createdAt') END) AS started
      FROM executions WHERE json_extract(json,'$.sessionId') IS NOT NULL GROUP BY thread
    ), local AS (
      SELECT id AS thread, json AS saved FROM sessions WHERE collector=$collector
    ), all_threads AS (SELECT thread FROM local UNION SELECT thread FROM latest)
    SELECT t.thread, max(coalesce(json_extract(s.saved,'$.updatedAt'),''),
       coalesce(json_extract(e.json,'$.createdAt'),''),
       coalesce(json_extract(task.json,'$.activityAt'),'')) AS updated,
       task.id AS taskId, json_extract(task.json,'$.status') AS taskStatus,
       json_extract(task.json,'$.lastSeq') AS seq,
       json_extract(task.json,'$.runStartedAt') AS runStart,
       d.execution, CASE WHEN d.execution IS NOT NULL AND task.id IS NOT NULL THEN e.json END AS run,
       d.execution IS NOT NULL AS viaDot,
       NOT coalesce(l.mixed,0) AND (d.execution IS NULL OR
         (d.scope=$scope AND d.target=$target AND d.identity=$identity)) AS canDerive,
       coalesce(n.name, CASE WHEN json_extract(s.saved,'$.titleSource')='native'
         THEN json_extract(s.saved,'$.title') END) AS name,
       coalesce(nullif(json_extract(s.saved,'$.createdAt'),'1970-01-01T00:00:00.000Z'),l.started) AS created,
       json_extract(e.json,'$.status') AS state
    FROM all_threads t LEFT JOIN local s USING(thread)
    LEFT JOIN latest l USING(thread) LEFT JOIN executions e ON e.rowid=l.last
    LEFT JOIN session_names n ON n.collector=$collector AND n.id=t.thread
    LEFT JOIN dot_session_turns d ON d.execution=e.id
    LEFT JOIN tasks task ON task.id=json_extract(e.json,'$.taskId') AND task.collector=$collector
      AND json_extract(task.json,'$.threadId')=t.thread AND json_extract(task.json,'$.machine')=$machine
      AND json_extract(task.json,'$.workingDirectory')=$cwd AND json_extract(task.json,'$.demo')=0
      AND json_extract(task.json,'$.coordination') IS NULL
      AND json_extract(task.json,'$.activityAt')>=json_extract(e.json,'$.createdAt')
      AND (d.execution IS NULL OR (d.scope=$scope AND d.target=$target AND d.identity=$identity))
    WHERE (s.thread IS NULL OR (json_extract(s.saved,'$.machine')=$machine
        AND json_extract(s.saved,'$.cwd')=$cwd AND json_extract(s.saved,'$.archived')=0
        AND json_extract(s.saved,'$.subagent') IS NULL))
      AND (e.id IS NULL OR (json_extract(e.json,'$.cwd')=$cwd AND json_extract(e.json,'$.coordination') IS NULL))
      AND NOT EXISTS (SELECT 1 FROM coord_members m WHERE m.thread=t.thread AND m.hash IS NOT NULL)
    ORDER BY updated DESC,t.thread`,
    )
    .iterate({
      cwd: target.cwd,
      collector,
      machine,
      scope: target.scope,
      target: target.name,
      identity: target.identity,
    });
  for (const {
    thread,
    updated,
    name,
    created,
    state,
    taskId,
    taskStatus,
    seq,
    runStart,
    execution,
    run,
    viaDot,
    canDerive,
  } of rows) {
    if (typeof thread !== 'string' || !z.uuid().safeParse(thread).success) continue;
    const session = sessionRef(target, thread);
    const record: ExecutionRecord | undefined =
      canDerive === 1 && typeof run === 'string' ? JSON.parse(run) : undefined;
    const settings = record && runSettingsSchema.safeParse(record.runSettings).data;
    const permission = settings?.bypass ? 'full-access' : settings?.sandbox;
    // A session or card may outlive many turns. Only expose the latest turn
    // reserved by this grant, within the current checkout's permission ceiling.
    const bound =
      record?.standaloneDot === true &&
      record.id === execution &&
      record.taskId === taskId &&
      record.turnStarted === true &&
      permission &&
      sessionPermission.options.indexOf(permission) <=
        sessionPermission.options.indexOf(target.maximum) &&
      typeof taskId === 'string' &&
      typeof runStart === 'string' &&
      runStart >= record.createdAt &&
      typeof seq === 'number' &&
      Number.isSafeInteger(seq) &&
      seq > 0
        ? {
            record,
            taskId,
            ref: {
              task:
                'task-' +
                digest(
                  JSON.stringify([session, collector, machine, execution, taskId, runStart]),
                ).slice(0, 32),
              turn: turnRef(record.id),
              expectedSeq: seq,
              stopRequested: record.stopRequested === true || undefined,
            },
          }
        : undefined;
    yield {
      thread,
      session,
      bound,
      updatedAt: updated,
      name,
      created,
      state,
      taskStatus,
      viaDot: viaDot === 1,
      canDerive: canDerive === 1,
      taskId: typeof taskId === 'string' ? taskId : null,
    };
  }
}

export function resolveSessionTask(
  db: DatabaseSync,
  { spoolPath, collectorId, machine, enabled }: Executions['config'],
  grant: Grant,
  input: SessionAction,
) {
  const [target] = sessionTargets(spoolPath, grant, input.target);
  if (!enabled || !target) throw new DotError('Session target unavailable.', 403);
  for (const { bound, thread } of candidates(db, collectorId, machine, target)) {
    if (bound?.ref.task === input.task) return { ...bound, thread };
  }
  throw new DotError('Task unavailable. Refresh list_sessions on the original target.', 403);
}

const executionState = z.enum(['starting', 'running', 'ended', 'failed', 'stopped', 'unknown']);
const taskStatus = z.enum([
  'running',
  'needs_input',
  'completed',
  'review',
  'failed',
  'interrupted',
  'stopped',
]);
const timestamp = z.iso.datetime();

export async function sessionPage(
  db: DatabaseSync,
  collector: string,
  machine: string,
  target: Target,
  share: boolean,
  query?: string,
  offset = 0,
  redact = configuredRedactor(),
) {
  const rows = candidates(db, collector, machine, target);
  const describe = share ? descriptions(db, collector, redact) : undefined;
  const search = query && searchText(query);
  const sessions = [];
  let matched = 0,
    scanned = 0;
  // A sparse topic can require more than one page of metadata. Yield in
  // small batches and fail closed if the service changed rows in between.
  const changes = search && describe ? db.prepare('SELECT total_changes() AS n') : undefined;
  for (const row of rows) {
    // Unfiltered pages never need to backfill earlier rows or the lookahead.
    if (!search && matched++ < offset) continue;
    if (!search && sessions.length === 20) return { sessions, nextOffset: offset + 20 };
    if (changes && ++scanned > 64) {
      const before = changes.get()!.n;
      await yieldToService();
      if (before !== changes.get()!.n)
        throw new DotError('Catalog changed during search. Retry list_sessions.');
      scanned = 1;
    }
    const title = visibleTitle(row.name, redact);
    const info =
      describe && row.canDerive && (row.name == null || title)
        ? describe(row.session, row.thread, row.taskId, row.viaDot, title)
        : { title };
    if (search) {
      if (![info.title, info.summary].some((field) => field && searchText(field).includes(search)))
        continue;
      if (matched++ < offset) continue;
      if (sessions.length === 20) return { sessions, nextOffset: offset + 20 };
    }
    sessions.push({
      session: row.session,
      ...row.bound?.ref,
      updatedAt: row.updatedAt,
      ...info,
      createdAt: timestamp.safeParse(row.created).data,
      state: executionState.safeParse(row.state).data,
      status: taskStatus.safeParse(row.taskStatus).data,
    });
  }
  return { sessions };
}

export async function laptopSession(
  db: DatabaseSync,
  runs: Executions,
  input: Exclude<SessionInput, SessionAction>,
  authorize: () => Grant,
) {
  const b = authorize();
  const { spoolPath, machine, enabled, collectorId } = runs.config;
  const modes = sessionPermission.options;
  const describe = ({ name, maximum }: Target) => ({
    machine,
    target: name,
    permissions: modes.slice(0, modes.indexOf(maximum) + 1),
  });
  if (input.op === 'list_session_targets') {
    const targets = enabled ? sessionTargets(spoolPath, b) : [];
    const browse = enabled && folderPolicy(spoolPath, b);
    return {
      service: 'online',
      browse: browse
        ? { machine, tool: 'list_session_folders', maximum: browse.maximum }
        : undefined,
      unavailable: !enabled
        ? 'execution-disabled'
        : !targets.length && !browse
          ? 'no-active-target'
          : undefined,
      targets: targets.map(describe),
    };
  }
  if (input.op === 'list_session_folders') {
    if (!enabled) throw new DotError('Execution is disabled on this laptop.', 403);
    const { selected, current, path, parent, folders, nextOffset, truncated } = await browseFolders(
      spoolPath,
      authorize,
      input.path,
      input.offset,
    );
    const exact = sessionTargets(spoolPath, current).find((t) => t.cwd === selected.cwd);
    const target = exact ?? sessionTargets(spoolPath, current, selected.name)[0];
    return {
      machine,
      path,
      parent,
      folders,
      nextOffset,
      truncated,
      ...(target
        ? describe(target)
        : { unavailable: path === '.' ? 'browse-only' : 'target-unavailable' }),
    };
  }
  const [target] = sessionTargets(spoolPath, b, input.target);
  if (!target)
    throw new DotError(
      'Session target unavailable. Check list_session_targets or browse again with list_session_folders. Do not substitute another project.',
      403,
    );
  const saved = () => candidates(db, collectorId, machine, target);
  if (input.op === 'get_session_capabilities') {
    if (!enabled) throw new DotError('Execution is disabled on this laptop.', 403);
    const catalog = await capabilities(target.cwd, target.scope + target.identity);
    const [latest] = sessionTargets(spoolPath, authorize(), input.target);
    if (
      !latest ||
      latest.scope !== target.scope ||
      latest.cwd !== target.cwd ||
      latest.identity !== target.identity
    )
      throw new DotError('Session target changed.', 403);
    return {
      target: target.name,
      ...catalog,
      modelScope: 'thread',
      effortScope: 'thread',
      speedScope: 'turn',
      serviceTiers: [
        ...(catalog.canRequestStandard ? ['default'] : []),
        ...(catalog.canSelectFast || catalog.canRequestFast ? ['fast'] : []),
      ],
    };
  }
  if (input.op === 'list_sessions') {
    const descriptionSharing = sharesDescriptions(spoolPath, target);
    const redact = configuredRedactor();
    const page = await sessionPage(
      db,
      collectorId,
      machine,
      target,
      descriptionSharing,
      input.query,
      input.offset,
      redact,
    );
    // A share or folder can be revoked during a long search. Never return a
    // previous page under a new grant, folder identity or redaction policy.
    const [current] = sessionTargets(spoolPath, authorize(), input.target);
    if (
      !current ||
      current.scope !== target.scope ||
      current.cwd !== target.cwd ||
      current.identity !== target.identity ||
      sharesDescriptions(spoolPath, current) !== descriptionSharing ||
      configuredRedactor().policyHash() !== redact.policyHash()
    )
      throw new DotError('Discovery access changed. Refresh the folder and retry.', 403);
    return { descriptionSharing, machine, target: target.name, ...page };
  }
  const { key } = input;
  const id = executionId(b, target.name, key);
  const fromFolder = target.name.startsWith('@');
  const title = 'Dot · ' + (fromFolder ? basename(target.cwd) : target.name) + ' · ' + key;
  let record: ExecutionRecord;
  if (input.op === 'get_session_status' || input.op === 'answer_session_question') {
    const row = db.prepare('SELECT json FROM executions WHERE id=?').get(id);
    if (!row)
      throw new DotError(
        'No session recorded for this target and key. If delivery was uncertain, recheck the same key before retrying identical input.',
        404,
      );
    record = JSON.parse(String(row.json));
  } else {
    if (!enabled) throw new DotError('Execution is disabled on this laptop.', 403);
    const permission = input.permission ?? 'read-only';
    if (modes.indexOf(permission) > modes.indexOf(target.maximum))
      throw new DotError('Permission exceeds the local maximum for this session target.', 403);
    checkTurnInput(b, key, input.prompt);
    const resolveSession = () => {
      if (input.op !== 'resume_session') return;
      const matches = [];
      for (const row of saved()) if (row.session === input.session) matches.push(row);
      if (matches.length !== 1)
        throw new DotError('Refresh list_sessions and choose an exact standalone session.', 403);
      return matches[0].thread;
    };
    if (
      input.op === 'resume_session' &&
      (input.model || input.reasoningEffort || input.workload) &&
      input.settingsScope !== 'thread'
    )
      throw new DotError(
        'Launch not started. Model and effort persist. Require explicit thread approval and settingsScope thread.',
        400,
      );
    const sessionId = resolveSession();
    const request = executionSchema.parse({
      id,
      mode: sessionId ? 'resume' : 'new',
      sessionId,
      cwd: target.cwd,
      sandbox: permission === 'read-only' ? 'read-only' : 'workspace-write',
      bypass: permission === 'full-access',
      skipGitRepoCheck: fromFolder,
      title,
      prompt: input.prompt,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      serviceTier: input.serviceTier,
    });
    try {
      record = await runs.launch(
        request,
        undefined,
        (cwd) => {
          const [latest] = sessionTargets(spoolPath, authorize(), input.target);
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
          return latest;
        },
        input.workload,
        input.fastConsent ? Date.parse(input.fastConsent.expiresAt) : undefined,
      );
    } catch (error) {
      if (error instanceof DotError) throw error;
      if (error instanceof SelectionError)
        throw new DotError('Launch not started. ' + error.message, 400);
      if (error instanceof ExecutionCapacityError || error instanceof ExecutionSessionConflictError)
        throw new DotError('Launch not started. ' + error.message);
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
  const turn = db
    .prepare('SELECT scope,target,identity,reply FROM dot_session_turns WHERE execution=?')
    .get(id);
  if (
    turn &&
    (turn.scope !== target.scope ||
      turn.target !== target.name ||
      turn.identity !== target.identity)
  )
    throw new DotError('Original session target has changed.', 403);
  const ended = record.completionObserved || ['ended', 'failed', 'stopped'].includes(record.status);
  const control =
    !ended &&
    record.status === 'running' &&
    record.turnStarted &&
    !record.stopRequested &&
    record.taskId
      ? runs.taskControls(record.taskId)?.questionControl
      : undefined;
  const pending = control?.executionId === record.id ? control : undefined;
  // An old key on this same thread must never obtain a later turn's question.
  const view = turn && pending && standaloneQuestion(pending);
  const decision =
    view && pending && 'q-' + digest(JSON.stringify([b.id, id, pending.token])).slice(0, 32);
  const decisionState = view
    ? 'live'
    : pending
      ? 'private'
      : record.unconfirmedQuestions === undefined
        ? undefined
        : record.unconfirmedQuestions === 0
          ? 'delivered'
          : ended
            ? 'ended'
            : 'unavailable';
  if (input.op === 'answer_session_question') {
    const fingerprint = digest(JSON.stringify([input.answers, input.respondent]));
    const receipt = (answeredAt: number) => ({
      target: target.name,
      key,
      decision: input.decision,
      turn: turnRef(id),
      answered: true,
      decisionState: 'delivered',
      respondent: input.respondent,
      answeredAt,
    });
    const prior = db
      .prepare(
        'SELECT fingerprint,answeredAt FROM dot_session_answers WHERE execution=? AND decision=?',
      )
      .get(id, input.decision);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new DotError('This decision already has a different answer.');
      return receipt(Number(prior.answeredAt));
    }
    if (ended)
      throw new DotError(
        'Decision unavailable. The turn ended without confirmed delivery for this decision. Do not resend or restart.',
      );
    if (!enabled || !pending || decision !== input.decision)
      throw new DotError('Decision unavailable. Check get_session_status or the dashboard.');
    const { answers } = input;
    if (
      !answerValues(pending.questions, { answers }) ||
      answers.some((a) => 'text' in a && privateSessionAnswer(a.text))
    )
      throw new DotError('Choose a listed option or supply allowed non-sensitive text.', 400);
    let answeredAt: number | undefined;
    try {
      await runs.answer(id, { token: pending.token, answers }, () => {
        const at = Date.now();
        db.prepare(
          'INSERT INTO dot_session_answers(execution,decision,fingerprint,answeredAt) VALUES(?,?,?,?)',
        ).run(id, decision, fingerprint, at);
        answeredAt = at;
      });
      if (answeredAt === undefined) throw new Error('Missing receipt');
    } catch {
      throw new DotError(
        'Answer not confirmed. Recheck get_session_status. Do not resend or restart.',
      );
    }
    return receipt(answeredAt);
  }
  const done =
    record.status === 'ended' &&
    record.exitCode === 0 &&
    record.turnStarted &&
    record.completionObserved &&
    !record.stopRequested;
  let reply = done && typeof turn?.reply === 'string' ? JSON.parse(turn.reply) : undefined;
  const offset = input.op === 'get_session_status' ? (input.resultOffset ?? 0) : 0;
  if (reply?.truncated && input.op === 'get_session_status') {
    const recovered = await recoverLegacyReply(db, record, reply.text);
    // Revalidate after native history I/O, including revocation and folder replacement.
    const [current] = sessionTargets(spoolPath, authorize(), input.target);
    if (
      !current ||
      current.scope !== target.scope ||
      current.cwd !== target.cwd ||
      current.identity !== target.identity
    )
      throw new DotError('Original session target has changed.', 403);
    if (recovered) reply = { text: recovered, truncated: false };
  }
  if (!reply && offset) throw new DotError('No result available for this turn.', 400);
  const result = reply ? replyPage(reply, target.cwd, offset) : undefined;
  const issue = turn ? launchIssue(record) : undefined;
  return {
    machine,
    target: target.name,
    key,
    turn: turnRef(id),
    result,
    ...turnMetrics(record),
    question: view ? { decision, ...view } : undefined,
    decisionState,
    mode: record.mode,
    state: record.status,
    permission: record.runSettings.bypass ? 'full-access' : record.runSettings.sandbox,
    session: record.sessionId ? sessionRef(target, record.sessionId) : undefined,
    turnStarted: record.turnStarted === true,
    needsInput: !!pending,
    exitCode: record.exitCode,
    title: record.mode === 'new' ? title : undefined,
    launchIssue: issue,
    details: result
      ? resultDetails(result)
      : issue
        ? issue.message
        : view
          ? 'Answer this decision with answer_session_question. Recheck the same turn for progress.'
          : pending
            ? 'Use Codex Status for this private question. Keep sensitive information local.'
            : decisionState === 'ended'
              ? 'The turn ended with an unconfirmed decision. Do not resend the answer or restart automatically.'
              : record.status === 'starting' && !record.turnStarted
                ? 'Reserved. Turn start pending. Check get_session_status with the original target and key.'
                : !record.turnStarted
                  ? 'Turn start unconfirmed. Inspect the original task in Codex Status. Do not launch a replacement.'
                  : record.status === 'ended'
                    ? 'Final reply unavailable. Check the task in Codex Status.'
                    : 'Open the task in Codex Status for the full log and Stop.',
  };
}

function resultDetails(result: ReturnType<typeof replyPage>) {
  if (result.nextOffset !== undefined)
    return 'Continue get_session_status with this target and key and resultOffset equal to result.nextOffset. Join pages internally without separators. Wait for the last page before replying.';
  if (result.incomplete)
    return 'Tell the user this result is incomplete. Summarize only the available text. Check the original session on the laptop.';
  return resultGuidance;
}
