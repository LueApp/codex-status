import { decisionRef, decisionAnswers } from './questions.js';
import { z } from 'zod';
import { effortSchema, modelIdSchema } from './models.js';
import { runSettingsSchema } from './execution.js';

export const participantRole = z.enum(['coordinator', 'worker', 'integration']);
export const participantSchema = z.strictObject({ thread: z.uuid(), role: participantRole });
export const maxParticipants = 32;
export const enrollmentSchema = z
  .strictObject({
    group: z.uuid().optional(),
    participants: z.array(participantSchema).min(1).max(maxParticipants),
    exclusive: z.literal(true),
  })
  .refine(
    ({ group, participants: p }) =>
      p.filter((x) => x.role === 'coordinator').length === (group ? 0 : 1) &&
      new Set(p.map((x) => x.thread)).size === p.length,
  );
export const profileSchema = runSettingsSchema.extend({
  reportTransport: z.literal('stdio').optional(),
  cwd: z.string().min(1).max(4000),
  model: modelIdSchema,
  reasoningEffort: effortSchema.optional(),
});
export type Profile = z.infer<typeof profileSchema>;
export const sessionPermission = z.enum(['read-only', 'workspace-write', 'full-access']);
export type SessionPermission = z.infer<typeof sessionPermission>;
export const permissionTarget = {
  session: z.string().regex(/^s-[0-9a-f]{24}$/),
  version: z.int().nonnegative(),
  permission: sessionPermission,
};
export const permissionDecision = z
  .strictObject({
    group: z.uuid(),
    ...permissionTarget,
    action: z.enum(['set', 'approve', 'reject']),
    proposal: z.int().positive().optional(),
  })
  .refine((v) => (v.action === 'set') === (v.proposal === undefined));
export type PermissionDecision = z.infer<typeof permissionDecision>;
export interface PermissionInfo {
  session: string;
  version: number;
  permission: SessionPermission;
  pending?: { seq: number; key: string; permission: SessionPermission };
}
const field = z.string().trim().min(1).max(800);
export const workerReport = z.strictObject({
  status: z.enum(['ready', 'blocked', 'question', 'result']),
  behavior: field,
  branch: field,
  worktree: field,
  commit: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
    .nullable(),
  tests: field,
  evidence: field,
  dependencies: field,
  blockers: field,
});
const ref = {
  task: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/),
  revision: z.int().positive().max(1000000),
};
export const creationRole = z.enum(['worker', 'integration']);
export const profileRef = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const cursor = z.int().nonnegative().optional();
const instruction = z.string().trim().min(1).max(12000);
export const creationProfile = profileSchema
  .omit({ cwd: true })
  .extend({
    role: creationRole,
    root: z.string().min(1).max(4000),
    autoBase: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
    bypass: z.literal(false),
  })
  .strict();
