import type { DotOverview, Participant } from './coordination.js';
import type { ReportTiming } from './time-remaining.js';
import { messageQuestionSchema, type MessageQuestion, type QuestionControl } from './questions.js';
import { z } from 'zod';
import { runSettingsSchema, type RunSettings } from './models.js';
import { extractNextCheckpointIn, extractTimeRemaining } from './time-remaining.js';

const short = z.string().max(500);
const message = z.string().max(8000);
export const milestoneSchema = z.object({ text: short, completed: z.boolean() });
export const eventDataSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('created'),
    title: short,
    objective: message,
    project: short,
    machine: short,
    demo: z.boolean().default(false),
    progressRequested: z.boolean().optional(),
    workingDirectory: z.string().max(4000).optional(),
    codexVersion: z.string().max(100).optional(),
  }),
  z.object({ kind: z.literal('thread'), threadId: short }),
  z.object({
    kind: z.literal('started'),
    turnId: z.string().max(200).optional(),
    request: message.optional(),
    progressRequested: z.boolean().optional(),
    workingDirectory: z.string().max(4000).optional(),
    project: short.optional(),
    codexVersion: z.string().max(100).optional(),
  }),
  z.object({
    kind: z.literal('progress'),
    messageQuestion: messageQuestionSchema.optional(),
    text: message,
    timeRemaining: z.string().max(240).optional(),
    nextCheckpointIn: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal('plan'),
    milestones: z.array(milestoneSchema).max(50),
    source: z.enum(['native', 'message']).optional(),
  }),
  z.object({ kind: z.literal('settings'), settings: runSettingsSchema }),
  z.object({
    kind: z.literal('command'),
    itemId: short,
    command: z.string().max(4000),
    output: z.string().max(8000),
    truncated: z.boolean(),
    status: short,
    exitCode: z.number().int().nullable(),
  }),
  z.object({
    kind: z.literal('files'),
    changes: z.array(z.object({ path: short, kind: short })).max(100),
    status: short,
  }),
  z.object({ kind: z.literal('input'), text: message }),
  z.object({ kind: z.literal('user-message'), text: message }),
  z.object({ kind: z.literal('turn-ended'), failed: z.boolean(), message: message.optional() }),
  z.object({
    kind: z.literal('run-ended'),
    exitCode: z.number().int().nullable(),
    interrupted: z.boolean(),
    stopped: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('error'), text: message }),
  z.object({
    kind: z.literal('notice'),
    text: message,
    attention: z.literal(true).optional(),
    answeredItemId: short.optional(),
    retryTurnId: z.string().max(200).optional(),
  }),
  z.object({ kind: z.literal('review'), action: z.enum(['done', 'reopen']) }),
  z.object({
    kind: z.literal('report'),
    status: z.enum(['running', 'needs_input', 'completed']).optional(),
    stage: short.optional(),
    text: message,
    validation: message.optional(),
  }),
]);
export const eventSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  at: z.string().datetime(),
  data: eventDataSchema,
});
export type EventData = z.infer<typeof eventDataSchema>;
export type TaskEvent = z.infer<typeof eventSchema>;
export type Status =
  | 'running'
  | 'needs_input'
  | 'review'
  | 'waiting_for_workers'
  | 'worker_update_queued'
  | 'failed'
  | 'interrupted'
  | 'stopped'
  | 'completed';
