import type { TaskEvent } from '../shared/events.js';
import type { HistoryPage } from '../shared/sessions.js';
import { userPrompt } from '../shared/titles.js';

export interface Exchange<T> {
  id: string;
  request: string;
  at: string | null;
  entries: T[];
  requestEventId?: string;
}

// The task stream is bounded by server retention. Sort before grouping so that
// replies never move to a different request when the newest page changes.
export function taskExchanges(events: TaskEvent[]): Exchange<TaskEvent>[] {
  const groups: Exchange<TaskEvent>[] = [];
  let current: Exchange<TaskEvent> | undefined;
  let started = false;
  let ended = false;
  let userSeen = false;
  let responded = false;
  let endedIndex = 0;
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = event.data;
    if (!current || data.kind === 'created' || (data.kind === 'started' && (started || ended))) {
      const setup =
        data.kind === 'started' && ended && current ? current.entries.splice(endedIndex) : [];
      current = { id: event.id, request: '', at: event.at, entries: setup };
      groups.push(current);
      started = ended = userSeen = false;
      responded = false;
    }
    if (data.kind === 'created') current.request = data.objective;
    if (data.kind === 'started') {
      started = true;
      if (data.request) current.request = userPrompt(data.request);
    }
    if (data.kind === 'user-message' && !userSeen && !responded) {
      current.request = userPrompt(data.text);
      current.requestEventId = event.id;
      userSeen = true;
    }
    current.entries.push(event);
    if (['progress', 'input', 'command', 'files', 'report', 'plan'].includes(data.kind))
      responded = true;
    if (data.kind === 'run-ended' || data.kind === 'turn-ended') {
      ended = true;
      endedIndex = current.entries.length;
    }
  }
  return groups.reverse();
}

export function historyExchanges(page: HistoryPage): Exchange<HistoryPage['entries'][number]>[] {
  const groups = new Map<string, Exchange<HistoryPage['entries'][number]>>();
  for (const entry of page.entries) {
    const id = entry.turnId || `unknown:${entry.id}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        request: page.requests?.find((request) => request.turnId === entry.turnId)?.text ?? '',
        at: entry.at,
        entries: [],
      };
      groups.set(id, group);
    }
    group.entries.unshift(entry);
    if (!group.request && entry.kind === 'user') group.request = userPrompt(entry.text);
  }
  return [...groups.values()];
}

export function appendHistory(current: HistoryPage | null, older: HistoryPage): HistoryPage {
  if (!current) return older;
  const entries = new Map(
    current.entries.map((entry) => [JSON.stringify([entry.turnId, entry.id]), entry]),
  );
  for (const entry of older.entries) entries.set(JSON.stringify([entry.turnId, entry.id]), entry);
  const requests = new Map(current.requests?.map((request) => [request.turnId, request]));
  for (const request of older.requests ?? []) requests.set(request.turnId, request);
  return { ...older, entries: [...entries.values()], requests: [...requests.values()] };
}
