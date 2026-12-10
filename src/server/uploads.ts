import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { Store } from './store.js';
import {
  uploadCreateSchema,
  uploadChunkSchema,
  UPLOAD_CHUNK,
  type UploadCreate,
  type UploadedTransfer,
} from '../shared/uploads.js';
import { ATTACHMENT_LIMIT, isImageAttachment } from '../shared/attachments.js';

export class UploadError extends Error {}
interface UploadRecord extends UploadCreate {
  ready: boolean;
  used: boolean;
  updatedAt: number;
}
const TTL = 24 * 60 * 60 * 1000;

export class Uploads {
  private root: string;
  constructor(
    private store: Store,
    spoolPath: string,
  ) {
    this.root = resolve(`${spoolPath}.attachments`, 'transfers');
    store.db.exec('CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, json TEXT NOT NULL)');
  }
  private path(id: string) {
    return join(this.root, z.string().uuid().parse(id));
  }
  private save(record: UploadRecord) {
    this.store.db
      .prepare('INSERT OR REPLACE INTO uploads VALUES (?,?)')
      .run(record.id, JSON.stringify(record));
  }
  private get(id: string): UploadRecord {
    z.string().uuid().parse(id);
    const row = this.store.db.prepare('SELECT json FROM uploads WHERE id=?').get(id);
    if (!row) throw new UploadError('Upload not found. Select the files again.');
    const record = JSON.parse(row.json as string) as UploadRecord;
    if (!record.used && record.updatedAt < Date.now() - TTL)
      throw new UploadError('Upload expired. Select the files again.');
    return record;
  }
  prune() {
    const rows = this.store.db
      .prepare(
        "SELECT id FROM uploads WHERE json_extract(json,'$.used')=0 AND json_extract(json,'$.updatedAt')<?",
      )
      .all(Date.now() - TTL);
    for (const row of rows) this.remove(row.id as string);
  }
  private remove(id: string) {
    rmSync(this.path(id), { recursive: true, force: true });
    this.store.db.prepare('DELETE FROM uploads WHERE id=?').run(id);
  }
  create(input: UploadCreate) {
    input = uploadCreateSchema.parse(input);
    this.prune();
    const existing = this.store.db.prepare('SELECT json FROM uploads WHERE id=?').get(input.id);
    if (existing) {
      const record = this.get(input.id);
      if (JSON.stringify(record.files) !== JSON.stringify(input.files))
        throw new UploadError('Upload ID conflict');
      return {
        id: input.id,
        offsets: input.files.map((file) => statSync(join(this.path(input.id), file.path)).size),
      };
    }
    const active = this.store.db
      .prepare("SELECT count(*) AS n FROM uploads WHERE json_extract(json,'$.used')=0")
      .get()!;
    if (Number(active.n) >= 8)
      throw new UploadError(
        'Eight unused transfers are already stored. Remove an attachment or retry after they expire.',
      );
    const directory = this.path(input.id);
    // A directory without a database row can remain after an interrupted create.
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      for (const file of input.files) {
        const path = join(directory, file.path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        closeSync(openSync(path, 'wx', 0o600));
      }
      this.save({ ...input, ready: false, used: false, updatedAt: Date.now() });
      return { id: input.id, offsets: input.files.map(() => 0) };
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }
  chunk(id: string, input: z.infer<typeof uploadChunkSchema>) {
    input = uploadChunkSchema.parse(input);
    const record = this.get(id);
    if (record.ready) throw new UploadError('Upload is already complete');
    const file = record.files[input.index];
    const data = Buffer.from(input.data, 'base64');
    if (!file || data.length > UPLOAD_CHUNK || input.offset + data.length > file.size)
      throw new UploadError('Chunk exceeds the declared file size');
    const path = join(this.path(id), file.path);
    const size = statSync(path).size;
    if (input.offset > size) throw new UploadError('Chunk is out of order');
    const fd = openSync(path, 'r+');
    try {
      // A retry after a lost response (or partial write) must match persisted bytes.
      const overlap = Math.min(data.length, size - input.offset);
      if (overlap > 0) {
        const previous = Buffer.alloc(overlap);
        if (
          readSync(fd, previous, 0, overlap, input.offset) !== overlap ||
          !previous.equals(data.subarray(0, overlap))
        )
          throw new UploadError('Chunk retry does not match uploaded data');
      }
      let written = overlap;
      while (written < data.length) {
        const count = writeSync(fd, data, written, data.length - written, input.offset + written);
        if (!count) throw new UploadError('Could not write upload');
        written += count;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    record.updatedAt = Date.now();
    this.save(record);
    return { offset: Math.max(size, input.offset + data.length) };
  }
  finish(id: string): UploadedTransfer {
    const record = this.get(id);
    if (record.files.some((file) => statSync(join(this.path(id), file.path)).size !== file.size))
      throw new UploadError('Upload is incomplete');
    record.ready = true;
    record.updatedAt = Date.now();
    this.save(record);
    return this.transfer(record);
  }
  savedTransfer(id: string) {
    const record = this.get(id);
    if (
      !record.used ||
      record.files.some(
        (file) =>
          statSync(join(this.path(id), file.path), { throwIfNoEntry: false })?.size !== file.size,
      )
    )
      throw new UploadError('Previous upload unavailable. Select the files again.');
    return this.transfer(record);
  }
  private transfer(record: UploadRecord): UploadedTransfer {
    const path = this.path(record.id);
    return { id: record.id, path, url: pathToFileURL(path).href, files: record.files };
  }
  cancel(id: string) {
    const row = this.store.db
      .prepare('SELECT json FROM uploads WHERE id=?')
      .get(z.string().uuid().parse(id));
    if (!row) return;
    if ((JSON.parse(row.json as string) as UploadRecord).used)
      throw new UploadError('This upload is used by a task and must be retained');
    this.remove(id);
  }
  references(ids: string[]) {
    const records = ids.map((id) => this.get(id));
    if (records.some((record) => !record.ready))
      throw new UploadError('Finish uploading attachments before sending');
    const files = records.map((record) => {
      const path = this.path(record.id);
      return {
        name: `Uploaded files (${record.files.length})`,
        path,
        url: pathToFileURL(path).href,
      };
    });
    const images = records
      .flatMap((record) =>
        record.files
          .filter((file) => file.size <= ATTACHMENT_LIMIT && isImageAttachment(file))
          .map((file) => join(this.path(record.id), file.path)),
      )
      .slice(0, 8);
    for (const record of records) {
      record.used = true;
      this.save(record);
    }
    return { files, images };
  }
}
