import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  fsyncSync,
  realpathSync,
  unlinkSync,
  rmdirSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { open, type FileHandle } from 'node:fs/promises';
import type { ArtifactReview, ArtifactInput, Receipt } from '../../shared/artifact-handoff.js';
import { containsDirectory, physicalDirectory } from '../coordination-workspace.js';

function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function openDirectory(path: string) {
  if (process.platform !== 'linux' || path === '/' || physicalDirectory(path) !== path)
    throw Error('Unsafe directory');
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const root = '/proc/self/fd/' + fd;
  try {
    if (realpathSync(root) !== path) throw Error('Directory changed');
    const stat = fstatSync(fd, { bigint: true });
    return { fd, root, stat, id: identity(stat) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function directoryId(path: string) {
  const dir = openDirectory(path);
  closeSync(dir.fd);
  return dir.id;
}

const job = z.object({
  stage: z.uuid(),
  directory: z.string().min(1),
  destination: z.uuid(),
  inode: z.string().min(1).nullable(),
  prepared: z.literal(0).or(z.literal(1)),
  done: z.literal(0).or(z.literal(1)),
  cleaned: z.literal(0).or(z.literal(1)),
});
type Job = z.infer<typeof job>;
function lookup(db: DatabaseSync, retryId: string) {
  const row = db
    .prepare('SELECT * FROM coord_dot_artifacts WHERE retry=? AND stage IS NOT NULL')
    .get(retryId);
  return row && job.parse(row);
}
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
function privateDir(path: string, expected?: string) {
  const dir = openDirectory(path);
  if (
    (dir.stat.mode & 0o7777n) !== 0o700n ||
    dir.stat.uid !== BigInt(process.getuid!()) ||
    (expected && dir.id !== expected)
  ) {
    closeSync(dir.fd);
    throw Error('Unsafe private directory');
  }
  return dir;
}
function checked(file: BigIntStats | undefined, id?: string, links = 1n) {
  if (
    !file?.isFile() ||
    file.uid !== BigInt(process.getuid!()) ||
    ![0o400n, 0o600n].includes(file.mode & 0o7777n) ||
    file.nlink !== links ||
    (id && identity(file) !== id)
  )
    throw Error('File identity changed');
  return identity(file);
}

function reserve(db: DatabaseSync, runtime: string, review: ArtifactReview) {
  const parent = privateDir(runtime);
  const stage = randomUUID();
  const path = join(runtime, 'dot-' + stage);
  try {
    mkdirSync(path, { mode: 0o700 });
    const dir = privateDir(path);
    try {
      fsyncSync(parent.fd);
      const changed = db
        .prepare(
          `UPDATE coord_dot_artifacts SET stage=?, directory=?, destination=?
        WHERE retry=? AND fingerprint=? AND state='approved' AND stage IS NULL AND expires>?`,
        )
        .run(stage, dir.id, randomUUID(), review.retryId, review.fingerprint, Date.now());
      if (!changed.changes) throw Error('Reservation changed');
    } finally {
      closeSync(dir.fd);
    }
  } finally {
    closeSync(parent.fd);
  }
  return lookup(db, review.retryId)!;
}

// Never follow or recursively remove unexpected contents. Revocation may race a
// reader with an open descriptor. Removing the name doesn't authorize a publish.
export function cleanStage(db: DatabaseSync, runtime: string, retryId: string) {
  try {
    const row = lookup(db, retryId);
    if (!row || row.cleaned) return;
    const path = join(runtime, 'dot-' + row.stage);
    const parent = privateDir(runtime);
    try {
      if (stat(path)) {
        const dir = privateDir(path, row.directory);
        try {
          const sealed = join(dir.root, 'sealed');
          const incoming = join(dir.root, 'incoming');
          const copy = stat(sealed);
          if (copy && row.inode) {
            checked(copy, row.inode, copy.nlink === 2n && row.prepared ? 2n : 1n);
            unlinkSync(sealed);
          }
          const source = stat(incoming);
          if (source) {
            checked(source);
            unlinkSync(incoming);
          }
          fsyncSync(dir.fd);
          if (directoryId(path) !== dir.id) throw Error('Directory changed');
          rmdirSync(path);
        } finally {
          closeSync(dir.fd);
        }
      }
      fsyncSync(parent.fd);
      db.prepare('UPDATE coord_dot_artifacts SET cleaned=1 WHERE retry=? AND stage=?').run(
        retryId,
        row.stage,
      );
    } finally {
      closeSync(parent.fd);
    }
  } catch {
    // Leave the journal and any unrecognized entry in place for safe inspection.
  }
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
function stamp(stat: BigIntStats) {
  return [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// No transaction spans these awaits. Read at most the approved size plus a
// single EOF probe, even if the input grows. Writes can be short.
async function verify(
  path: string,
  receipt: Receipt,
  links: bigint,
  id?: string,
  output?: FileHandle,
) {
  const file = await open(path, readFlags);
  try {
    const before = await file.stat({ bigint: true });
    checked(before, id, links);
    if (before.size !== BigInt(receipt.size)) throw Error('Size mismatch');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let left = receipt.size;
    while (left > 0) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, left), null);
      if (!bytesRead) throw Error('Short read');
      hash.update(buffer.subarray(0, bytesRead));
      if (output) {
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
          if (!bytesWritten) throw Error('Short write');
          offset += bytesWritten;
        }
      }
      left -= bytesRead;
    }
    if (
      (await file.read(buffer, 0, 1, null)).bytesRead ||
      hash.digest('hex') !== receipt.sha256 ||
      stamp(before) !== stamp(await file.stat({ bigint: true })) ||
      stamp(before) !== stamp(lstatSync(path, { bigint: true }))
    )
      throw Error('Unverified file');
    return stamp(before);
  } finally {
    await file.close();
  }
}

// The helper may still hold a writable descriptor to incoming. Only a new
// service-owned inode can be published. Journal its identity before copying.
async function prepare(
  db: DatabaseSync,
  review: ArtifactReview,
  dir: ReturnType<typeof openDirectory>,
  row: Job,
  recheck: () => void,
) {
  const sealed = join(dir.root, 'sealed');
  const incoming = join(dir.root, 'incoming');
  const prior = stat(sealed);
  if (prior) {
    if (!row.inode) throw Error('Unrecognized copy');
    checked(prior, row.inode);
    unlinkSync(sealed);
  }
  checked(stat(incoming));
  // The creating descriptor can write. No second writable open is needed.
  const output = await open(sealed, 'wx', 0o400);
  let inode: string;
  try {
    inode = checked(await output.stat({ bigint: true }));
    if (
      !db
        .prepare(
          `UPDATE coord_dot_artifacts SET inode=? WHERE retry=? AND stage=? AND prepared=0
      AND state='approved' AND expires>? AND inode IS ?`,
        )
        .run(inode, review.retryId, row.stage, Date.now(), row.inode).changes
    )
      throw Error('Copy reservation changed');
    await verify(incoming, review.receipt, 1n, undefined, output);
    await output.sync();
  } finally {
    await output.close();
  }
  fsyncSync(dir.fd);
  recheck();
  if (
    !db
      .prepare(
        `UPDATE coord_dot_artifacts SET prepared=1 WHERE retry=? AND stage=? AND inode=?
    AND state='approved' AND prepared=0 AND expires>?`,
      )
      .run(review.retryId, row.stage, inode, Date.now()).changes
  )
    throw Error('Preparation changed');
  return inode;
}

// The dashboard is the single writer. Concurrent retries during streaming
// receive an uncertain result and can look up the same retry ID.
const publishing = new Set<string>();
export async function transfer(
  db: DatabaseSync,
  runtime: string,
  review: ArtifactReview,
  op: ArtifactInput['op'],
  recheck: () => void,
) {
  const { workspace, workspaceId, retryId, receipt } = review;
  if (
    db.isTransaction ||
    physicalDirectory(runtime) !== runtime ||
    containsDirectory(runtime, workspace) ||
    containsDirectory(workspace, runtime)
  )
    throw Error('Invalid handoff scope');
  const target = openDirectory(workspace);
  let dir: ReturnType<typeof openDirectory> | undefined;
  const finalize = op === 'finalize_artifact_handoff';
  let locked = false;
  try {
    if (target.id !== workspaceId) throw Error('Workspace changed');
    let row = lookup(db, retryId);
    if (!row) {
      if (op !== 'begin_artifact_handoff') throw Error('Missing intent');
      row = reserve(db, runtime, review);
    }
    const directory = join(runtime, 'dot-' + row.stage);
    const destination = row.destination + '.artifact';
    const final = join(target.root, destination);
    const response = { retryId, destination, receipt };
    if (!row.done) {
      dir = privateDir(directory, row.directory);
      if (dir.stat.dev !== target.stat.dev) throw Error('Different filesystems');
    }
    const existing = stat(final);
    if (!existing && row.done) throw Error('Publication disappeared');
    if (!existing && !finalize) {
      const incoming = stat(join(dir!.root, 'incoming'));
      if (incoming) checked(incoming);
      if (row.prepared || incoming) return { ...response, state: 'staged' };
      return {
        ...response,
        state: 'awaiting',
        ...(op === 'begin_artifact_handoff' && { stagePath: join(directory, 'incoming') }),
      };
    }
    if (publishing.has(retryId)) throw Error('Publication in progress');
    publishing.add(retryId);
    locked = true;
    if (existing && (!row.prepared || !row.inode)) throw Error('Destination occupied');
    const inode = row.prepared ? row.inode : await prepare(db, review, dir!, row, recheck);
    if (!inode) throw Error('Missing journal identity');
    const sealed = dir && join(dir.root, 'sealed');
    const alias = sealed && stat(sealed);
    if (existing && alias) checked(alias, inode, 2n);
    const path = existing ? final : sealed!;
    const verified = await verify(path, receipt, existing && alias ? 2n : 1n, inode);
    // No await between the final authority check and no-replace publication.
    // link(2) is exclusive even if an unrelated file appears after the probe.
    recheck();
    if (
      realpathSync(target.root) !== workspace ||
      (dir && realpathSync(dir.root) !== directory) ||
      stamp(lstatSync(path, { bigint: true })) !== verified
    )
      throw Error('Destination or file changed');
    if (!finalize) return { ...response, state: row.done ? 'published' : 'recovering' };
    if (!row.done) {
      if (!existing) linkSync(sealed!, final);
      checked(stat(final), inode, alias ? 2n : 1n);
      fsyncSync(target.fd);
      if (alias) {
        checked(stat(sealed!), inode, 2n);
        unlinkSync(sealed!);
        fsyncSync(dir!.fd);
      }
      checked(stat(final), inode);
      if (
        !db
          .prepare(
            `UPDATE coord_dot_artifacts SET done=1
        WHERE retry=? AND fingerprint=? AND prepared=1 AND inode=? AND state='approved'`,
          )
          .run(retryId, review.fingerprint, inode).changes
      )
        throw Error('Publication unconfirmed');
    }
    cleanStage(db, runtime, retryId);
    return { ...response, reconciled: !!existing };
  } finally {
    if (locked) publishing.delete(retryId);
    if (dir) closeSync(dir.fd);
    closeSync(target.fd);
  }
}
