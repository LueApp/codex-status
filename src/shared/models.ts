import { z } from 'zod';

export const modelIdSchema = z
  .string()
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
export const effortSchema = z
  .string()
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/);
// The installed CLI's config enum; catalog-provided choices take precedence.
export const fallbackEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
export const serviceTierSchema = z.enum(['fast', 'default']);
export const usedSettingsSchema = z.object({
  model: z.string().max(200).nullable(),
  reasoningEffort: z.string().max(32).nullable(),
  serviceTier: z.string().max(32).nullable().optional(),
  source: z.enum(['app-server', 'session-metadata']),
  at: z.string().datetime().nullable(),
  workingDirectory: z.string().max(4000).nullable().optional(),
});
export type UsedSettings = z.infer<typeof usedSettingsSchema>;
export const runSettingsSchema = z.object({
  requestedModel: z.string().max(200).nullable(),
  requestedReasoningEffort: z.string().max(32).nullable(),
  requestedServiceTier: serviceTierSchema.nullable().optional(),
  observed: usedSettingsSchema.nullable(),
});
export type RunSettings = z.infer<typeof runSettingsSchema>;
export interface ModelOption {
  model: string;
  displayName: string;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: string[];
}
export interface ModelOptions {
  models: ModelOption[];
  configured: { model: string | null; reasoningEffort: string | null; serviceTier?: string | null };
  saved: UsedSettings | null;
  warning: string | null;
}
