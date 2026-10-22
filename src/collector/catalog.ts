import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CatalogRpc } from './app-server.js';
import { SessionSettingsReader } from './session-settings.js';
import { SessionMetricsReader } from './session-metrics.js';
import { sanitize } from './redact.js';
import { sessionTitle, userPrompt } from '../shared/titles.js';
import {
  sessionSchema,
  type SavedSession,
  type HistoryCursor,
  type HistoryPage,
} from '../shared/sessions.js';

export const ALL_SESSION_SOURCES = [
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown',
];
const at = (seconds: unknown) =>
  typeof seconds === 'number' && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null;
export function sessionSummary(
  raw: any,
  archived: boolean,
  machine: string,
  redact: (text: string) => string,
): SavedSession {
  const preview = redact(userPrompt(typeof raw.preview === 'string' ? raw.preview : '', true));
  const name = redact(userPrompt(typeof raw.name === 'string' ? raw.name : ''));
  return sessionSchema.parse({
    id: raw.id,
    title: sessionTitle(name, preview),
    preview: preview.slice(0, 1000),
    project: redact(
      basename(typeof raw.cwd === 'string' ? raw.cwd : '') || 'Unknown project',
    ).slice(0, 500),
    cwd: typeof raw.cwd === 'string' ? redact(raw.cwd).slice(0, 4000) : null,
    machine,
    source: typeof raw.source === 'string' ? raw.source : 'subAgent',
    createdAt: at(raw.createdAt) ?? new Date(0).toISOString(),
    updatedAt: at(raw.updatedAt) ?? new Date(0).toISOString(),
    archived,
  });
}

// Installed 0.128.0 can page turn metadata, but may omit items there. thread/read is the
// verified history source; we bound its response and page the selected text locally.
export function historyPage(
  raw: any,
  cursor: HistoryCursor,
  redact: (text: string) => string,
  captureOutput: boolean,
  maxOutput = 4000,
): HistoryPage {
  const turns = Array.isArray(raw?.thread?.turns) ? [...raw.thread.turns].reverse() : [];
  const entries: HistoryPage['entries'] = [];
  const requests: NonNullable<HistoryPage['requests']> = [];
  let turnIndex = cursor.turn,
    itemIndex = cursor.item;
  if (cursor.turnId) {
    turnIndex = turns.findIndex((t: any) => t?.id === cursor.turnId);
    if (turnIndex < 0) throw new Error('Stored history changed; reload the newest page');
    if (cursor.itemId) {
      itemIndex = [...(turns[turnIndex].items ?? [])]
        .reverse()
        .findIndex((i: any) => i?.id === cursor.itemId);
      if (itemIndex < 0) throw new Error('Stored history changed; reload the newest page');
    }
  }
  let bytes = 0;
  const clean = (value: unknown, limit = 8000) =>
    redact(typeof value === 'string' ? value : '').slice(0, limit);
  scan: while (turnIndex < turns.length && entries.length < 40) {
    const turn = turns[turnIndex];
    const items = Array.isArray(turn.items) ? [...turn.items].reverse() : [];
    while (itemIndex < items.length && entries.length < 40) {
      const item = items[itemIndex++];
      if (!item || typeof item !== 'object') continue;
      let kind: HistoryPage['entries'][number]['kind'] | null = null,
        text = '',
        output: string | undefined;
      let truncated = false;
      switch (item.type) {
        case 'userMessage':
          kind = 'user';
          text = (Array.isArray(item.content) ? item.content : [])
            .filter((v: any) => v?.type === 'text')
            .map((v: any) => v.text)
            .join('\n');
          text = userPrompt(text);
          break;
        case 'agentMessage':
          kind = 'assistant';
          text = item.text ?? '';
          break;
        case 'plan':
          kind = 'plan';
          text = item.text ?? '';
          break;
        case 'commandExecution':
          kind = 'command';
          text = item.command ?? '';
          output = captureOutput ? clean(item.aggregatedOutput, maxOutput) : '';
          truncated =
            typeof item.aggregatedOutput === 'string' &&
            item.aggregatedOutput.length > output.length;
          break;
        case 'fileChange':
          kind = 'files';
          text = (Array.isArray(item.changes) ? item.changes : [])
            .slice(0, 100)
            .map(
              (c: any) =>
                `${typeof c?.kind === 'string' ? c.kind : (c?.kind?.type ?? 'change')} ${c?.path ?? ''}`,
            )
            .join('\n');
          break;
        default:
          continue;
      }
      if (typeof text !== 'string') text = '';
      const entry = {
        id: clean(item.id, 500),
        turnId: clean(turn.id, 200),
        kind: kind!,
        text: clean(text),
        output,
        at: at(turn.completedAt ?? turn.startedAt),
        status: clean(item.status ?? turn.status, 100),
        truncated: truncated || text.length > 8000,
      };
      let requestMetadata: NonNullable<HistoryPage['requests']>[number] | undefined;
      if (!requests.some((request) => request.turnId === entry.turnId)) {
        const request = (Array.isArray(turn.items) ? turn.items : []).find(
          (candidate: any) => candidate?.type === 'userMessage',
        );
        const text = userPrompt(
          (Array.isArray(request?.content) ? request.content : [])
            .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
            .map((part: any) => part.text)
            .join('\n'),
        );
        const redacted = redact(text);
        requestMetadata = {
          turnId: entry.turnId,
          text: redacted.slice(0, 8000),
          truncated: redacted.length > 8000,
        };
      }
      const size =
        Buffer.byteLength(JSON.stringify(entry)) +
        (requestMetadata ? Buffer.byteLength(JSON.stringify(requestMetadata)) : 0);
      if (bytes + size > 700 * 1024 && entries.length) {
        itemIndex--;
        break scan;
      }
      bytes += size;
      entries.push(entry);
      if (requestMetadata) requests.push(requestMetadata);
    }
    if (itemIndex >= items.length) {
      turnIndex++;
      itemIndex = 0;
    }
  }
  const nextTurn = turns[turnIndex];
  const nextItem = nextTurn ? [...(nextTurn.items ?? [])].reverse()[itemIndex] : null;
  return {
    entries,
    requests,
    nextCursor:
      turnIndex < turns.length
        ? {
            turn: turnIndex,
            item: itemIndex,
            turnId: nextTurn.id,
            ...(nextItem?.id ? { itemId: nextItem.id } : {}),
          }
        : null,
    readAt: new Date().toISOString(),
  };
}