export const agentCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('probe') }),
  z.strictObject({
    op: z.literal('resolve-question'),
    decision: decisionRef,
    answers: decisionAnswers,
  }),
  z.strictObject({ op: z.literal('escalate-question'), decision: decisionRef }),
  z
    .strictObject({
      op: z.literal('dot-result'),
      key: profileRef,
      status: z.enum(['delegated', 'blocked', 'question', 'completed', 'failed']),
      text: field,
      task: ref.task.optional(),
      revision: ref.revision.optional(),
    })
    .refine((v) => (v.status === 'delegated' ? !!v.task && !!v.revision : !v.task && !v.revision)),
  z.strictObject({ op: z.literal('dot-context'), key: profileRef.optional(), before: cursor }),
  z.strictObject({ op: z.literal('dot-note'), key: profileRef, text: field }),
  z.strictObject({ op: z.literal('inspect'), offset: cursor }),
  z.strictObject({ op: z.literal('reports'), before: cursor, after: cursor }),
  z.strictObject({ op: z.literal('history'), before: cursor }),
  z.strictObject({ op: z.literal('detail'), seq: z.int().positive() }),
  z.strictObject({ op: z.literal('creation'), key: profileRef }),
  z.strictObject({ op: z.literal('attempts'), key: profileRef, before: cursor }),
  z.strictObject({ op: z.literal('repair'), key: profileRef }),
  z.strictObject({ op: z.literal('compact'), key: profileRef, to: z.uuid() }),
  z.strictObject({ op: z.literal('profiles') }),
  z.strictObject({
    op: z.literal('create'),
    key: profileRef,
    role: creationRole,
    name: z.string().trim().min(1).max(100),
    cwd: z.string().min(1).max(4000),
    profile: profileRef,
    requires: z.array(z.strictObject(ref)).min(1).max(8).optional(),
    ...ref,
    text: instruction,
    reporting: z.enum(['substantial', 'routine']).optional(),
  }),
  z.strictObject({
    op: z.literal('submit'),
    requestKey: profileRef.optional(),
    requires: z.array(z.strictObject(ref)).min(1).max(8).optional(),
    reporting: z.enum(['substantial', 'routine']).optional(),
    to: z.uuid(),
    ...ref,
    text: z.string().trim().min(1).max(12000),
  }),
  z.strictObject({ op: z.literal('report'), ...ref, report: workerReport }),
  z.strictObject({
    op: z.literal('steer'),
    to: z.uuid(),
    execution: z.uuid(),
    turn: z.string().min(1).max(200),
    text: z.string().trim().min(1).max(8000),
    key: z.uuid(),
  }),
  z.strictObject({ op: z.literal('cancel'), ...ref }),
  z.strictObject({ op: z.literal('accept'), ...ref }),
]);
export type AgentCommand = z.infer<typeof agentCommand>;
export type Participant = z.infer<typeof participantSchema>;
export interface MemberInfo extends Participant {
  profile: Profile;
  helper: string;
  latestAssignment?: Pick<MessageInfo, 'task' | 'revision' | 'state' | 'accepted'>;
  latestReport?: { task: string; revision: number; status: string };
  hold?: string;
  control?: { execution: string; turn: string };
}
export interface MessageInfo {
  seq: number;
  kind: 'assignment' | 'report' | 'outcome' | 'compaction' | 'dot' | 'dot-result' | 'dot-live';
  task: string;
  revision: number;
  sender: string;
  recipient: string;
  returnTo: string;
  state: string;
  execution: string | null;
  payload: string;
  detail: string | null;
  accepted: number;
}
// Only this short operator summary travels with dashboard snapshots. Fetch briefs on demand.
export interface DotOverview {
  group: string;
  project: string;
  waitingForWriter?: string[];
  approvals: number;
  stops?: number;
  latest?: { key: string; status: string };
}
// The service authenticates the channel. Only Dot can tell whether it
// made a choice itself or relayed an explicit reply in its conversation.
export const dotRespondent = z.enum(['dot', 'user']);
export interface DecisionReceipt {
  key: string;
  decision: string;
  task: string;
  revision: number;
  role: string;
  session: string;
  via: 'coordinator' | 'dot' | 'dashboard';
  reportedRespondent: z.infer<typeof dotRespondent> | null;
  answeredAt: number;
}
export interface GroupView {
  artifacts?: { retryId: string; session: string }[];
  dot?: {
    project?: string;
    mode?: 'review' | 'direct';
    assignmentPolicy?: 'review' | 'automatic' | 'direct';
    waitingForWriter?: string[];
    permissions?: Record<string, PermissionInfo>;
    requests: { seq: number; key: string; state: string; brief: string; followUpTo?: string }[];
    backlog?: {
      items: {
        seq: number;
        key: string;
        brief: string;
        status: string;
        parent?: string;
        decision?: string;
        checkpoint?: string;
      }[];
      nextBefore: number | null;
    };
    stops?: { key: string; seq: number; execution: string; stopping: boolean; target: string }[];
    workers?: {
      role: string;
      session: string;
      permission: SessionPermission;
      task?: string;
      revision?: number;
      state: string;
      queued: number;
      eta?: string;
    }[];
    results?: { seq: number; key: string; status: string; text: string; at: number }[];
    decisionHistory?: DecisionReceipt[];
  };
  groups?: { id: string; coordinator: string; title: string }[];
  profiles?: {
    ref: string;
    role: string;
    autoBase?: string;
    root: string;
    model: string;
    sandbox: string;
    reasoningEffort?: string;
    serviceTier?: string;
  }[];
  creations?: {
    key: string;
    state: string;
    thread: string | null;
    task: string;
    revision: number;
    execution: string | null;
  }[];
  recentUsage?: {
    execution: string;
    role: string;
    mode: string | null;
    tasks: string;
    wakeups: number;
    usage: import('./execution.js').ExecutionRecord['usage'];
  }[];
  supportsMemberAddition?: boolean;
  coordinatorWorkspace?: string | null;
  workspaceGuest?: { execution: string; thread?: string; hold?: string } | null;
  group: string | null;
  coordinator: string | null;
  machine: string;
  collector: string;
  service: string;
  paused: boolean;
  issue?: string;
  participants: MemberInfo[];
  messages: MessageInfo[];
}
export type DotReview = Pick<GroupView, 'group' | 'paused' | 'dot'> & {
  coordinatorFolder?: string;
  coordinatorAccess?: SessionPermission;
};
export function shellWord(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
export function coordinatorSetup(view: GroupView) {
  const coordinator = view.participants.find((p) => p.role === 'coordinator');
  if (!coordinator) return '';
  return [
    'You coordinate planning and acceptance for this group. Dispatch only work authorized by the user.',
    JSON.stringify(
      {
        service: view.service,
        machine: view.machine,
        collector: view.collector,
        group: view.group,
        coordinator: coordinator.thread,
        participants: view.participants.map(({ role, thread, profile }) => ({
          role,
          thread,
          cwd: profile.cwd,
        })),
      },
      null,
      2,
    ),
    'coord=' + shellWord(coordinator.helper),
    '"$coord" inspect',
    ...(view.profiles
      ? [
          'Create-and-assign uses prepared absolute directories under approved profile roots, or @new with an explicitly approved autoBase. One managed writer per Git worktree. Use a stable creation key and "creation KEY" for status.',
          'Approved profiles: ' + JSON.stringify(view.profiles ?? []),
          ...(view.dot?.project
            ? [
                'Dot project ' +
                  view.dot.project +
                  '. Use dot-result KEY delegated TASK REVISION or dot-result KEY completed|blocked|question|failed with a concise shareable note on stdin.',
              ]
            : []),
          'Contract v2: report TASK REVISION reads JSON on stdin: status (ready/result/question/blocked), behavior, branch, worktree, commit (full SHA or null), tests, evidence, dependencies, blockers. Keep values short. A records acceptance.',
          'Use help on first use, a contract change or an error. Use compact THREAD KEY only at a task boundary; Codex manages automatic compaction.',
        ]
      : [
          'Update the local service for create-and-assign and explicit compaction. Use the installed helper help for its current contract.',
        ]),
    'When delegating native work, request a standalone Time remaining: ... line in ordinary progress updates when the worker can give an estimate.',
    'Commands and worker reporting contract: ' + shellWord(coordinator.helper) + ' help',
    'Operator guide: ' + view.service + '/coordination.md',
  ].join('\n');
}