export function isCoordinationWait(status: Status) {
  return status === 'waiting_for_workers' || status === 'worker_update_queued';
}
export interface Task {
  historyRevision?: string;
  coordination?: { group: string; coordinator: string; role: Participant['role'] };
  reportTiming?: ReportTiming;
  questionControl?: QuestionControl;
  replyQuestion?: MessageQuestion;
  stopControl?: { id: string; stopping: boolean };
  steerControl?: { id: string; available: boolean };
  id: string;
  collectorId: string;
  title: string;
  objective: string;
  project: string;
  workingDirectory?: string;
  codexVersion?: string;
  machine: string;
  demo: boolean;
  status: Status;
  stage: string;
  latestProgress: string | null;
  timeRemaining?: string | null;
  timeRemainingAt?: string | null;
  nextCheckpointIn?: string | null;
  nextCheckpointAt?: string | null;
  milestones: z.infer<typeof milestoneSchema>[] | null;
  planSource?: 'native' | 'message' | null;
  progressRequested?: boolean;
  modelSettings?: RunSettings;
  input: string | null;
  startedAt: string;
  runStartedAt?: string;
  attentionAt?: string;
  activityAt: string;
  endedAt: string | null;
  threadId: string | null;
  sessionTokenMeasuredAt?: string | null;
  sessionTokenUsage?: number | null;
  outcome: string | null;
  validation: string | null;
  lastSeq: number;
  missingEvents: number;
}
export function hasActiveExecution(task: Pick<Task, 'status' | 'endedAt'>) {
  return task.endedAt === null && (task.status === 'running' || task.status === 'needs_input');
}
export interface Collector {
  id: string;
  machine: string;
  lastHeartbeat: string | null;
  queued: number;
  dropped: number;
  held?: number;
}
export interface Snapshot {
  dot?: DotOverview;
  taskToken?: string;
  tasks: Task[];
  collectors: Collector[];
  now: string;
  revision: number;
  heartbeatTimeoutMs: number;
  tasksTruncated: boolean;
}
export type SnapshotUpdate = Snapshot | (Omit<Snapshot, 'tasks'> & { taskToken: string });
export function snapshotPath(previous?: Snapshot) {
  return previous?.taskToken
    ? '/api/snapshot?tasksSince=' + encodeURIComponent(previous.taskToken)
    : '/api/snapshot';
}
export function mergeSnapshot(update: SnapshotUpdate, previous?: Snapshot): Snapshot {
  if ('tasks' in update) return update;
  if (!previous || !update.taskToken || previous.taskToken !== update.taskToken)
    throw new Error('Dashboard snapshot changed. Refresh again.');
  return { ...update, tasks: previous.tasks };
}
export function connection(
  collector: Collector | undefined,
  now: number,
  timeout: number,
): 'connected' | 'offline' | 'unknown' {
  if (!collector?.lastHeartbeat) return 'unknown';
  return now - Date.parse(collector.lastHeartbeat) <= timeout ? 'connected' : 'offline';
}
export function attention(
  task: Task,
  collector: Collector | undefined,
  now: number,
  timeout: number,
) {
  return (
    !!task.questionControl ||
    ['needs_input', 'review', 'failed', 'interrupted'].includes(task.status) ||
    (task.status === 'running' && connection(collector, now, timeout) !== 'connected')
  );
}
// Older service snapshots only identify run boundaries.
export function latestAttentionAt(task: Task) {
  return task.attentionAt ?? task.endedAt ?? task.runStartedAt ?? task.startedAt;
}
export function compareTaskAttention(a: Task, b: Task) {
  return (
    Date.parse(latestAttentionAt(b)) - Date.parse(latestAttentionAt(a)) || a.id.localeCompare(b.id)
  );
}
function isAttentionAction(data: EventData) {
  switch (data.kind) {
    case 'started':
    case 'user-message':
    case 'input':
    case 'turn-ended':
    case 'review':
      return true;
    case 'notice':
      return data.attention === true;
    case 'report':
      return data.status === 'needs_input' || data.status === 'completed';
    default:
      return false;
  }
}
export function reduceTask(task: Task | null, event: TaskEvent, collectorId: string): Task {
  const d = event.data;
  if (!task) {
    if (d.kind !== 'created') throw new Error('Task creation must arrive first');
    return {
      id: event.taskId,
      collectorId,
      title: d.title,
      objective: d.objective,
      project: d.project,
      workingDirectory: d.workingDirectory,
      codexVersion: d.codexVersion,
      machine: d.machine,
      demo: d.demo,
      status: 'running',
      stage: d.progressRequested ? 'Starting Codex · plan requested' : 'Starting Codex',
      latestProgress: null,
      timeRemaining: null,
      timeRemainingAt: null,
      nextCheckpointIn: null,
      nextCheckpointAt: null,
      milestones: null,
      progressRequested: d.progressRequested,
      input: null,
      startedAt: event.at,
      runStartedAt: event.at,
      attentionAt: new Date(event.at).toISOString(),
      activityAt: event.at,
      endedAt: null,
      threadId: null,
      outcome: null,
      validation: null,
      lastSeq: event.seq,
      missingEvents: Math.max(0, event.seq - 1),
    };
  }
  if (event.seq <= task.lastSeq) return task;
  const t = {
    ...task,
    lastSeq: event.seq,
    activityAt: event.at,
    missingEvents: task.missingEvents + Math.max(0, event.seq - task.lastSeq - 1),
  };
  switch (d.kind) {
    case 'review':
      delete t.replyQuestion;
      t.status = d.action === 'done' ? 'completed' : 'review';
      t.stage = d.action === 'done' ? 'Marked done in dashboard' : 'Reopened for review';
      t.input = null;
      // A user's review is not fresh Codex activity or additional execution time.
      t.activityAt = task.activityAt;
      break;
    case 'settings':
      t.modelSettings = d.settings;
      break;
    case 'thread':
      t.threadId = d.threadId;
      break;
    case 'started':
      delete t.replyQuestion;
      t.runStartedAt = event.at;
      if (d.codexVersion !== undefined) t.codexVersion = d.codexVersion;
      if (d.workingDirectory !== undefined) t.workingDirectory = d.workingDirectory;
      if (d.project !== undefined) t.project = d.project;
      t.status = 'running';
      t.progressRequested = d.progressRequested ?? t.progressRequested;
      t.stage = t.progressRequested ? 'Working · waiting for Codex’s plan' : 'Working';
      // A follow-up must not show the previous run's completed plan or validation
      // as evidence for the new request. Those remain in the persisted timeline.
      t.milestones = null;
      t.planSource = null;
      t.latestProgress = null;
      t.timeRemaining = null;
      t.timeRemainingAt = null;
      t.nextCheckpointIn = null;
      t.nextCheckpointAt = null;
      t.outcome = null;
      t.validation = null;
      t.input = null;
      t.endedAt = null;
      break;
    case 'notice':
      if (d.answeredItemId && d.answeredItemId === t.replyQuestion?.itemId) delete t.replyQuestion;
      break;
    case 'progress':
      if (d.messageQuestion) t.replyQuestion = d.messageQuestion;
      t.latestProgress = d.text;
      t.outcome = d.text;
      t.timeRemaining = d.timeRemaining ?? extractTimeRemaining(d.text);
      t.timeRemainingAt = t.timeRemaining ? event.at : null;
      t.nextCheckpointIn = d.nextCheckpointIn ?? extractNextCheckpointIn(d.text);
      t.nextCheckpointAt = t.nextCheckpointIn ? event.at : null;
      break;
    case 'plan':
      t.milestones = d.milestones;
      t.planSource = d.source ?? 'native';
      t.stage = d.milestones.some((m) => !m.completed)
        ? `Next milestone: ${d.milestones.find((m) => !m.completed)!.text}`
        : 'Reported milestones complete';
      break;
    case 'input':
      t.status = 'needs_input';
      t.input = d.text;
      t.stage = 'Input requested';
      break;
    case 'turn-ended':
      t.status = d.failed ? 'failed' : 'review';
      t.stage = d.failed ? 'Turn failed' : 'Turn ended · review outcome';
      t.endedAt = event.at;
      if (d.message) t.outcome = d.message;
      break;
    case 'run-ended':
      t.endedAt = event.at;
      if (d.stopped) {
        t.status = 'stopped';
        t.stage = 'Stopped by user';
        t.input = null;
      } else if (d.interrupted) {
        t.status = 'interrupted';
        t.stage = 'Launcher interrupted';
      } else if (d.exitCode !== 0) {
        t.status = 'failed';
        t.stage = 'Codex process failed';
      } else if (t.status === 'running') {
        t.status = 'review';
        t.stage = 'Run ended · review outcome';
      }
      break;
    case 'report':
      t.latestProgress = d.text;
      if (d.validation) t.validation = d.validation;
      if (d.status) {
        t.status = d.status;
        t.input = d.status === 'needs_input' ? d.text : null;
      }
      if (d.status === 'completed') {
        t.outcome = d.text;
        t.endedAt = event.at;
        t.stage = 'Completion reported locally';
      }
      if (d.status === 'running') {
        t.endedAt = null;
        t.stage = 'Working';
      }
      if (d.stage) t.stage = d.stage;
      break;
  }
  // Process cleanup after a turn ending can update endedAt without creating another outcome.
  if (
    isAttentionAction(d) ||
    (d.kind === 'run-ended' && (!task.endedAt || t.status !== task.status))
  ) {
    t.attentionAt = new Date(
      Math.max(Date.parse(latestAttentionAt(task)), Date.parse(event.at)),
    ).toISOString();
  }
  return t;
}