export class SessionCatalog {
  readonly rpc: CatalogRpc;
  private settings = new SessionSettingsReader();
  private metrics = new SessionMetricsReader();
  constructor(
    private machine: string,
    private redact: (text: string) => string,
    env?: NodeJS.ProcessEnv,
  ) {
    this.rpc = new CatalogRpc(env);
  }
  async *scan() {
    await this.rpc.connect();
    const scanId = randomUUID();
    for (const archived of [false, true]) {
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      do {
        const result: any = await this.rpc.request('thread/list', {
          cursor,
          limit: 100,
          modelProviders: [],
          sourceKinds: ALL_SESSION_SOURCES,
          archived,
          sortKey: 'created_at',
          sortDirection: 'desc',
        });
        if (!Array.isArray(result?.data))
          throw new Error('Unsupported Codex session list response');
        const sessions: SavedSession[] = result.data.map((raw: any) => {
          const settings = this.settings.read(raw);
          return {
            ...sessionSummary(raw, archived, this.machine, this.redact),
            ...(settings?.workingDirectory ? { cwd: this.redact(settings.workingDirectory) } : {}),
            modelSettings: sanitize(settings, this.redact),
            metrics: this.metrics.read(raw),
          };
        });
        for (let offset = 0; offset < sessions.length; offset += 50)
          yield { scanId, sessions: sessions.slice(offset, offset + 50), final: false };
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;
        if (cursor && seenCursors.has(cursor))
          throw new Error('Codex repeated a session list cursor');
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
    }
    yield { scanId, sessions: [], final: true };
  }
  async history(
    sessionId: string,
    cursor: HistoryCursor,
    captureOutput: boolean,
    maxOutput: number,
  ) {
    await this.rpc.connect();
    const raw = await this.rpc.request('thread/read', { threadId: sessionId, includeTurns: true });
    return {
      ...historyPage(raw, cursor, this.redact, captureOutput, maxOutput),
      metrics: this.metrics.read(raw?.thread),
    };
  }
  close() {
    this.rpc.close();
  }
}
