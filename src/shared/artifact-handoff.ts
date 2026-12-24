import { z } from 'zod';
import { permissionTarget, profileRef } from './coordination.js';
import { uploadFileSchema } from './uploads.js';

const reviewedSource = z.strictObject({
  kind: z.literal('reviewed-report'),
  taskId: z.uuid(),
  reportId: z.uuid(),
  reportSeq: z.int().positive(),
  reviewId: z.uuid(),
  reviewSeq: z.int().positive(),
  sourceRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
});
const worker = { session: permissionTarget.session, version: permissionTarget.version };
const opaque = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/)
  .refine((id) => !/^(latest|current|head|mutable)$/i.test(id));
export const attachmentReceipt = z.strictObject({
  artifactId: opaque.max(96),
  fileId: opaque,
  version: z.int().nonnegative(),
  name: uploadFileSchema.shape.path.refine(
    (name) =>
      name.trim() === name && !name.includes('/') && !/[\x7f\u202a-\u202e\u2066-\u2069]/.test(name),
  ),
  size: uploadFileSchema.shape.size,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const selectedSource = z.strictObject({
  kind: z.literal('selected-attachment'),
  messageId: opaque,
  attachmentId: opaque,
  receipt: attachmentReceipt,
});
const retry = z.strictObject({ project: profileRef, retryId: z.uuid().toLowerCase() });
// Deliberately outside dotInput. Only the local operator may decide.
const review = retry.extend({ group: z.uuid() });
export const attachmentDecision = z.discriminatedUnion('action', [
  review.extend({ action: z.literal('inspect') }),
  review.extend({
    action: z.enum(['approve', 'reject', 'revoke']),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type AttachmentDecision = z.infer<typeof attachmentDecision>;
const request = retry.extend({
  ...worker,
  source: z.discriminatedUnion('kind', [reviewedSource, selectedSource]),
});
export const artifactArgs = {
  propose_attachment_handoff: request,
  begin_artifact_handoff: request,
  finalize_artifact_handoff: retry,
  get_artifact_handoff_status: retry,
};
export const artifactInput = z.discriminatedUnion('op', [
  request.extend({ op: z.literal('propose_attachment_handoff') }),
  request.extend({ op: z.literal('begin_artifact_handoff') }),
  retry.extend({ op: z.literal('finalize_artifact_handoff') }),
  retry.extend({ op: z.literal('get_artifact_handoff_status') }),
]);
export type ArtifactInput = z.infer<typeof artifactInput>;
export type ArtifactRequest = z.infer<typeof request>;
export type Receipt = z.infer<typeof attachmentReceipt> & { sourceRevision?: string };
export type ArtifactReview = ArtifactRequest & {
  group: string;
  grantId: string;
  machine: string;
  collectorId: string;
  workspaceId: string;
  workspace: string;
  expiresAt: string;
  receipt: Receipt;
  fingerprint: string;
  state: 'pending' | 'approved' | 'rejected' | 'revoked';
};
