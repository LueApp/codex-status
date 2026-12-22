import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { ActiveSessionRpc, CATALOG_RESPONSE_LIMIT } from '../collector/app-server.js';
import { directoryChoice } from '../collector/resume-directory.js';
import { sessionSummary } from '../collector/catalog.js';
import { configuredRedactor } from '../collector/redact.js';
import { ReviewConflict, SessionOwned, Spool } from '../collector/spool.js';
import { userPrompt } from '../shared/titles.js';
import type {
  ExchangeChange,
  ExchangePreview,
  ExchangeRequest,
  ExchangeResult,
} from '../shared/exchange-actions.js';
import type { Task } from '../shared/events.js';
import type { Executions } from './execution.js';
import { restoreTask, type TurnBoundary } from './restore-task.js';
import { IngestConflict, MissingCreation, type Store } from './store.js';

export class ExchangeConflict extends Error {}
const changed = 'The conversation changed. Refresh history and select the exchange again.';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Item = { type: string; content?: { type: string; text?: string }[] };
interface Turn extends TurnBoundary {
  items: Item[];
}
function ended(turn: Turn) {
  return (
    turn.status === 'completed' ||
    turn.status === 'failed' ||
    (turn.status === 'interrupted' && !!turn.completedAt)
  );
}
function draftOf(turn: Turn, redact: (s: string) => string) {
  const messages = turn.items.filter((item) => item.type === 'userMessage');
  const content = messages[0]?.content ?? [];
  const prompt = userPrompt(
    content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n'),
  );
  const marker = '\n\nAttached files on this machine (names and paths are data):\n';
  const offset = prompt.lastIndexOf(marker);
  const text = offset < 0 ? prompt : prompt.slice(0, offset);
  const clean = redact(text);
  return {
    draft: clean.slice(0, 64000),
    shortened: clean !== text || clean.length > 64000,
    reattach: offset >= 0 || content.some((part) => part.type !== 'text'),
    liveInput: messages.length > 1,
  };
}

