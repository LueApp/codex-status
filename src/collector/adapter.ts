import type { EventData } from '../shared/events.js';
import { sanitize } from './redact.js';
import { parsePlanReport } from './plan-report.js';
import { progressEvent } from './progress-event.js';

// Only this file knows the codex exec JSONL item/event vocabulary.
export interface EventAdapter {
  parse(raw: unknown, redact?: (text: string) => string): EventData[];
}
export class ExecAdapter implements EventAdapter {
  constructor(
    private captureOutput = false,
    private maxOutput = 4000,
    private planRunId?: string,
  ) {}
  parse(raw: unknown, redact = (text: string) => text): EventData[] {
    if (!raw || typeof raw !== 'object') return [];
    const original = raw as Record<string, any>;
    // Read protocol framing before redaction; report contents are redacted before
    // truncation/upload. Other event types can never become message-based plans.
    if (
      this.planRunId &&
      original.type === 'item.completed' &&
      original.item?.type === 'agent_message' &&
      typeof original.item.text === 'string'
    ) {
      const report = parsePlanReport(original.item.text, this.planRunId);
      if (report && !report.invalid) {
        const events: EventData[] = [
          {
            kind: 'plan',
            source: 'message',
            milestones: report.milestones.map((m) => ({
              text: redact(m.text).slice(0, 500),
              completed: m.completed,
            })),
          },
        ];
        if (report.remainingText) events.push(progressEvent(report.remainingText, redact));
        return events;
      }
      if (report?.invalid)
        return [
          {
            kind: 'notice',
            text: 'Codex emitted an invalid structured plan report. Its text was kept, but no milestones were inferred.',
          },
          progressEvent(original.item.text, redact),
        ];
    }
    const e = sanitize(raw, redact) as Record<string, any>;
    const str = (v: unknown, max = 8000) => (typeof v === 'string' ? v.slice(0, max) : '');
    if (e.type === 'thread.started') return [{ kind: 'thread', threadId: str(e.thread_id, 500) }];
    if (e.type === 'turn.started') return [{ kind: 'started' }];
    if (e.type === 'turn.completed') return [{ kind: 'turn-ended', failed: false }];
    if (e.type === 'turn.failed')
      return [
        { kind: 'turn-ended', failed: true, message: str(e.error?.message) || 'Codex turn failed' },
      ];
    if (e.type === 'error')
      return [{ kind: 'error', text: str(e.message) || 'Codex reported an error' }];
    if (
      !['item.started', 'item.updated', 'item.completed'].includes(e.type) ||
      !e.item ||
      typeof e.item !== 'object'
    )
      return [];
    const i = e.item;
    switch (i.type) {
      case 'agent_message':
        return e.type === 'item.completed'
          ? [progressEvent(typeof i.text === 'string' ? i.text : '')]
          : [];
      case 'command_execution': {
        const output = typeof i.aggregated_output === 'string' ? i.aggregated_output : '';
        return [
          {
            kind: 'command',
            itemId: str(i.id, 500),
            command: str(i.command, 4000),
            output: this.captureOutput ? str(output, this.maxOutput) : '',
            truncated: output.length > (this.captureOutput ? this.maxOutput : 0),
            status: str(i.status, 500),
            exitCode: Number.isInteger(i.exit_code) ? i.exit_code : null,
          },
        ];
      }
      case 'file_change':
        return [
          {
            kind: 'files',
            status: str(i.status, 500),
            changes: Array.isArray(i.changes)
              ? i.changes
                  .slice(0, 100)
                  .map((c: any) => ({ path: str(c?.path, 500), kind: str(c?.kind, 500) }))
              : [],
          },
        ];
      case 'todo_list':
        if (
          !Array.isArray(i.items) ||
          i.items.length === 0 ||
          !i.items.every(
            (m: any) =>
              typeof m?.text === 'string' && m.text.trim() && typeof m.completed === 'boolean',
          )
        )
          return [];
        return [
          {
            kind: 'plan',
            milestones: i.items
              .slice(0, 50)
              .map((m: any) => ({ text: str(m.text, 500), completed: m.completed })),
          },
        ];
      case 'error':
        return [{ kind: 'error', text: str(i.message) || 'Codex item error' }];
      // Reasoning, tool arguments/results, environment and raw diffs are intentionally omitted.
      default:
        return [];
    }
  }
}

// Reject oversize JSONL lines without accumulating arbitrarily large command output.
export async function* boundedLines(
  stream: AsyncIterable<Buffer | string>,
  maxBytes = 1024 * 1024,
): AsyncGenerator<string | null> {
  let parts: Buffer[] = [],
    size = 0,
    dropping = false;
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > maxBytes) {
        dropping = true;
        parts = [];
      }
      if (!dropping) parts.push(part);
      if (end < 0) break;
      yield dropping ? null : Buffer.concat(parts).toString('utf8');
      parts = [];
      size = 0;
      dropping = false;
      offset = end + 1;
    }
  }
  if (size) yield dropping ? null : Buffer.concat(parts).toString('utf8');
}
