import { decisionRef, decisionAnswers } from '../../shared/questions.js';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { z } from 'zod';
import {
  dotRespondent,
  profileSchema,
  profileRef,
  permissionTarget,
  sessionPermission,
} from '../../shared/coordination.js';
import { physicalDirectory, writerRoot } from '../coordination-workspace.js';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const target = z.strictObject({
  group: z.uuid(),
  coordinator: z.uuid(),
  project: profileRef,
  cwd: z.string().min(1).max(4000),
  profileHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export const grant = target.extend({
  stdio: z.boolean().optional(),
  id: z.uuid(),
  mode: z.enum(['review', 'direct']),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Grant = z.infer<typeof grant>;
const brief = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .regex(/^[^\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u);
// A named checkout or the exact folder handle issued by the laptop. Neither
// form accepts a caller-supplied cwd, sandbox flag or project binding.
const sessionTarget = z.union([profileRef, z.string().regex(/^@[a-f0-9]{32}\/.{1,4000}$/u)]);
const sessionRef = { target: sessionTarget, key: profileRef };
const turn = {
  ...sessionRef,
  prompt: brief,
  permission: sessionPermission.optional(),
  model: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/)
    .optional(),
  reasoningEffort: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
  workload: z.enum(['routine', 'balanced', 'complex']).optional(),
  serviceTier: z.enum(['default', 'fast']).optional(),
  fastIntent: z
    .literal('user-requested')
    .optional()
    .describe(
      'Required only for an explicit user request for Fast on this turn. Never authorizes credits.',
    ),
  paidFastConsent: z
    .strictObject({
      use: z.literal('existing-credits-this-turn'),
      key: profileRef,
      expiresAt: z.iso.datetime(),
    })
    .optional()
    .describe(
      'Only with separate user approval of existing credits for this precise Fast turn. Repeat its key and supply a UTC expiry within ten minutes. No purchase or saved settings.',
    ),
};
// A speed opt-in is scoped to this one request. No inferred intent from workload.
const explicitSpeed = (input: z.infer<z.ZodObject<typeof turn>> & { settingsScope?: string }) =>
  (input.serviceTier === 'fast') === (input.fastIntent === 'user-requested') &&
  (!input.paidFastConsent ||
    (input.serviceTier === 'fast' &&
      input.paidFastConsent.key === input.key &&
      !input.model &&
      !input.reasoningEffort &&
      !input.workload &&
      !input.settingsScope));
export const sessionArgs = {
  list_session_targets: z.strictObject({}),
  list_session_folders: z.strictObject({
    path: z.string().min(1).max(4000).optional(),
    offset: z.int().nonnegative().optional(),
  }),
  list_sessions: z.strictObject({
    target: sessionTarget,
    query: z
      .string()
      .max(100)
      .regex(/^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+$/u)
      .trim()
      .min(1)
      .optional()
      .describe(
        'Literal, case-insensitive text in a visible session title or summary within this target.',
      ),
    offset: z.int().nonnegative().optional(),
  }),
  get_session_capabilities: z.strictObject({ target: sessionTarget }),
  start_session: z.strictObject(turn).refine(explicitSpeed),
  resume_session: z
    .strictObject({
      ...turn,
      settingsScope: z.literal('thread').optional(),
      session: z.string().regex(/^l-[a-f0-9]{32}$/),
    })
    .refine(explicitSpeed),
  get_session_status: z.strictObject({
    ...sessionRef,
    resultOffset: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Copy result.nextOffset from the preceding page for this same target and key. Omit for the first page.',
      ),
  }),
  answer_session_question: z.strictObject({
    ...sessionRef,
    decision: decisionRef,
    answers: decisionAnswers,
    respondent: dotRespondent.optional(),
  }),
};
export const sessionInput = z.discriminatedUnion('op', [
  sessionArgs.list_session_targets.extend({
    op: z.literal('list_session_targets'),
    project: profileRef,
  }),
  sessionArgs.list_session_folders.extend({
    op: z.literal('list_session_folders'),
    project: profileRef,
  }),
  sessionArgs.list_sessions.extend({ op: z.literal('list_sessions'), project: profileRef }),
  sessionArgs.get_session_capabilities.extend({
    op: z.literal('get_session_capabilities'),
    project: profileRef,
  }),
  sessionArgs.start_session.safeExtend({ op: z.literal('start_session'), project: profileRef }),
  sessionArgs.resume_session.safeExtend({ op: z.literal('resume_session'), project: profileRef }),
  sessionArgs.answer_session_question.extend({
    op: z.literal('answer_session_question'),
    project: profileRef,
  }),
  sessionArgs.get_session_status.extend({
    op: z.literal('get_session_status'),
    project: profileRef,
  }),
]);
export type SessionInput = z.infer<typeof sessionInput>;
export const dotInput = z.discriminatedUnion('op', [
  ...sessionInput.options,
  z.strictObject({
    op: z.literal('permission'),
    project: profileRef,
    key: profileRef,
    ...permissionTarget,
  }),
  z.strictObject({
    op: z.literal('submit'),
    followUpTo: profileRef.optional(),
    project: profileRef,
    key: profileRef,
    brief,
  }),
  z.strictObject({ op: z.literal('cancel'), project: profileRef, key: profileRef }),
  z.strictObject({
    op: z.literal('answer'),
    project: profileRef,
    key: profileRef,
    decision: decisionRef,
    answers: decisionAnswers,
    respondent: dotRespondent.optional(),
  }),
  z.strictObject({ op: z.literal('request'), project: profileRef, key: profileRef }),
  z.strictObject({ op: z.literal('check'), project: profileRef }),
]);
export type DotInput = z.infer<typeof dotInput>;
export function privatePath(path: string, directory = false) {
  const s = lstatSync(path);
  if (
    s.uid !== process.getuid?.() ||
    s.mode & 0o077 ||
    !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1)
  )
    throw Error('Unsafe private Dot path.');
}
export function activeGrant(spool: string) {
  const dir = spool + '.dot',
    file = join(dir, 'grant.json');
  try {
    privatePath(dir, true);
    privatePath(file);
    return grant.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}
// Bind permission decisions to the existing coordinator's exact enrolled profile.
export function resolveTarget(db: DatabaseSync, project: string, path: string) {
  const cwd = physicalDirectory(path);
  const rows = db
    .prepare(
      `SELECT g.id AS gid, g.coordinator,m.profile,w.root,w.cwd
    FROM coord_groups g JOIN coord_members m ON g.id=m.gid AND g.coordinator=m.thread
    LEFT JOIN coord_workspace_owners w ON w.gid=g.id AND w.thread=g.coordinator
    WHERE g.active=1 AND m.hash IS NOT NULL AND m.role='coordinator' AND json_extract(m.profile,'$.cwd')=?`,
    )
    .all(cwd);
  if (rows.length !== 1)
    throw Error('Choose a directory with exactly one active enrolled coordinator.');
  const row = rows[0],
    profile = profileSchema.parse(JSON.parse(String(row.profile)));
  const root = writerRoot(profile);
  if (!root || (row.root && (row.root !== root || row.cwd !== cwd)))
    throw Error('The enrolled coordinator needs a matching writable workspace.');
  return {
    binding: target.parse({
      project,
      group: row.gid,
      coordinator: row.coordinator,
      cwd,
      profileHash: digest(String(row.profile)),
    }),
    profile,
  };
}
export function matchesTarget(db: DatabaseSync, binding: Grant) {
  const row = db
    .prepare(
      `SELECT m.profile FROM coord_groups g JOIN coord_members m ON m.gid=g.id AND m.thread=g.coordinator
    WHERE g.id=? AND g.active=1 AND g.coordinator=? AND m.role='coordinator' AND m.hash IS NOT NULL`,
    )
    .get(binding.group, binding.coordinator);
  return (
    !!row &&
    digest(String(row.profile)) === binding.profileHash &&
    JSON.parse(String(row.profile)).cwd === binding.cwd
  );
}

export class DotError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}
