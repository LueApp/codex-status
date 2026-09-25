import { z } from 'zod';

export const ATTACHMENT_LIMIT = 4 * 1024 * 1024;
export const ATTACHMENT_COUNT = 8;
export const EXECUTION_BODY_LIMIT = 6 * 1024 * 1024;
export const attachmentPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      path
        .split('/')
        .every(
          (part) =>
            part.length > 0 &&
            part.length <= 180 &&
            part !== '.' &&
            part !== '..' &&
            !/[\\\x00-\x1f:*?"<>|]/.test(part),
        ),
    'Invalid attachment relative path',
  );
export const attachmentSchema = z.object({
  name: z.string().min(1).max(255),
  relativePath: attachmentPathSchema.optional(),
  type: z.string().max(120),
  data: z
    .string()
    .max(Math.ceil(ATTACHMENT_LIMIT / 3) * 4)
    .refine(
      (data) => data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data),
      'Invalid base64',
    ),
});
export type Attachment = z.infer<typeof attachmentSchema>;
export function attachmentBytes(data: string) {
  return (data.length * 3) / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}
export const attachmentsSchema = z
  .array(attachmentSchema)
  .max(ATTACHMENT_COUNT)
  .refine(
    (items) =>
      items.reduce((size, item) => size + attachmentBytes(item.data), 0) <= ATTACHMENT_LIMIT,
    'Attachments must total 4 MiB or less',
  );
export function isImageAttachment(item: Pick<Attachment, 'type'>) {
  return /^image\/(png|jpeg|webp|gif)$/.test(item.type);
}
