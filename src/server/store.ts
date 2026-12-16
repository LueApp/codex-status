import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  latestAttentionAt,
  reduceTask,
  type Collector,
  type Snapshot,
  type Task,
  type TaskEvent,
} from '../shared/events.js';

export class Store {
  db: DatabaseSync;
  constructor(
    path: string,
    private retainedEvents = 1000,
  ) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, collector TEXT NOT NULL, created TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_attention ON tasks(json_extract(json,'$.attentionAt') DESC, id);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, task TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL, json TEXT, UNIQUE(task, seq));
      CREATE INDEX IF NOT EXISTS events_task_seq ON events(task, seq);
      CREATE TABLE IF NOT EXISTS reverted_ranges (task TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY(task,last));
      CREATE VIEW IF NOT EXISTS visible_events AS SELECT * FROM events e WHERE NOT EXISTS (
        SELECT 1 FROM reverted_ranges r WHERE r.task=e.task AND e.seq BETWEEN r.first AND r.last);
      CREATE TABLE IF NOT EXISTS collectors (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('revision', 0), ('taskRevision', 0);`);
    this.backfillAttentionTimes();
  }
  private backfillAttentionTimes() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const tasks = this.db
        .prepare("SELECT id FROM tasks WHERE json_extract(json,'$.attentionAt') IS NULL")
        .all();
      const history = this.db.prepare(
        'SELECT json FROM visible_events WHERE task=? AND json IS NOT NULL ORDER BY seq',
      );
      const save = this.db.prepare(
        "UPDATE tasks SET json=json_set(json,'$.attentionAt',?) WHERE id=?",
      );
      for (const { id } of tasks) {
        const task = this.task(id as string)!;
        let replay: Task | null = null;
        for (const row of history.iterate(task.id)) {
          const event: TaskEvent = JSON.parse(row.json as string);
          // With a pruned timeline, use the last known run boundary as a baseline.
          if (!replay && event.data.kind !== 'created')
            replay = { ...task, attentionAt: latestAttentionAt(task), lastSeq: 0 };
          replay = reduceTask(replay, event, task.collectorId);
        }
        save.run(new Date(latestAttentionAt(replay ?? task)).toISOString(), task.id);
      }
      if (tasks.length) this.changed();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  task(id: string): Task | null {
    const row = this.db.prepare('SELECT json FROM tasks WHERE id=?').get(id) as
      { json: string } | undefined;
    return row ? JSON.parse(row.json) : null;
  }
  revision() {
    return Number(this.db.prepare("SELECT value FROM meta WHERE key='revision'").get()!.value);
  }
  taskRevision() {
    return Number(this.db.prepare("SELECT value FROM meta WHERE key='taskRevision'").get()!.value);
  }
  changed(tasksChanged = true) {
    this.db
      .prepare("UPDATE meta SET value=value+1 WHERE key='revision' OR (key='taskRevision' AND ?=1)")
      .run(Number(tasksChanged));
  }
  transaction<T>(write: () => T): T {
    if (this.db.isTransaction) return write();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  ingest(collectorId: string, events: TaskEvent[]) {
    return this.transaction(() => {
      let accepted = 0;
      for (const e of [...events].sort(
        (a, b) => a.taskId.localeCompare(b.taskId) || a.seq - b.seq,
      )) {
        let task = this.task(e.taskId);
        if (task && task.collectorId !== collectorId)
          throw new Error('Task belongs to another collector');
        const json = JSON.stringify(e);
        const digest = createHash('sha256').update(json).digest('hex');
        const existing = this.db
          .prepare('SELECT id,digest FROM events WHERE id=? OR (task=? AND seq=?)')
          .get(e.id, e.taskId, e.seq);
        if (existing) {
          if (existing.id !== e.id || existing.digest !== digest)
            throw new Error('Event identity conflict');
          continue;
        }
        if (task && e.data.kind === 'created') throw new Error('Task already exists');
        task = reduceTask(task, e, collectorId);
        this.db
          .prepare('INSERT INTO events VALUES (?,?,?,?,?)')
          .run(e.id, e.taskId, e.seq, digest, json);
        this.db
          .prepare(
            'INSERT INTO tasks VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
          )
          .run(task.id, collectorId, task.startedAt, JSON.stringify(task));
        // Keep deduplication identities after payload retention expires.
        this.db
          .prepare('UPDATE events SET json=NULL WHERE task=? AND seq < ?')
          .run(task.id, Math.max(1, task.lastSeq - this.retainedEvents + 1));
        accepted++;
      }
      if (accepted) this.changed();
      return accepted;
    });
  }
  heartbeat(
    id: string,
    machine: string,
    queued: number,
    dropped: number,
    now = new Date().toISOString(),
  ) {
    const c: Collector = { id, machine, lastHeartbeat: now, queued, dropped };
    this.db
      .prepare(
        'INSERT INTO collectors VALUES (?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
      )
      .run(id, JSON.stringify(c));
    this.changed(false);
  }
  snapshot(heartbeatTimeoutMs: number, now = new Date().toISOString()): Snapshot {
    const rows = this.db
      .prepare(
        "SELECT json FROM tasks ORDER BY json_extract(json,'$.attentionAt') DESC, id LIMIT 501",
      )
      .all() as { json: string }[];
    return {
      ...this.snapshotStatus(heartbeatTimeoutMs, now),
      tasks: rows.slice(0, 500).map((r) => JSON.parse(r.json)),
      tasksTruncated: rows.length > 500,
    };
  }
  snapshotStatus(heartbeatTimeoutMs: number, now = new Date().toISOString()) {
    return {
      collectors: (
        this.db.prepare('SELECT json FROM collectors ORDER BY id').all() as { json: string }[]
      ).map((r) => JSON.parse(r.json)),
      now,
      revision: this.revision(),
      heartbeatTimeoutMs,
    };
  }
  timeline(id: string, before = Number.MAX_SAFE_INTEGER, limit = 40) {
    const rows = this.db
      .prepare(
        'SELECT json FROM visible_events WHERE task=? AND seq<? AND json IS NOT NULL ORDER BY seq DESC LIMIT ?',
      )
      .all(id, before, limit + 1) as { json: string }[];
    const events: TaskEvent[] = rows.slice(0, limit).map((r) => JSON.parse(r.json));
    const omitted = Number(
      this.db
        .prepare('SELECT COUNT(*) AS n FROM visible_events WHERE task=? AND json IS NULL')
        .get(id)!.n,
    );
    return { events, nextCursor: rows.length > limit ? events.at(-1)!.seq : null, omitted };
  }
  close() {
    this.db.close();
  }
}
