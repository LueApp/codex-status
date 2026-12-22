import { z } from 'zod';
import { usedSettingsSchema } from './models.js';

const metricCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const sessionMetricsSchema = z.object({
  usage: z
    .object({
      totalTokens: metricCount.nullable(),
      inputTokens: metricCount.nullable(),
      cachedInputTokens: metricCount.nullable(),
      outputTokens: metricCount.nullable(),
      reasoningOutputTokens: metricCount.nullable(),
    })
    .nullable(),
  contextWindowTokens: metricCount.positive().nullable(),
  fileSizeBytes: metricCount.nullable(),
  recordedAt: z.string().datetime().nullable(),
});
export type SessionMetrics = z.infer<typeof sessionMetricsSchema>;

export const sessionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/);
export const workerActivitySchema = z.object({
  state: z.enum([
    'running',
    'waitingForInput',
    'waitingForApproval',
    'completed',
    'failed',
    'interrupted',
    'open',
    'noTurn',
    'unknown',
  ]),
  checkedAt: z.string().datetime(),
  turnId: sessionIdSchema.optional(),
  endedAt: z.string().datetime().optional(),
  estimate: z
    .object({ text: z.string().max(240), reportedAt: z.string().datetime().nullable() })
    .optional(),
});
export type WorkerActivity = z.infer<typeof workerActivitySchema>;

export const sessionSchema = z.object({
  id: sessionIdSchema,
  title: z.string().max(500),
  // Missing on older scans and when the dashboard derived the title from a prompt.
  titleSource: z.literal('native').optional(),
  preview: z.string().max(1000),
  project: z.string().max(500),
  cwd: z.string().max(4000).nullable().optional(),
  machine: z.string().max(500),
  source: z.string().max(100),
  subagent: z
    .object({
      parentThreadId: sessionIdSchema,
      activity: workerActivitySchema.optional(),
      nickname: z.string().max(500).optional(),
      path: z.string().max(500).optional(),
    })
    .optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archived: z.boolean(),
  modelSettings: usedSettingsSchema.nullable().optional(),
  metrics: sessionMetricsSchema.nullable().optional(),
});
export type SavedSession = z.infer<typeof sessionSchema>;
export interface SessionRow extends SavedSession {
  collectorId: string;
  syncedAt: string;
  monitoredTaskId: string | null;
}
export const historyCursorSchema = z.object({
  turn: z.number().int().min(0).max(1000000),
  item: z.number().int().min(0).max(1000000),
  turnId: z.string().max(200).optional(),
  itemId: z.string().max(500).optional(),
});
export const historyEntrySchema = z.object({
  id: z.string().max(500),
  turnId: z.string().max(200),
  kind: z.enum(['user', 'assistant', 'command', 'files', 'plan', 'notice', 'error']),
  text: z.string().max(8000),
  output: z.string().max(8000).optional(),
  at: z.string().datetime().nullable(),
  status: z.string().max(100).optional(),
  truncated: z.boolean(),
});
export const historyPageSchema = z.object({
  entries: z.array(historyEntrySchema).max(40),
  requests: z
    .array(
      z.object({
        turnId: z.string().max(200),
        text: z.string().max(8000),
        truncated: z.boolean(),
      }),
    )
    .max(40)
    .optional(),
  nextCursor: historyCursorSchema.nullable(),
  readAt: z.string().datetime(),
  metrics: sessionMetricsSchema.nullable().optional(),
});
export type HistoryPage = z.infer<typeof historyPageSchema>;
export type HistoryCursor = z.infer<typeof historyCursorSchema>;
export const historyJobSchema = z.object({
  id: z.string().uuid(),
  sessionId: sessionIdSchema,
  cursor: historyCursorSchema,
});
export type HistoryJob = z.infer<typeof historyJobSchema>;
