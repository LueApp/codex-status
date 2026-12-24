import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eventSchema, type EventData, type TaskEvent } from '../shared/events.js';
import { rejectionSchema, type DeliveryHold, type Rejection } from '../shared/delivery.js';
import type { LiveWorkerStatus } from './worker-activity.js';
import { launcherIdentity } from './launcher-identity.js';
export class SessionOwned extends Error {}
export class ReviewConflict extends Error {}
export class SpoolFull extends Error {}

class LocalIdentityConflict extends ReviewConflict {
  constructor(readonly row: Record<string, unknown>) {
    super('Local queue identity mismatch.');
  }
}

function queuedEvent(row: Record<string, unknown>) {
  const parsed = eventSchema.safeParse(JSON.parse(String(row.json)));
  const e = parsed.data;
  if (!e) throw new ReviewConflict('Unknown queued event format.');
  if (e.taskId !== row.task || e.id !== row.id || e.seq !== row.seq || e.data.kind !== row.kind)
    throw new LocalIdentityConflict(row);
  return e;
}

export class Spool {
  db: DatabaseSync;
  constructor(
    readonly path: string,
    readonly maxEvents = 10000,
    readonly maxBytes = 32 * 1024 * 1024,
  ) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, lease INTEGER, active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS queue (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, task TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS queue_task ON queue(task,seq);
      CREATE TABLE IF NOT EXISTS delivery_holds (task TEXT PRIMARY KEY, collector TEXT NOT NULL, rejection TEXT NOT NULL, retryThrough INTEGER);
      CREATE TABLE IF NOT EXISTS delivery_pins (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS delivery_flight (singleton INTEGER PRIMARY KEY CHECK(singleton=1), batch TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS run_threads (thread TEXT PRIMARY KEY, task TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reset_threads (thread TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS thread_edits (thread TEXT PRIMARY KEY, pid INTEGER NOT NULL, identity TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS uncertain_runs(task TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS native_worker_status (task TEXT PRIMARY KEY, parent TEXT NOT NULL, at INTEGER NOT NULL, children TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_owners (task TEXT PRIMARY KEY, pid INTEGER NOT NULL, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thread_directories (thread TEXT PRIMARY KEY, cwd TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_reviews (request TEXT PRIMARY KEY, task TEXT NOT NULL, action TEXT NOT NULL, expected_seq INTEGER NOT NULL, event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('dropped',0);`);
  }
  start(data: Extract<EventData, { kind: 'created' }>, at?: string) {
    const ownsTransaction = !this.db.isTransaction;
    if (ownsTransaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      const id = randomUUID();
      this.db.prepare('INSERT INTO runs VALUES (?,0,?,1)').run(id, Date.now());
      this.rememberOwner(id);
      this.enqueue(id, data, at);
      if (ownsTransaction) this.db.exec('COMMIT');
      return id;
    } catch (error) {
      if (ownsTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private checkCapacity(taskId: string) {
    // Reports and resumed runs can also re-enter an empty queue.
    if (
      !this.db.prepare('SELECT 1 FROM queue WHERE task=?').get(taskId) &&
      Number(this.db.prepare('SELECT COUNT(DISTINCT task) AS n FROM queue').get()!.n) >= 100
    )
      throw new SpoolFull(
        'Collector backlog contains 100 tasks; reconnect or resolve delivery holds',
      );
  }
  enqueue(taskId: string, data: EventData, at = new Date().toISOString()) {
    const ownsTransaction = !this.db.isTransaction;
    if (ownsTransaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.db.prepare('SELECT seq FROM runs WHERE id=?').get(taskId);
      if (!run) throw new Error('Unknown local task ID');
      this.checkCapacity(taskId);
      const e: TaskEvent = eventSchema.parse({
        version: 1,
        id: randomUUID(),
        taskId,
        seq: Number(run.seq) + 1,
        at,
        data,
      });
      const json = JSON.stringify(e),
        bytes = Buffer.byteLength(json);
      if (bytes > 65536) throw new Error('Normalized event exceeds 64 KiB');
      this.db
        .prepare('INSERT INTO queue(id,task,seq,kind,bytes,json) VALUES (?,?,?,?,?,?)')
        .run(e.id, taskId, e.seq, data.kind, bytes, json);
      this.db.prepare('UPDATE runs SET seq=? WHERE id=?').run(e.seq, taskId);
      if (data.kind === 'thread')
        this.db
          .prepare(
            'INSERT INTO run_threads VALUES (?,?) ON CONFLICT(thread) DO UPDATE SET task=excluded.task',
          )
          .run(data.threadId, taskId);
      if (data.kind === 'run-ended') this.finish(taskId);
      let stats = this.stats();
      while (stats.queued > this.maxEvents || stats.bytes > this.maxBytes) {
        const candidate = this.db
          .prepare(
            `SELECT n FROM queue q WHERE kind != 'created'
            AND NOT EXISTS (SELECT 1 FROM delivery_holds h WHERE h.task=q.task)
            AND NOT EXISTS (SELECT 1 FROM delivery_pins p WHERE p.id=q.id)
            AND seq < (SELECT MAX(seq) FROM queue WHERE task=q.task) ORDER BY n LIMIT 1`,
          )
          .get();
        if (!candidate)
          throw new SpoolFull(
            'Queue capacity exhausted by reserved task state or pending delivery',
          );
        this.db.prepare('DELETE FROM queue WHERE n=?').run(candidate.n);
        this.db.prepare("UPDATE meta SET value=value+1 WHERE key='dropped'").run();
        stats = this.stats();
      }
      if (ownsTransaction) this.db.exec('COMMIT');
      return e;
    } catch (error) {
      if (ownsTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  batch(collector?: string): TaskEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM queue q WHERE NOT EXISTS
      (SELECT 1 FROM delivery_holds h WHERE h.task=q.task AND (h.retryThrough IS NULL OR h.collector<>?))
      ORDER BY n LIMIT 50`,
      )
      .all(collector ?? null);
    let size = 0;
    return rows.filter((r) => (size += Number(r.bytes)) <= 768 * 1024).map(queuedEvent);
  }

  private write<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private hold(collector: string, rejection: Rejection) {
    this.db
      .prepare('INSERT OR REPLACE INTO delivery_holds VALUES(?,?,?,NULL)')
      .run(rejection.taskId, collector, JSON.stringify(rejection));
  }
  // The lease serializes daemon instances, never holding SQLite over HTTP.
  // Unlike the lease, pins survive crashes and ambiguous acknowledgments.
  async deliver(
    collector: string,
    send: (events: TaskEvent[], batchId: string) => Promise<Rejection | { acknowledged: string[] }>,
  ) {
    const batchId = randomUUID();
    const batch = this.write(() => {
      const now = Date.now();
      if (this.db.prepare('SELECT 1 FROM delivery_flight WHERE expires>?').get(now)) return [];
      let rows: TaskEvent[];
      try {
        rows = this.batch(collector);
      } catch (error) {
        // Only a verifiable disagreement between the durable key and its
        // payload is permanent. Never send a misbound event to the server.
        if (!(error instanceof LocalIdentityConflict)) throw error;
        const { id: eventId, task: taskId, seq } = error.row;
        this.hold(
          collector,
          rejectionSchema.parse({
            version: 1,
            code: 'event-identity',
            batchId,
            eventId,
            taskId,
            seq,
          }),
        );
        return [];
      }
      if (rows.length) {
        this.db
          .prepare('INSERT OR REPLACE INTO delivery_flight VALUES(1,?,?)')
          .run(batchId, now + 30000);
        const pin = this.db.prepare('INSERT OR IGNORE INTO delivery_pins VALUES(?)');
        for (const e of rows) pin.run(e.id);
      }
      return rows;
    });
    if (!batch.length) return 0;
    const release = () =>
      this.db.prepare('DELETE FROM delivery_flight WHERE batch=?').run(batchId).changes;
    try {
      const receipt = await send(batch, batchId);
      return this.write(() => {
        if (!release()) throw new Error('Delivery lease superseded');
        if ('acknowledged' in receipt) {
          const { acknowledged } = receipt;
          if (
            !Array.isArray(acknowledged) ||
            acknowledged.length !== batch.length ||
            !batch.every((e) => acknowledged.includes(e.id))
          )
            throw new Error('Backend acknowledgment mismatch');
          this.removeAcknowledged(acknowledged);
          return batch.length;
        }
        const { taskId, eventId, seq } = receipt;
        if (
          receipt.batchId !== batchId ||
          !batch.some(
            (e) =>
              e.taskId === taskId &&
              e.id === eventId &&
              e.seq === seq &&
              (receipt.code !== 'task-created' || e.data.kind === 'created'),
          ) ||
          !this.db
            .prepare('SELECT 1 FROM queue WHERE task=? AND id=? AND seq=?')
            .get(taskId, eventId, seq)
        )
          throw new Error('Backend rejection mismatch');
        this.hold(collector, receipt);
        return 0;
      });
    } catch (err) {
      release();
      throw err;
    }
  }
  holds(collector: string): DeliveryHold[] {
    return this.db
      .prepare('SELECT rejection,retryThrough FROM delivery_holds WHERE collector=? ORDER BY rowid')
      .all(collector)
      .map((row) => ({
        ...rejectionSchema.parse(JSON.parse(String(row.rejection))),
        retrying: row.retryThrough !== null,
      }));
  }
  retry(collector: string, taskId: string, batchId: string) {
    // One explicit retry for this exact incident. Keep the whole backlog
    // protected until the last retained row has been acknowledged.
    return this.write(
      () =>
        !!this.db
          .prepare(
            `UPDATE delivery_holds SET retryThrough=(SELECT max(n) FROM queue WHERE task=?)
      WHERE collector=? AND task=? AND retryThrough IS NULL AND json_extract(rejection,'$.batchId')=?
      AND EXISTS(SELECT 1 FROM queue WHERE task=delivery_holds.task AND id=json_extract(rejection,'$.eventId') AND seq=json_extract(rejection,'$.seq'))`,
          )
          .run(taskId, collector, taskId, batchId).changes,
    );
  }
  pendingForEdit(taskId: string) {
    if (this.db.prepare('SELECT 1 FROM delivery_holds WHERE task=?').get(taskId))
      throw new ReviewConflict(
        'Resolve the delivery hold on the original machine before editing this task.',
      );
    return this.db
      .prepare('SELECT * FROM queue WHERE task=? ORDER BY seq')
      .all(taskId)
      .map(queuedEvent);
  }
  reviewTask(
    input: { id: string; taskId: string; action: 'done' | 'reopen'; expectedSeq: number },
    validate: () => void,
    check: (events: TaskEvent[]) => void,
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.pendingForEdit(input.taskId);
      const previous = this.db.prepare('SELECT * FROM task_reviews WHERE request=?').get(input.id);
      if (previous) {
        if (
          previous.task !== input.taskId ||
          previous.action !== input.action ||
          Number(previous.expected_seq) !== input.expectedSeq
        )
          throw new ReviewConflict('This action ID was already used for a different request.');
        const event = eventSchema.parse(JSON.parse(String(previous.event)));
        if (
          event.taskId !== input.taskId ||
          event.seq !== input.expectedSeq + 1 ||
          event.data.kind !== 'review' ||
          event.data.action !== input.action
        )
          throw new ReviewConflict('Review event identity mismatch.');
        check([...pending, event]);
        this.db.exec('COMMIT');
        return event;
      }
      const thread = this.db
        .prepare('SELECT thread FROM run_threads WHERE task=?')
        .get(input.taskId);
      if (thread && this.editing(String(thread.thread)))
        throw new ReviewConflict('History is being edited. Refresh the task before reviewing it.');
      const run = this.db.prepare('SELECT seq,active FROM runs WHERE id=?').get(input.taskId);
      if (!run)
        throw new ReviewConflict(
          'The local collector has no record of this task. Connect to its original machine.',
        );
      if (Number(run.active) !== 0)
        throw new ReviewConflict(
          'Wait for the current Codex run to finish before changing its review status.',
        );
      if (Number(run.seq) !== input.expectedSeq)
        throw new ReviewConflict('New task updates are waiting to sync. Refresh and try again.');
      validate();
      const event = this.enqueue(input.taskId, { kind: 'review', action: input.action });
      check([...pending, event]);
      this.db
        .prepare('INSERT INTO task_reviews VALUES (?,?,?,?,?)')
        .run(input.id, input.taskId, input.action, input.expectedSeq, JSON.stringify(event));
      this.db.exec('COMMIT');
      return event;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  rememberDirectory(threadId: string, cwd: string, at = Date.now()) {
    this.db
      .prepare(
        'INSERT INTO thread_directories VALUES (?,?,?) ON CONFLICT(thread) DO UPDATE SET cwd=excluded.cwd,at=excluded.at',
      )
      .run(threadId, cwd, at);
  }
  recordActiveChildren(
    task: string,
    parent: string,
    children: Record<string, LiveWorkerStatus['state']>,
    at: number,
  ) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO native_worker_status
      SELECT r.id, t.thread, ?, ? FROM runs r JOIN run_threads t ON t.task=r.id JOIN run_owners o ON o.task=r.id
      WHERE r.id=? AND t.thread=? AND r.active=1 AND o.pid=?`,
      )
      .run(at, JSON.stringify(children), task, parent, process.pid);
  }
  liveChild(parent: string, child: string): LiveWorkerStatus | undefined {
    const row = this.db
      .prepare(
        `SELECT s.task, s.at, s.children FROM run_threads t JOIN native_worker_status s ON s.task=t.task AND s.parent=t.thread
      WHERE t.thread=? AND s.at>=?`,
      )
      .get(parent, Date.now() - 60000);
    if (!row || !this.hasLiveOwner(String(row.task))) return;
    const children = JSON.parse(String(row.children));
    if (!Object.hasOwn(children, child)) return;
    return { state: children[child], checkedAt: new Date(Number(row.at)).toISOString() };
  }
  private rememberOwner(taskId: string) {
    this.db.prepare('DELETE FROM native_worker_status WHERE task=?').run(taskId);
    const identity = launcherIdentity(process.pid);
    if (identity)
      this.db
        .prepare('INSERT OR REPLACE INTO run_owners VALUES (?,?,?)')
        .run(taskId, process.pid, identity);
    else this.db.prepare('DELETE FROM run_owners WHERE task=?').run(taskId);
  }
  private hasLiveOwner(taskId: string) {
    const owner = this.db.prepare('SELECT pid,identity FROM run_owners WHERE task=?').get(taskId);
    return !!owner && launcherIdentity(Number(owner.pid)) === owner.identity;
  }
  taskIdsForThreads(threads: string[]) {
    if (!threads.length) return new Map<string, string>();
    const rows = this.db
      .prepare(
        `SELECT thread,task FROM run_threads WHERE thread IN (${threads.map(() => '?').join(',')})`,
      )
      .all(...threads) as { thread: string; task: string }[];
    return new Map(rows.map(({ thread, task }) => [thread, task]));
  }
  taskBusy(taskId: string) {
    return (
      this.hasLiveOwner(taskId) ||
      !!this.db.prepare('SELECT 1 FROM runs WHERE id=? AND active=1').get(taskId)
    );
  }
  threadClaim(threadId: string) {
    const row = this.db
      .prepare('SELECT r.* FROM run_threads t JOIN runs r ON r.id=t.task WHERE t.thread=?')
      .get(threadId);
    return row
      ? {
          task: String(row.id),
          seq: Number(row.seq),
          uncertain: this.db.prepare('SELECT task FROM uncertain_runs WHERE task=?').get(row.id)
            ? 'spool:' + row.id
            : undefined,
          busy: this.hasLiveOwner(String(row.id)) || Number(row.active) === 1,
        }
      : null;
  }
  clearUncertain(threadId: string) {
    const claim = this.threadClaim(threadId);
    if (!claim || claim.busy || !claim.uncertain) return false;
    return !!this.db.prepare('DELETE FROM uncertain_runs WHERE task=?').run(claim.task).changes;
  }
  markReset(thread: string) {
    this.db.prepare('INSERT OR IGNORE INTO reset_threads VALUES (?)').run(thread);
  }
  resetThreads() {
    return new Set(
      this.db
        .prepare('SELECT thread FROM reset_threads')
        .all()
        .map((row) => String(row.thread)),
    );
  }
  private editing(thread: string) {
    const row = this.db.prepare('SELECT * FROM thread_edits WHERE thread=?').get(thread);
    return (
      row &&
      (row.identity
        ? launcherIdentity(Number(row.pid)) === row.identity
        : Number(row.expires) > Date.now())
    );
  }
  // Serialize with attach across processes without holding a SQLite transaction
  // while waiting for Codex. A dead service cannot strand a Linux session.
  reserveEdit(thread: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim = this.threadClaim(thread);
      if (this.editing(thread) || claim?.busy || claim?.uncertain)
        throw new SessionOwned('The local session is busy or its previous run is unconfirmed.');
      this.db
        .prepare('INSERT OR REPLACE INTO thread_edits VALUES (?,?,?,?)')
        .run(thread, process.pid, launcherIdentity(process.pid), Date.now() + 180000);
      this.db.exec('COMMIT');
      return claim?.task;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  releaseEdit(thread: string) {
    this.db.prepare('DELETE FROM thread_edits WHERE thread=? AND pid=?').run(thread, process.pid);
  }
  attach(threadId: string, data: Extract<EventData, { kind: 'created' }>) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.editing(threadId)) throw new SessionOwned('Session history is being edited.');
      const existing = this.db
        .prepare(
          'SELECT runs.* FROM run_threads JOIN runs ON runs.id=run_threads.task WHERE thread=?',
        )
        .get(threadId);
      if (
        existing &&
        (this.hasLiveOwner(existing.id as string) ||
          (Number(existing.active) === 1 && Number(existing.lease) > Date.now() - 45000))
      )
        throw new SessionOwned('Session is already monitored by another local launcher');
      let id: string;
      if (existing) {
        id = existing.id as string;
        this.checkCapacity(id);
        this.db.prepare('UPDATE runs SET active=1,lease=? WHERE id=?').run(Date.now(), id);
        this.rememberOwner(id);
      } else {
        id = this.start(data);
        this.enqueue(id, { kind: 'thread', threadId });
      }
      this.db.exec('COMMIT');
      return id;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private removeAcknowledged(ids: string[]) {
    const remove = this.db.prepare(`DELETE FROM queue WHERE id=? AND NOT EXISTS
      (SELECT 1 FROM delivery_holds h WHERE h.task=queue.task AND h.retryThrough IS NULL)`);
    const unpin = this.db.prepare('DELETE FROM delivery_pins WHERE id=?');
    for (const id of ids) if (remove.run(id).changes) unpin.run(id);
    this.db.exec(`DELETE FROM delivery_holds WHERE retryThrough IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM queue WHERE task=delivery_holds.task AND n<=delivery_holds.retryThrough)`);
  }
  ack(ids: string[]) {
    this.write(() => this.removeAcknowledged(ids));
  }
  stats() {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM queue')
      .get()!;
    return {
      queued: Number(row.n),
      held: Number(this.db.prepare('SELECT COUNT(*) AS n FROM delivery_holds').get()!.n),
      bytes: Number(row.bytes),
      dropped: Number(this.db.prepare("SELECT value FROM meta WHERE key='dropped'").get()!.value),
    };
  }
  lease(id: string) {
    this.db.prepare('UPDATE runs SET lease=? WHERE id=? AND active=1').run(Date.now(), id);
  }
  finish(id: string) {
    this.db.prepare('DELETE FROM native_worker_status WHERE task=?').run(id);
    this.db.prepare('UPDATE runs SET active=0 WHERE id=?').run(id);
    this.db.prepare('DELETE FROM run_owners WHERE task=?').run(id);
  }
  recover(now = Date.now()) {
    // Check and expire the same claim atomically; a concurrent heartbeat or
    // resume must not be overwritten by a previously selected stale row.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare('SELECT id FROM runs WHERE active=1 AND lease<?')
        .all(now - 45000) as { id: string }[];
      for (const { id } of rows) {
        if (this.hasLiveOwner(id)) continue;
        this.enqueue(id, {
          kind: 'notice',
          text: 'Launcher heartbeat lost. Codex may still be running; execution state is unknown. No task was resumed or restarted.',
        });
        this.enqueue(id, { kind: 'run-ended', exitCode: null, interrupted: true });
        this.db.prepare('INSERT OR IGNORE INTO uncertain_runs VALUES(?)').run(id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
