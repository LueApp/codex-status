import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

// Disposable demo database only. No session, production service or worker credential.
export function fixture(path: string, block = false) {
  const fresh = !existsSync(path);
  if (fresh && block) throw Error('Start demo first');
  const db = new DatabaseSync(path, { timeout: 1500 });
  try {
    db.exec('BEGIN IMMEDIATE');
    if (fresh) {
      db.exec(`CREATE TABLE demo_only(id TEXT PRIMARY KEY);
        INSERT INTO demo_only VALUES('dot-status-fixture-v1');
        CREATE TABLE coord_groups(id TEXT PRIMARY KEY,coordinator TEXT,active INTEGER,paused INTEGER);
        INSERT INTO coord_groups VALUES('sandbox','lead',1,0);
        CREATE TABLE coord_messages(seq INTEGER PRIMARY KEY,gid TEXT,kind TEXT,task TEXT,revision INTEGER,
          sender TEXT,recipient TEXT,payload TEXT,state TEXT,accepted INTEGER,enqueued INTEGER);`);
    }
    if (!db.prepare("SELECT 1 FROM demo_only WHERE id='dot-status-fixture-v1'").get())
      throw Error('Wrong demo database');
    if (fresh || block) {
      const revision =
        1 +
        Number(db.prepare('SELECT coalesce(max(revision),0) AS n FROM coord_messages').get()!.n);
      db.prepare(
        `INSERT INTO coord_messages VALUES
        (NULL,'sandbox','assignment','EXHIBIT',?,'lead','worker','example','ended',?,?),
        (NULL,'sandbox','report','EXHIBIT',?,'worker','lead',?,'ended',0,?)`,
      ).run(
        revision,
        block ? 0 : 1,
        Date.now(),
        revision,
        JSON.stringify({ status: block ? 'blocked' : 'ready' }),
        Date.now(),
      );
      console.info('Synthetic EXHIBIT revision ' + revision + (block ? ' blocked' : ' accepted'));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
