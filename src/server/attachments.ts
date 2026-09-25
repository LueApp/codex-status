import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { attachmentPathSchema, isImageAttachment, type Attachment } from '../shared/attachments.js';

// Retain inputs beside the spool so resumed sessions can still read their files.
export function saveAttachments(spoolPath: string, items: Attachment[] = []) {
  if (!items.length) return { files: [], images: [] };
  const root = resolve(`${spoolPath}.attachments`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(root, 'run-'));
  try {
    const files = items.map((item, index) => {
      const name = item.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
      const path = item.relativePath
        ? join(directory, 'folders', attachmentPathSchema.parse(item.relativePath))
        : join(directory, `${index + 1}-${name}`);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, Buffer.from(item.data, 'base64'), { mode: 0o600, flag: 'wx' });
      return { name: item.relativePath ?? item.name, path };
    });
    return {
      files,
      images: files.filter((_, index) => isImageAttachment(items[index])).map((file) => file.path),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
