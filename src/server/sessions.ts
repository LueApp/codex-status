import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import type { Task } from '../shared/events.js';
import { promptTitle, sessionTitle, userPrompt } from '../shared/titles.js';
import type {
  HistoryCursor,
  HistoryJob,
  HistoryPage,
  SavedSession,
  SessionRow,
} from '../shared/sessions.js';

export class SessionStore {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (collector TEXT NOT NULL, id TEXT NOT NULL, created TEXT NOT NULL, json TEXT NOT NULL, scan TEXT NOT NULL, synced TEXT NOT NULL, PRIMARY KEY(collector,id));
      CREATE TABLE IF NOT EXISTS session_names (collector TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(collector,id));
      CREATE INDEX IF NOT EXISTS sessions_order ON sessions(created DESC,collector DESC,id DESC);
      CREATE TABLE IF NOT EXISTS session_sync (collector TEXT PRIMARY KEY, completed TEXT);
      CREATE TABLE IF NOT EXISTS history_jobs (id TEXT PRIMARY KEY, collector TEXT NOT NULL, session TEXT NOT NULL, cursor TEXT NOT NULL, created INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS history_jobs_collector ON history_jobs(collector,created);`);
    store.db.exec(
      "CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(collector,json_extract(json,'$.threadId'))",
    );
    // Version 0.16.0 tied names to catalog rows. Overview knows a thread as
    // soon as its task starts, which can precede the collector's first scan.
    if (store.db.prepare('PRAGMA foreign_key_list(session_names)').get()) {
      store.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE session_names RENAME TO previous_session_names;
        CREATE TABLE session_names (collector TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(collector,id));
        INSERT INTO session_names SELECT collector,id,name FROM previous_session_names;
        DROP TABLE previous_session_names;
        COMMIT;`);
    }
    this.pruneHistory();
  }
  displayTask(task: Task): Task {
    return this.displayTasks([task])[0];
  }
  displayTasks(tasks: Task[]): Task[] {
    const linked = tasks.filter((task) => task.threadId);
    if (!linked.length) return tasks;
    const rows = this.store.db
      .prepare(
        `WITH linked(taskId,collector,id) AS (VALUES ${linked.map(() => '(?,?,?)').join(',')})
       SELECT taskId,s.json,n.name FROM linked
       LEFT JOIN sessions s USING (collector,id)
       LEFT JOIN session_names n USING (collector,id)`,
      )
      .all(...linked.flatMap((t) => [t.id, t.collectorId, t.threadId!])) as {
      taskId: string;
      json: string | null;
      name: string | null;
    }[];
    const sessions = new Map(rows.map((row) => [row.taskId, row]));
    return tasks.map((task) => {
      const row = sessions.get(task.id);
      if (!row) return task;
      const saved = row.json ? (JSON.parse(row.json) as SavedSession) : null;
      return this.withSession(task, saved, row.name);
    });
  }
  private withSession(task: Task, saved: SavedSession | null, name: string | null): Task {
    const withUsage = {
      ...task,
      sessionTokenMeasuredAt: saved?.metrics?.recordedAt ?? null,
      sessionTokenUsage: saved?.metrics?.usage?.totalTokens ?? null,
    };
    if (name) return { ...withUsage, title: name };
    if (task.title !== 'Codex task' || !saved) return withUsage;
    const title = promptTitle(saved.title || saved.preview);
    return title && !['Codex task', 'Untitled session'].includes(title)
      ? { ...withUsage, title }
      : withUsage;
  }
  pruneHistory() {
    this.store.db.prepare('DELETE FROM history_jobs WHERE created<?').run(Date.now() - 10 * 60000);
  }
  ingest(collector: string, scanId: string, sessions: SavedSession[], final: boolean) {
    const db = this.store.db,
      now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const session of sessions)
        db.prepare(
          'INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(collector,id) DO UPDATE SET created=excluded.created,json=excluded.json,scan=excluded.scan,synced=excluded.synced',
        ).run(collector, session.id, session.createdAt, JSON.stringify(session), scanId, now);
      if (final) {
        // A scan already in progress when the fork was created may miss it.
        db.prepare("UPDATE sessions SET scan=? WHERE collector=? AND scan='new-fork'").run(
          scanId,
          collector,
        );
        db.prepare('DELETE FROM sessions WHERE collector=? AND scan<>?').run(collector, scanId);
        db.prepare(
          `DELETE FROM session_names WHERE collector=?
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.collector=session_names.collector AND s.id=session_names.id)
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.collector=session_names.collector AND json_extract(t.json,'$.threadId')=session_names.id)`,
        ).run(collector);
        db.prepare(
          'INSERT INTO session_sync VALUES (?,?) ON CONFLICT(collector) DO UPDATE SET completed=excluded.completed',
        ).run(collector, now);
      }
      this.store.changed();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  rename(collector: string, id: string, name: string) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db
        .prepare(
          `INSERT INTO session_names(collector,id,name) SELECT ?,?,?
         WHERE EXISTS (SELECT 1 FROM sessions WHERE collector=? AND id=?)
            OR EXISTS (SELECT 1 FROM tasks WHERE collector=? AND json_extract(json,'$.threadId')=?)
         ON CONFLICT(collector,id) DO UPDATE SET name=excluded.name`,
        )
        .run(collector, id, name, collector, id, collector, id);
      if (result.changes) this.store.changed();
      db.exec('COMMIT');
      return result.changes > 0;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  list(
    search: string,
    collector: string,
    archived: 'all' | 'yes' | 'no',
    cursor: { created: string; collector: string; id: string } | null,
    folder = '',
  ) {
    const folderPath =
      "COALESCE(NULLIF(json_extract(json,'$.cwd'),''), json_extract(json,'$.project'))";
    search = search.trim();
    const catalog = 'sessions LEFT JOIN session_names USING (collector,id)';
    const filter = `(?='' OR collector=?) AND (?='all' OR json_extract(json,'$.archived')=?) AND (?='' OR ${folderPath}=?) AND (?='' OR (COALESCE(name,'') || ' ' || json_extract(json,'$.title') || ' ' || json_extract(json,'$.preview') || ' ' || json_extract(json,'$.project') || ' ' || COALESCE(json_extract(json,'$.cwd'),'') || ' ' || id || ' ' || coalesce(json_extract(json,'$.source'),'') || ' ' || coalesce(json_extract(json,'$.subagent.nickname'),'') || ' ' || coalesce(json_extract(json,'$.subagent.path'),'') || ' ' || coalesce(json_extract(json,'$.subagent.parentThreadId'),'') || ' ' || COALESCE((SELECT json_extract(t.json,'$.title') FROM tasks t WHERE t.collector=sessions.collector AND json_extract(t.json,'$.threadId')=sessions.id ORDER BY t.created DESC LIMIT 1),'')) LIKE ? ESCAPE '\\')`;
    const args = [
      collector,
      collector,
      archived,
      archived === 'yes' ? 1 : 0,
      folder,
      folder,
      search,
      `%${search.replace(/[\\%_]/g, '\\$&')}%`,
    ];
    const total = Number(
      this.store.db.prepare(`SELECT COUNT(*) AS n FROM ${catalog} WHERE ${filter}`).get(...args)!.n,
    );
    const cursorFilter = cursor ? ' AND (created,collector,id) < (?,?,?)' : '';
    const rows = this.store.db
      .prepare(
        `SELECT * FROM ${catalog} WHERE ${filter}${cursorFilter} ORDER BY created DESC,collector DESC,id DESC LIMIT 41`,
      )
      .all(...args, ...(cursor ? [cursor.created, cursor.collector, cursor.id] : [])) as {
      collector: string;
      id: string;
      created: string;
      json: string;
      synced: string;
      name: string | null;
    }[];
    const sessions: SessionRow[] = rows.slice(0, 40).map((r) => {
      const task = this.store.db
        .prepare(
          "SELECT id,json_extract(json,'$.title') AS title FROM tasks WHERE collector=? AND json_extract(json,'$.threadId')=? ORDER BY created DESC LIMIT 1",
        )
        .get(r.collector, r.id);
      const saved = JSON.parse(r.json) as SavedSession;
      const title =
        task?.title && task.title !== 'Codex task'
          ? (task.title as string)
          : sessionTitle(
              saved.title.includes('<codex_status_reporting>') ? undefined : saved.title,
              saved.preview || saved.title,
            );
      return {
        ...saved,
        title: r.name ?? title,
        preview: userPrompt(saved.preview, true),
        collectorId: r.collector,
        syncedAt: r.synced,
        monitoredTaskId: (task?.id as string) ?? null,
      };
    });
    const last = rows[39];
    return {
      sessions,
      total,
      folders: this.store.db
        .prepare(
          `SELECT ${folderPath} AS path, COUNT(*) AS count FROM sessions
           WHERE (?='' OR collector=?) AND (?='all' OR json_extract(json,'$.archived')=?)
           GROUP BY ${folderPath} ORDER BY path COLLATE NOCASE, path`,
        )
        .all(collector, collector, archived, archived === 'yes' ? 1 : 0),
      nextCursor:
        rows.length > 40 ? { created: last.created, collector: last.collector, id: last.id } : null,
      syncs: this.store.db
        .prepare(
          'SELECT collector AS collectorId, completed AS completedAt FROM session_sync ORDER BY collector',
        )
        .all(),
    };
  }
  requestHistory(collector: string, session: string, cursor: HistoryCursor, refresh = false) {
    const db = this.store.db,
      now = Date.now();
    db.prepare('DELETE FROM history_jobs WHERE created<?').run(now - 10 * 60000);
    if (
      !db.prepare('SELECT id FROM sessions WHERE collector=? AND id=?').get(collector, session) &&
      !db
        .prepare(
          "SELECT id FROM tasks WHERE collector=? AND json_extract(json,'$.threadId')=? LIMIT 1",
        )
        .get(collector, session)
    )
      return null;
    const encoded = JSON.stringify(cursor);
    const existing = db
      .prepare(
        'SELECT id FROM history_jobs WHERE collector=? AND session=? AND cursor=? AND created>? ORDER BY created DESC LIMIT 1',
      )
      .get(collector, session, encoded, now - 30000);
    if (existing && !refresh) return { id: existing.id as string };
    if (
      Number(
        db.prepare('SELECT COUNT(*) AS n FROM history_jobs WHERE collector=?').get(collector)!.n,
      ) >= 100 ||
      Number(db.prepare('SELECT COUNT(*) AS n FROM history_jobs').get()!.n) >= 200
    )
      throw new Error('Too many history requests');
    const id = randomUUID();
    db.prepare(
      'INSERT INTO history_jobs(id,collector,session,cursor,created) VALUES (?,?,?,?,?)',
    ).run(id, collector, session, encoded, now);
    return { id };
  }
  poll(collector: string): HistoryJob[] {
    const db = this.store.db,
      now = Date.now();
    const jobs = db
      .prepare(
        'SELECT id,session,cursor FROM history_jobs WHERE collector=? AND result IS NULL AND error IS NULL AND created>? AND claimed<? ORDER BY created LIMIT 2',
      )
      .all(collector, now - 120000, now - 30000) as {
      id: string;
      session: string;
      cursor: string;
    }[];
    for (const j of jobs) db.prepare('UPDATE history_jobs SET claimed=? WHERE id=?').run(now, j.id);
    return jobs.map((j) => ({ id: j.id, sessionId: j.session, cursor: JSON.parse(j.cursor) }));
  }
  finish(collector: string, id: string, result: HistoryPage | null, error: string | null) {
    const done = this.store.db
      .prepare('UPDATE history_jobs SET result=?,error=? WHERE id=? AND collector=?')
      .run(result ? JSON.stringify(result) : null, error, id, collector);
    return Number(done.changes) > 0;
  }
  result(id: string) {
    const r = this.store.db
      .prepare('SELECT created,result,error FROM history_jobs WHERE id=?')
      .get(id);
    if (!r) return null;
    return {
      status: r.result
        ? 'ready'
        : r.error
          ? 'error'
          : Date.now() - Number(r.created) > 120000
            ? 'expired'
            : 'pending',
      page: r.result ? JSON.parse(r.result as string) : null,
      error: r.error ?? null,
    };
  }
}
