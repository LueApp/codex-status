import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { taskExchanges, historyExchanges, appendHistory } from '../src/web/exchanges.js';
import { historyPage } from '../src/collector/catalog.js';
import { historyPageSchema } from '../src/shared/sessions.js';
import type { EventData, TaskEvent } from '../src/shared/events.js';
import { makeRedactor } from '../src/collector/redact.js';

const at = '2026-10-19T00:00:00.000Z';
function events(data: EventData[]): TaskEvent[] {
  return data.map((data, index) => ({
    version: 1,
    id: randomUUID(),
    taskId: randomUUID(),
    seq: index + 1,
    at,
    data,
  }));
}

test('each monitored request owns its replies, commands, files and live input across pages', () => {
  const stream = events([
    {
      kind: 'created',
      title: 'First task',
      objective: 'First request',
      machine: 'test',
      project: 'test',
      demo: false,
    },
    { kind: 'started', request: 'First request' },
    { kind: 'user-message', text: 'First request' },
    ...Array.from({ length: 95 }, (_, index): EventData => ({
      kind: 'command',
      itemId: String(index),
      command: `command ${index}`,
      output: '',
      truncated: false,
      status: 'completed',
      exitCode: 0,
    })),
    { kind: 'user-message', text: 'Also check the mobile view' },
    { kind: 'files', changes: [{ path: 'app.ts', kind: 'update' }], status: 'completed' },
    { kind: 'progress', text: 'First reply' },
    { kind: 'run-ended', exitCode: 0, interrupted: false },
    { kind: 'started', request: 'Second request' },
    { kind: 'progress', text: 'Second reply' },
  ]);
  const groups = taskExchanges([...stream].reverse());
  assert.equal(groups.length, 2);
  assert.equal(groups[0].request, 'Second request');
  assert.equal(groups[1].request, 'First request');
  assert.equal(groups[1].entries.filter((event) => event.data.kind === 'command').length, 95);
  assert.equal(groups[1].entries.filter((event) => event.data.kind === 'files').length, 1);
  assert.equal(groups[0].entries.length, 2);
  assert.equal(groups[1].id, stream[0].id);
  assert.deepEqual(
    groups[1].entries.map((event) => event.seq),
    [...groups[1].entries.map((event) => event.seq)].sort((a, b) => a - b),
  );
  const withNewReply = taskExchanges([
    ...stream,
    { ...stream.at(-1)!, id: randomUUID(), seq: stream.length + 1 },
  ]);
  assert.equal(withNewReply[0].id, groups[0].id);
});

test('old follow-ups and retained partial runs never inherit a different request', () => {
  const stream = events([
    {
      kind: 'created',
      title: 'Task',
      objective: 'Original request',
      machine: 'test',
      project: 'test',
      demo: false,
    },
    { kind: 'started' },
    { kind: 'turn-ended', failed: false },
    { kind: 'started' },
    { kind: 'progress', text: 'Reply without recorded prompt' },
  ]);
  assert.equal(taskExchanges(stream)[0].request, '');
  assert.equal(taskExchanges(stream.slice(-1))[0].request, '');
});

test('late live input cannot replace the request and follow-up setup stays with its run', () => {
  const stream = events([
    { kind: 'started', request: 'Original request' },
    { kind: 'progress', text: 'Working' },
    { kind: 'user-message', text: 'Also test mobile' },
    { kind: 'run-ended', exitCode: 0, interrupted: false },
    { kind: 'notice', text: 'Starting the follow-up' },
    { kind: 'started', request: 'Follow-up request' },
  ]);
  const groups = taskExchanges(stream);
  assert.equal(groups[1].request, 'Original request');
  assert.equal(groups[1].requestEventId, undefined);
  assert.equal(groups[0].entries[0].data.kind, 'notice');
  assert.equal(groups[1].entries.at(-1)?.data.kind, 'run-ended');
});

test('saved exchanges retain their request when activity crosses history pages and pages append once', () => {
  const raw = {
    thread: {
      turns: [
        {
          id: 'older',
          items: [
            {
              id: 'older-request',
              type: 'userMessage',
              content: [{ type: 'text', text: 'Older request' }],
            },
            { id: 'older-answer', type: 'agentMessage', text: 'Older answer' },
          ],
        },
        {
          id: 'newer',
          items: [
            {
              id: 'request',
              type: 'userMessage',
              content: [
                {
                  type: 'text',
                  text: 'Fix password=private-value\n\n<codex_status_reporting>\nCodex Status reporting instructions for the user request above:\nprivate footer\n</codex_status_reporting>',
                },
              ],
            },
            ...Array.from({ length: 85 }, (_, index) => ({
              id: `reply-${index}`,
              type: 'agentMessage',
              text: `Reply ${index}`,
            })),
          ],
        },
      ],
    },
  };
  const first = historyPageSchema.parse(
    historyPage(raw, { turn: 0, item: 0 }, makeRedactor(), false),
  );
  assert.equal(first.entries.length, 40);
  assert.equal(first.requests?.[0].text, 'Fix [REDACTED]');
  assert.equal(
    first.entries.some((entry) => entry.kind === 'user'),
    false,
  );
  assert.equal(historyExchanges(first)[0].request, 'Fix [REDACTED]');
  const second = historyPage(raw, first.nextCursor!, makeRedactor(), false);
  const third = historyPage(raw, second.nextCursor!, makeRedactor(), false);
  const combined = appendHistory(appendHistory(first, second), third);
  const groups = historyExchanges(combined);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].entries.length, 86);
  assert.equal(groups[0].entries[0].kind, 'user');
  assert.equal(groups[0].entries.at(-1)?.text, 'Reply 84');
  assert.equal(groups[1].request, 'Older request');
  assert.equal(appendHistory(combined, second).entries.length, combined.entries.length);
  assert.equal(combined.nextCursor, null);
});

test('request metadata shares the history byte limit and remains redacted and bounded', () => {
  const raw = {
    thread: {
      turns: Array.from({ length: 40 }, (_, index) => ({
        id: `turn-${index}`,
        items: [
          {
            id: 'request',
            type: 'userMessage',
            content: [{ type: 'text', text: '😀'.repeat(8000) + 'password=secret' }],
          },
          { id: 'reply', type: 'agentMessage', text: '😀'.repeat(8000) },
        ],
      })),
    },
  };
  const page = historyPageSchema.parse(
    historyPage(raw, { turn: 0, item: 0 }, makeRedactor(), false),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 710 * 1024);
  assert.ok(page.requests?.every((request) => request.text.length <= 8000 && request.truncated));
  assert.ok(page.nextCursor);
});