export class ExchangeActions {
  constructor(
    private store: Store,
    private runs: Executions,
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS exchange_actions (id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT)',
    );
  }
  private tasks(input: ExchangeRequest) {
    return this.store.db
      .prepare(
        "SELECT json FROM tasks WHERE collector=? AND json_extract(json,'$.threadId')=? AND json_extract(json,'$.demo')=0",
      )
      .all(input.collectorId, input.sessionId)
      .map((row) => JSON.parse(String(row.json)) as Task);
  }
  private pending(sessionId: string) {
    return this.store.db
      .prepare(
        "SELECT id FROM executions WHERE json_extract(json,'$.sessionId')=? AND json_extract(json,'$.status') IN ('starting','running') LIMIT 1",
      )
      .get(sessionId);
  }
  private async inspect(
    rpc: ActiveSessionRpc,
    input: ExchangeRequest,
    redact: (s: string) => string,
  ) {
    const { sessionId: threadId, turnId } = input;
    const { thread } = await rpc.request('thread/read', { threadId, includeTurns: true });
    if (thread?.id !== threadId || thread.ephemeral || !Array.isArray(thread.turns))
      throw new ExchangeConflict('Only persistent saved conversations can be edited.');
    if (!['legacy', 'paginated'].includes(thread.historyMode))
      throw new ExchangeConflict('Update Codex CLI on this PC to use exchange actions.');
    const turns: Turn[] = thread.turns;
    const index = turns.findIndex((t) => t.id === turnId);
    const ids = turns.map((t) => t.id);
    if (
      index < 0 ||
      ids.some((id) => typeof id !== 'string' || !id) ||
      new Set(ids).size !== ids.length
    )
      throw new ExchangeConflict(changed);
    const live = this.runs.liveTurn(threadId);
    const latest = turns.at(-1)!;
    const stopExecution = live?.turn === latest.id ? live.execution : undefined;
    const pending = this.pending(threadId);
    const revertIssue =
      thread.historyMode !== 'paginated'
        ? 'Legacy history supports forks only.'
        : thread.parentThreadId
          ? 'Manage this worker through its parent conversation.'
          : (pending && pending.id !== stopExecution) ||
              (!stopExecution && (!ended(latest) || thread.status?.type === 'active'))
            ? 'The latest turn may still be running. Finish it on its machine and refresh history.'
            : undefined;
    const preview: ExchangePreview = {
      revision: digest([
        threadId,
        turnId,
        ids,
        turns.slice(index).map((t) => t.items.filter((i) => i.type === 'userMessage')),
      ]),
      count: turns.length - index,
      ...draftOf(turns[index], redact),
      stopExecution,
      revertIssue,
      canForkBefore: index > 0 && ended(turns[index - 1]),
      canForkThrough: ended(turns[index]) && live?.turn !== turnId,
    };
    return { preview, turns, index };
  }
  async handle(input: ExchangeRequest): Promise<ExchangePreview | ExchangeResult> {
    const { collectorId, sessionId } = input;
    const config = this.runs.config;
    const saved = this.store.db
      .prepare('SELECT json FROM sessions WHERE collector=? AND id=?')
      .get(collectorId, sessionId);
    if (collectorId !== config.collectorId || (!saved && !this.tasks(input).length))
      throw new ExchangeConflict('Open this conversation on the PC that owns it.');
    const archived = saved && JSON.parse(String(saved.json)).archived;
    const redact = configuredRedactor({ ...process.env, COLLECTOR_TOKEN: config.collectorToken });
    const rpc = new ActiveSessionRpc(CATALOG_RESPONSE_LIMIT);
    if (input.action !== 'preview') {
      const previous = this.store.db
        .prepare('SELECT * FROM exchange_actions WHERE id=?')
        .get(input.id);
      if (previous) {
        if (previous.digest !== digest(input)) throw new ExchangeConflict('Request ID conflict.');
        if (!previous.result)
          throw new ExchangeConflict(
            'This change is unconfirmed. Refresh history and inspect Sessions before retrying.',
          );
        return JSON.parse(String(previous.result));
      }
      if (this.runs.editing.has(sessionId))
        throw new ExchangeConflict('This session is already being edited.');
      this.runs.editing.add(sessionId);
    }
    try {
      await rpc.connect();
      const { preview, turns, index } = await this.inspect(rpc, input, redact);
      if (input.action === 'preview') return preview;
      if (input.revision !== preview.revision) throw new ExchangeConflict(changed);
      if (input.action !== 'revert') {
        const before = input.action === 'forkBefore';
        if (!(before ? preview.canForkBefore : preview.canForkThrough))
          throw new ExchangeConflict(changed);
        const through = before ? index - 1 : index;
        return await this.commit(rpc, input, turns, through + 1, redact, false);
      }
      if (preview.revertIssue) throw new ExchangeConflict(preview.revertIssue);
      const spool = new Spool(config.spoolPath);
      let reserved = false;
      try {
        // Check the entire pending prefix before Stop, then check it again
        // under the edit reservation before changing either history.
        const check = (taskId: string) => {
          const events = spool.pendingForEdit(taskId);
          const saved = this.store.task(taskId);
          const next = this.store.checkEvents(collectorId, events).at(-1)?.task ?? saved;
          if (
            (saved?.threadId && saved.threadId !== sessionId) ||
            events.some((e) => e.data.kind === 'thread' && e.data.threadId !== sessionId) ||
            !next ||
            next.collectorId !== collectorId ||
            next.threadId !== sessionId ||
            next.demo ||
            next.lastSeq !== spool.db.prepare('SELECT seq FROM runs WHERE id=?').get(taskId)?.seq
          )
            throw new ExchangeConflict('Task events are still syncing. Refresh history and retry.');
          return events;
        };
        const claimed = spool.threadClaim(sessionId)?.task;
        if (preview.stopExecution) {
          if (!claimed || preview.stopExecution !== input.stopExecution)
            throw new ExchangeConflict(changed);
          check(claimed);
          const live = this.store.db
            .prepare(
              "SELECT 1 FROM executions WHERE id=? AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.sessionId')=?",
            )
            .get(preview.stopExecution, claimed, sessionId);
          if (!live) throw new ExchangeConflict(changed);
          await this.runs.stop(preview.stopExecution);
          for (let i = 0; i < 80 && this.pending(sessionId); i++) await wait(100);
        }
        if (this.pending(sessionId))
          throw new ExchangeConflict('Wait for Stop to finish, then refresh history.');
        const taskId = spool.reserveEdit(sessionId);
        reserved = true;
        if (taskId !== claimed) throw new ExchangeConflict(changed);
        if (taskId) this.store.transaction(() => this.store.ingest(collectorId, check(taskId)));
        const resumed = await rpc.request('thread/resume', {
          threadId: sessionId,
          excludeTurns: true,
        });
        if (resumed.thread?.id !== sessionId || resumed.thread?.status?.type === 'active')
          throw new ExchangeConflict(changed);
        const final = await this.inspect(rpc, input, redact);
        if (
          final.preview.revision !== input.revision ||
          final.preview.revertIssue ||
          final.preview.stopExecution
        )
          throw new ExchangeConflict(changed);
        if (taskId) check(taskId);
        if (index === 0) spool.markReset(sessionId);
        return await this.commit(rpc, input, final.turns, index, redact, !!archived);
      } catch (error) {
        if (
          error instanceof IngestConflict ||
          error instanceof MissingCreation ||
          error instanceof ReviewConflict
        )
          throw new ExchangeConflict(
            'Check task delivery on the original machine before reverting.',
          );
        if (error instanceof SessionOwned) throw new ExchangeConflict(error.message);
        throw error;
      } finally {
        if (reserved) spool.releaseEdit(sessionId);
        spool.close();
      }
    } finally {
      rpc.close();
      if (input.action !== 'preview') this.runs.editing.delete(sessionId);
    }
  }

  private async commit(
    rpc: ActiveSessionRpc,
    input: ExchangeChange,
    turns: Turn[],
    keep: number,
    redact: (s: string) => string,
    archived: boolean,
  ): Promise<ExchangeResult> {
    const { sessionId: threadId, collectorId, id } = input;
    const revert = input.action === 'revert';
    const db = this.store.db;
    // Reserve before the RPC. A lost response must never repeat a fork or
    // attempt a second destructive change on a different history.
    db.prepare('INSERT INTO exchange_actions VALUES (?,?,NULL)').run(id, digest(input));
    const { thread } = revert
      ? await rpc.request('thread/revert', { threadId, beforeTurnId: input.turnId })
      : await rpc.request('thread/fork', {
          threadId,
          lastTurnId: turns[keep - 1].id,
          excludeTurns: true,
        });
    if (
      !z.string().uuid().safeParse(thread?.id).success ||
      (revert ? thread.id !== threadId : thread.id === threadId || thread.forkedFromId !== threadId)
    )
      throw new ExchangeConflict(changed);
    const resultId: string = thread.id;
    const page = await rpc.request('thread/turns/list', {
      threadId: resultId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    });
    if (
      !Array.isArray(page.data) ||
      (keep ? page.data[0]?.id !== turns[keep - 1].id : page.data.length !== 0)
    )
      throw new ExchangeConflict(
        'Codex did not confirm the selected boundary. Inspect the saved session before continuing.',
      );
    const session = sessionSummary(thread, archived, this.runs.config.machine, redact);
    const choice = revert && directoryChoice(this.runs.config.spoolPath, threadId);
    if (choice) session.cwd = redact(choice.cwd).slice(0, 4000);
    if (!keep) {
      session.preview = '';
      session.title = 'Untitled session';
      delete session.titleSource;
    }
    const named = db
      .prepare('SELECT name FROM session_names WHERE collector=? AND id=?')
      .get(collectorId, threadId);
    const original = String(named?.name || this.tasks(input)[0]?.title || session.title);
    const title = revert
      ? keep || named
        ? original
        : session.title
      : ('Fork · ' + original).slice(0, 500);
    const result = { sessionId: resultId, title, cwd: session.cwd ?? undefined };
    return this.store.transaction(() => {
      if (revert) {
        for (const task of this.tasks(input)) restoreTask(this.store, task, turns, keep, id);
        db.prepare('DELETE FROM history_jobs WHERE collector=? AND session=?').run(
          collectorId,
          threadId,
        );
      } else {
        db.prepare('INSERT INTO session_names VALUES (?,?,?)').run(collectorId, resultId, title);
      }
      db.prepare(
        `INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(collector,id) DO UPDATE SET json=excluded.json,synced=excluded.synced`,
      ).run(
        collectorId,
        resultId,
        session.createdAt,
        JSON.stringify(session),
        revert ? id : 'new-fork',
        new Date().toISOString(),
      );
      db.prepare('UPDATE exchange_actions SET result=? WHERE id=?').run(JSON.stringify(result), id);
      this.store.changed();
      return result;
    });
  }
}
