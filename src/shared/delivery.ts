import { z } from 'zod';

// Only an authenticated ingestion response matching the current upload can
// identify a permanent conflict. All other failures remain retryable.
export const rejectionSchema = z.strictObject({
  version: z.literal(1),
  code: z.enum(['event-identity', 'task-owner', 'task-created']),
  batchId: z.uuid(),
  taskId: z.uuid(),
  eventId: z.uuid(),
  seq: z.int().positive(),
});
export type Rejection = z.infer<typeof rejectionSchema>;
export type DeliveryHold = Rejection & { retrying: boolean };
