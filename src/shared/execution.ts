import { z } from 'zod';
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
  .refine((v) => (v.mode === 'new' ? !!v.cwd && !v.sessionId : !!v.sessionId), {
    message: 'New tasks require a directory. Only a resume accepts a native session ID.',
  });
export type ExecutionRequest = z.infer<typeof executionSchema>;
export interface ExecutionRecord {
  id: string;
  mode: string;
  status: 'starting' | 'running' | 'ended' | 'failed' | 'unknown' | 'stopped';
  taskId: string | null;
  createdAt: string;
  exitCode: number | null;
  error?: string | null;
  turnStarted?: boolean;
  completionObserved?: boolean;
  usage?: {
    counters: NonNullable<import('./sessions.js').SessionMetrics['usage']>;
    measuredAt: string;
  };
  coordination?: { role: string; group: string; reporting: string; sequences: number[] };
  stopRequested?: boolean;
  sessionId?: string;
  runSettings?: RunSettings;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
}
export function isGitRepositoryError(text: string) {
  return /not inside a trusted directory/i.test(text) && /--skip-git-repo-check/.test(text);
}
