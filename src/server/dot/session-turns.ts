import type { DatabaseSync } from 'node:sqlite';
import { digest } from './binding.js';

// Keep the standalone response out of ordinary execution records. A task or
// thread can span many turns, including turns that did not originate in Dot.
export type SessionBinding = { scope: string; name: string; identity: string };
export function setupSessionTurns(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dot_session_turns(
      execution TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL,
      identity TEXT NOT NULL, reply TEXT
    );
    CREATE TABLE IF NOT EXISTS dot_session_answers(
      execution TEXT, decision TEXT, fingerprint TEXT NOT NULL, answeredAt INTEGER NOT NULL,
      PRIMARY KEY(execution,decision)
    );
    CREATE TABLE IF NOT EXISTS dot_session_actions(
      request TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, stopping TEXT UNIQUE, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS dot_session_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, execution TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL
    );
  `);
}

export function reserveSessionTurn(db: DatabaseSync, id: string, target: SessionBinding) {
  db.prepare('INSERT INTO dot_session_turns(execution,scope,target,identity) VALUES(?,?,?,?)').run(
    id,
    target.scope,
    target.name,
    target.identity,
  );
}

export function sessionNotice(db: DatabaseSync, id: string, kind: 'question' | 'finished') {
  db.prepare('INSERT INTO dot_session_events(execution,kind,at) VALUES(?,?,?)').run(
    id,
    kind,
    new Date().toISOString(),
  );
}

export const turnRef = (id: string) => 'turn-' + digest(id).slice(0, 32);
