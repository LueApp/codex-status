import { z } from 'zod';

const claim = z.strictObject({
  text: z.string().min(1).max(600),
  events: z.array(z.int().positive()).min(1).max(4),
});
export const handoffSchema = z.strictObject({
  title: claim,
  outcome: claim,
  changes: z.array(claim).max(5),
  checks: z.array(claim).max(5),
  nextAction: z.array(claim).max(1),
});
export interface RunEvidence {
  seq: number;
  at: string;
  kind: string;
  excerpt: string;
}
export type SummaryState =
  | { status: 'idle' | 'generating' }
  | { status: 'failed'; message: string }
  | {
      status: 'ready';
      handoff: z.infer<typeof handoffSchema>;
      evidence: RunEvidence[];
      partial: boolean;
    };
