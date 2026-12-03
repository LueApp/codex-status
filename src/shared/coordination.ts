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
  cwd: z.string().min(1).max(4000),
  model: modelIdSchema,
  reasoningEffort: effortSchema.optional(),
});
export type Profile = z.infer<typeof profileSchema>;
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
export const agentCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('inspect') }),
  z.strictObject({ op: z.literal('reports'), before: z.int().positive().optional() }),
  z.strictObject({
    op: z.literal('submit'),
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
  kind: 'assignment' | 'report' | 'outcome';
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
export interface GroupView {
  groups?: { id: string; coordinator: string; title: string }[];
  supportsMemberAddition?: boolean;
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
    'Read-only diagnostic: ' + shellWord(coordinator.helper) + ' inspect',
    'Commands and worker reporting contract: ' + shellWord(coordinator.helper) + ' help',
    'Operator guide: ' + view.service + '/coordination.md',
  ].join('\n');
}
