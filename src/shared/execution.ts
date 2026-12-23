import { z } from 'zod';
import type { TaskEvent } from './events.js';
import { userPrompt } from './titles.js';
import { modelIdSchema, effortSchema, serviceTierSchema } from './models.js';
import { attachmentsSchema } from './attachments.js';
export const runSettingsSchema = z.object({
  bypass: z.boolean(),
  skipGitRepoCheck: z.boolean(),
  sandbox: z.enum(['read-only', 'workspace-write']),
  serviceTier: serviceTierSchema.optional(),
});
export type RunSettings = z.infer<typeof runSettingsSchema>;
export const executionSchema = z
  .object({
    id: z.string().uuid(),
    mode: z.enum(['new', 'resume']),
    workspaceHandoff: z.uuid().optional(),
    sessionId: z.string().uuid().optional(),
    prompt: z
      .string()
      .min(1)
      .max(64000)
      .refine((v) => v.trim().length > 0),
    cwd: z.string().max(4000).optional(),
    attachments: attachmentsSchema.optional(),
    uploadIds: z
      .array(z.string().uuid())
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    title: z.string().max(500).optional(),
    objective: z.string().max(8000).optional(),
    model: modelIdSchema.optional(),
    reasoningEffort: effortSchema.optional(),
    serviceTier: serviceTierSchema.optional(),
    bypass: z.boolean().default(false),
    skipGitRepoCheck: z.boolean().optional(),
    sandbox: z.enum(['read-only', 'workspace-write']).default('workspace-write'),
  })
  .refine(
    (v) =>
      !v.workspaceHandoff || (v.mode === 'new' && (v.bypass || v.sandbox === 'workspace-write')),
    {
      message: 'Only a new writable session can take a workspace handoff.',
    },
  )
  .refine((v) => (v.mode === 'new' ? !!v.cwd && !v.sessionId : !!v.sessionId), {
    message: 'New tasks require a directory. Only a resume accepts a native session ID.',
  });
export type ExecutionRequest = z.infer<typeof executionSchema>;
export const tierBlockers = {
  'standard-tier-unavailable': 'The CLI lacks a one-turn Standard override.',
  'standard-disabled': 'Local ChatGPT use is disabled by provider policy.',
  'standard-policy-unavailable': 'Cannot verify the Standard provider or policy.',
  'standard-usage-denied': 'The provider does not allow ordinary usage.',
  'standard-usage-unverified': 'Ordinary usage or spend-control status is unavailable.',
  'standard-spend-blocked': 'The provider reports a reached spending control.',
  'standard-limit-reached': 'The provider reports a usage limit.',
  'fast-consent-invalid':
    'Fast requires scoped user intent and a current expiry within ten minutes. Leave thread settings unchanged.',
  'fast-identity-unverified': 'The signed-in provider identity is missing or changed.',
  'fast-policy-unavailable': 'Could not verify the provider and effective Fast configuration.',
  'fast-disabled': 'Fast or local use is disabled by the effective provider or account policy.',
  'fast-spend-blocked': 'A provider spending control blocks this request.',
  'fast-limit-reached': 'The provider reports a usage limit. Do not retry at another tier.',
  'fast-tier-unavailable': 'No supported one-turn priority tier for this model.',
} as const;
export const tierRefusal = z.enum(['request-rejected', 'access-denied', 'limit-reached']);
export type TierRefusal = z.infer<typeof tierRefusal>;
export type TierBlocker = keyof typeof tierBlockers;
export const launchBlocker = z.enum([
  ...(Object.keys(tierBlockers) as TierBlocker[]),
  'nonstandard-inherited-speed',
  'selection-unverified',
  'fast-unverified',
  'model-unverified',
  'permissions-unverified',
  'session-unverified',
  'native-startup-failed',
  'thread-active',
]);
export type LaunchBlocker = z.infer<typeof launchBlocker>;
export interface ExecutionRecord {
  id: string;
  standaloneDot?: true;
  // Absent before the first standalone question. No prompt or answer is stored.
  unconfirmedQuestions?: number;
  mode: string;
  status: 'starting' | 'running' | 'ended' | 'failed' | 'unknown' | 'stopped';
  taskId: string | null;
  createdAt: string;
  exitCode: number | null;
  error?: string | null;
  turnStarted?: boolean;
  completionObserved?: boolean;
  turnMetrics?: {
    // Non-authorizing audit label only. No consent or expiry in saved settings.
    fastRefusal?: TierRefusal;
    standardRefusal?: TierRefusal;
    fastAccepted?: true;
    billingPolicy?:
      | 'metered-authorized'
      | 'existing-credits-only'
      | 'included-only'
      | 'inherited'
      | 'ordinary-standard';
    requested: {
      model?: string;
      reasoningEffort?: string;
      serviceTier?: string;
      workload?: string;
    };
    submitted?: { model?: string; reasoningEffort?: string; serviceTier?: string };
    thread?: { model?: string; reasoningEffort?: string; serviceTier?: string };
    rerouted?: { from: string | null; to: string | null };
    withheld?: true;
    blocker?: LaunchBlocker;
    serviceTierForTurn?: 'priority' | 'default';
    runMs?: number;
  };
  usage?: {
    counters: NonNullable<import('./sessions.js').SessionMetrics['usage']>;
    measuredAt: string;
  };
  coordination?: {
    role: string;
    group: string;
    reporting: string;
    dotPermission?: number;
    sequences: number[];
  };
  stopRequested?: boolean;
  sessionId?: string;
  runSettings?: RunSettings;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
}
export interface RetryDraft {
  prompt: string;
  promptChanged: boolean;
  uploads: import('./uploads.js').UploadedTransfer[];
  reattachFiles: boolean;
}
export function matchesRetryAttempt(
  record: ExecutionRecord | undefined,
  hasSavedDraft: boolean,
  previousEnd: string,
  endedAt: string | null,
): record is ExecutionRecord {
  return (
    !!record &&
    !record.coordination &&
    !!endedAt &&
    record.createdAt >= previousEnd &&
    record.createdAt <= endedAt &&
    (record.status === 'failed' || (record.status === 'unknown' && hasSavedDraft))
  );
}
// A monitored task can be reused by several launches. Only use evidence from
// the latest attempt, including when it failed before the native turn started.
export function retryContext(events: TaskEvent[], endedAt: string) {
  let request = '',
    error = '',
    previousEnd = '';
  let sawStart = false,
    sawEnd = false;
  for (const { data, at } of events) {
    if (data.kind === 'run-ended') {
      if (sawEnd || at !== endedAt || sawStart) {
        previousEnd = at;
        break;
      }
      sawEnd = true;
    }
    if (data.kind === 'error' && !error && !sawStart) error = data.text;
    if (data.kind === 'started' && !sawStart) {
      request = userPrompt(data.request ?? '');
      sawStart = true;
    }
  }
  return { request, error, previousEnd };
}
export function isGitRepositoryError(text: string) {
  return /not inside a trusted directory/i.test(text) && /--skip-git-repo-check/.test(text);
}
