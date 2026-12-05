import { type WorkerActivity, sessionIdSchema } from '../shared/sessions.js';
import { extractTimeRemaining } from '../shared/time-remaining.js';
import type { CatalogRpc } from './app-server.js';

function timestamp(value: unknown, scale: number) {
  if (typeof value !== 'number' || value <= 0) return null;
  const date = new Date(value * scale);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// Sequence and authorship come from the native item envelope. Ignore requests,
// tool output, messages from an earlier turn, and estimates quoted as examples.
async function readEstimate(
  rpc: Pick<CatalogRpc, 'request'>,
  threadId: string,
  turnId: string,
  redact: (s: string) => string,
) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 3; page++) {
    const result = await rpc.request('thread/items/list', {
      threadId,
      turnId,
      cursor,
      limit: 16,
      sortDirection: 'desc',
      deferOutput: { commandExecution: true, mcpToolCall: true },
    });
    if (!Array.isArray(result?.data)) return;
    for (const entry of result.data) {
      if (
        entry?.turnId !== turnId ||
        entry.item?.type !== 'agentMessage' ||
        typeof entry.item.text !== 'string'
      )
        continue;
      const reported = extractTimeRemaining(entry.item.text);
      if (reported)
        return {
          text: redact(reported).slice(0, 240),
          reportedAt: timestamp(
            entry.completedAtMs ??
              entry.item.completedAtMs ??
              entry.startedAtMs ??
              entry.item.startedAtMs,
            1,
          ),
        };
    }
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor))
      return;
    cursor = result.nextCursor;
    seen.add(result.nextCursor);
  }
}

function activeState(flags: string[] = []): LiveWorkerStatus['state'] {
  if (flags.includes('waitingOnUserInput')) return 'waitingForInput';
  if (flags.includes('waitingOnApproval')) return 'waitingForApproval';
  return 'running';
}

export async function readWorkerActivity(
  rpc: Pick<CatalogRpc, 'request'>,
  thread: { id: string; status?: { type?: string; activeFlags?: string[] } },
  redact: (s: string) => string,
  live?: LiveWorkerStatus,
): Promise<WorkerActivity> {
  const checkedAt = new Date().toISOString();
  const localActive = thread.status?.type === 'active';
  const observed = live && Date.now() - Date.parse(live.checkedAt) <= 60000 ? live : undefined;
  const liveState = localActive ? activeState(thread.status?.activeFlags) : observed?.state;
  const liveTime = localActive ? checkedAt : observed?.checkedAt;
  let result;
  try {
    result = await rpc.request('thread/turns/list', {
      threadId: thread.id,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    });
  } catch {
    return { state: liveState ?? 'unknown', checkedAt: liveTime ?? checkedAt };
  }
  const turn = result?.data?.[0];
  if (!turn || !sessionIdSchema.safeParse(turn.id).success) {
    const empty = Array.isArray(result?.data) && result.data.length === 0;
    return { state: liveState ?? (empty ? 'noTurn' : 'unknown'), checkedAt: liveTime ?? checkedAt };
  }
  const endedAt = timestamp(turn.completedAt, 1000);
  if (endedAt) {
    // The owner may already be running the next turn before it appears in history.
    if (liveState && liveTime && (localActive || Date.parse(liveTime) > Date.parse(endedAt) + 999))
      return { state: liveState, checkedAt: liveTime };
    const terminal = ['completed', 'interrupted', 'failed'].includes(turn.status);
    return { state: terminal ? turn.status : 'unknown', checkedAt, turnId: turn.id, endedAt };
  }
  // A separate App Server can reconstruct an unfinished turn as "interrupted".
  // Without an end timestamp that is an open record, not proof of interruption.
  const startedAt = timestamp(turn.startedAt, 1000);
  const currentLive = liveTime && (!startedAt || liveTime >= startedAt) ? liveState : undefined;
  const state = currentLive ?? (turn.status === 'inProgress' ? 'running' : 'open');
  const estimate = await readEstimate(rpc, thread.id, turn.id, redact).catch(() => undefined);
  return {
    state,
    checkedAt: currentLive && liveTime ? liveTime : checkedAt,
    turnId: turn.id,
    ...(estimate ? { estimate } : {}),
  };
}

// Runtime status belongs to the App Server that owns the parent. Request a
// bounded indexed snapshot while a monitored parent is using native workers.
export interface LiveWorkerStatus {
  state: 'running' | 'waitingForInput' | 'waitingForApproval';
  checkedAt: string;
}

export async function readActiveChildren(rpc: Pick<CatalogRpc, 'request'>, parent: string) {
  const result = await rpc.request('thread/list', {
    parentThreadId: parent,
    sourceKinds: ['subAgentThreadSpawn'],
    modelProviders: [],
    useStateDbOnly: true,
    limit: 100,
    sortKey: 'updated_at',
    sortDirection: 'desc',
  });
  if (!Array.isArray(result?.data)) throw new Error('Unsupported native worker status response');
  const children: Record<string, LiveWorkerStatus['state']> = Object.create(null);
  for (const child of result.data) {
    if (
      (child.parentThreadId ?? child.source?.subAgent?.thread_spawn?.parent_thread_id) !== parent ||
      !sessionIdSchema.safeParse(child.id).success ||
      child.status?.type !== 'active'
    )
      continue;
    children[child.id] = activeState(child.status.activeFlags);
  }
  return children;
}
