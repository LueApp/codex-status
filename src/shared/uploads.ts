import { z } from 'zod';
import { attachmentPathSchema } from './attachments.js';

export const UPLOAD_LIMIT = 256 * 1024 * 1024;
export const UPLOAD_COUNT = 1000;
export const UPLOAD_CHUNK = 1024 * 1024;
export const UPLOAD_BODY_LIMIT = 2 * 1024 * 1024;
export const uploadFileSchema = z.object({
  path: attachmentPathSchema,
  type: z.string().max(120),
  size: z.number().int().min(0).max(UPLOAD_LIMIT),
});
export const uploadCreateSchema = z
  .object({
    id: z.string().uuid(),
    files: z.array(uploadFileSchema).min(1).max(UPLOAD_COUNT),
  })
  .superRefine(({ files }, ctx) => {
    if (files.reduce((sum, file) => sum + file.size, 0) > UPLOAD_LIMIT)
      ctx.addIssue({ code: 'custom', message: 'Transfer exceeds 256 MiB' });
    const paths = new Set(files.map((file) => file.path));
    if (
      paths.size !== files.length ||
      files.some((file) => {
        const parts = file.path.split('/');
        parts.pop();
        while (parts.length) {
          if (paths.has(parts.join('/'))) return true;
          parts.pop();
        }
        return false;
      })
    )
      ctx.addIssue({ code: 'custom', message: 'Duplicate or conflicting file paths' });
  });
export const uploadChunkSchema = z.object({
  index: z
    .number()
    .int()
    .min(0)
    .max(UPLOAD_COUNT - 1),
  offset: z.number().int().min(0).max(UPLOAD_LIMIT),
  data: z
    .string()
    .min(4)
    .max(Math.ceil(UPLOAD_CHUNK / 3) * 4)
    .refine(
      (data) => data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data),
      'Invalid base64',
    ),
});
export type UploadCreate = z.infer<typeof uploadCreateSchema>;
export interface UploadedTransfer {
  id: string;
  path: string;
  url: string;
  files: UploadCreate['files'];
}
