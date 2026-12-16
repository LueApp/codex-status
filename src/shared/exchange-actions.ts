import { z } from 'zod';
import { sessionIdSchema } from './sessions.js';

const selection = z.object({
  collectorId: z.string().min(1).max(200),
  sessionId: z.string().uuid(),
  turnId: sessionIdSchema,
});
export const exchangeRequest = z.discriminatedUnion('action', [
  selection.extend({ action: z.literal('preview') }).strict(),
  selection
    .extend({
      action: z.enum(['revert', 'fork', 'forkBefore']),
      id: z.string().uuid(),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      stopExecution: z.string().uuid().optional(),
    })
    .strict(),
]);
export type ExchangeRequest = z.infer<typeof exchangeRequest>;
export type ExchangeChange = Exclude<ExchangeRequest, { action: 'preview' }>;
export interface ExchangePreview {
  revision: string;
  count: number;
  draft: string;
  shortened: boolean;
  reattach: boolean;
  liveInput: boolean;
  stopExecution?: string;
  revertIssue?: string;
  canForkBefore: boolean;
  canForkThrough: boolean;
}
export interface ExchangeResult {
  sessionId: string;
  title: string;
  cwd?: string;
}
