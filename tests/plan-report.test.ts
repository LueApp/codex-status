import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ExecAdapter } from '../src/collector/adapter.js';
import { Store } from '../src/server/store.js';
import type { EventData, TaskEvent } from '../src/shared/events.js';

const token = randomUUID();
const packet = (milestones: unknown, id = token) =>
  `<codex_status_plan run="${id}">\n${JSON.stringify({ milestones })}\n</codex_status_plan>`;
const message = (text: string) => ({
  type: 'item.completed',
  item: { type: 'agent_message', text },
});
test('explicit fallback plans become milestones and leave clean human progress messages', () => {
  const adapter = new ExecAdapter(false, 4000, token);
  const plan = [{ text: 'Check the feature', completed: false }];
  assert.deepEqual(
    adapter.parse(message(`Starting the check.\n${packet(plan)}\nNo input needed.`)),
    [
      { kind: 'plan', source: 'message', milestones: plan },
      { kind: 'progress', text: 'Starting the check.\n\nNo input needed.' },
    ],
  );
  assert.deepEqual(
    adapter.parse(message(packet([{ text: 'private-path', completed: true }])), (s) =>
      s.replaceAll('private-path', '[REDACTED]'),
    ),
    [{ kind: 'plan', source: 'message', milestones: [{ text: '[REDACTED]', completed: true }] }],
  );
});
test('protocol identification precedes redaction, while contents are redacted before truncation', () => {
  const adapter = new ExecAdapter(true, 10, token);
  const uuidRedactor = (s: string) =>
    s.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g, '[REDACTED]');
  const plan = adapter.parse(
    message(packet([{ text: `Check ${randomUUID()}`, completed: false }])),
    uuidRedactor,
  )[0];
  assert.equal(plan.kind, 'plan');
  if (plan.kind === 'plan') assert.equal(plan.milestones[0].text, 'Check [REDACTED]');
  const secret = 'private-secret-across-the-cutoff';
  const command = adapter.parse(
    {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        id: 'c',
        command: 'check',
        aggregated_output: secret,
        status: 'completed',
        exit_code: 0,
      },
    },
    (s) => s.replaceAll(secret, '[REDACTED]'),
  )[0];
  assert.equal(command.kind, 'command');
  if (command.kind === 'command') assert.equal(command.output, '[REDACTED]');
});
test('old tokens, quoted examples, reasoning, commands and malformed reports do not invent plans', () => {
  const adapter = new ExecAdapter(false, 4000, token),
    valid = packet([{ text: 'Check', completed: true }]);
  for (const raw of [
    message(packet([{ text: 'Old', completed: true }], randomUUID())),
    message('> ' + valid),
    message('```xml\n' + valid + '\n```'),
    { type: 'item.completed', item: { type: 'reasoning', text: valid } },
    {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        id: 'c',
        command: 'cat output',
        aggregated_output: valid,
        status: 'completed',
        exit_code: 0,
      },
    },
  ])
    assert.ok(!adapter.parse(raw).some((e) => e.kind === 'plan'));
  assert.ok(
    !new ExecAdapter().parse(message(valid)).some((e) => e.kind === 'plan'),
    'unrequested reports remain ordinary text',
  );
  for (const text of [
    packet([]),
    packet([{ text: '', completed: true }]),
    packet([{ text: 'Check', completed: 'true' }]),
    packet([{ text: 'Check', completed: true, percent: 100 }]),
    packet(Array.from({ length: 51 }, () => ({ text: 'Check', completed: true }))),
    valid + valid,
    `<codex_status_plan run="${token}">\n${'x'.repeat(33000)}\n</codex_status_plan>`,
  ]) {
    const events = adapter.parse(message(text));
    assert.ok(!events.some((e) => e.kind === 'plan'));
    assert.equal(events[0].kind, 'notice');
  }
});
test('message plan updates use normal duplicate/recovery semantics without confirming overall success', () => {
  const adapter = new ExecAdapter(false, 4000, token),
    store = new Store(':memory:'),
    id = randomUUID();
  let seq = 0;
  const event = (data: EventData): TaskEvent => ({
    version: 1,
    id: randomUUID(),
    taskId: id,
    seq: ++seq,
    at: new Date().toISOString(),
    data,
  });
  try {
    store.ingest('local', [
      event({
        kind: 'created',
        title: 'Plan fallback',
        objective: 'Check',
        project: 'fixture',
        machine: 'machine',
        demo: false,
        codexVersion: 'codex-cli 0.154.0',
      }),
    ]);
    const initial = event(adapter.parse(message(packet([{ text: 'Check', completed: false }])))[0]);
    store.ingest('local', [initial]);
    store.ingest('local', [
      event(adapter.parse(message(packet([{ text: 'Check', completed: true }])))[0]),
      event({ kind: 'turn-ended', failed: false }),
    ]);
    store.ingest('local', [initial]);
    assert.equal(store.task(id)!.milestones![0].completed, true);
    assert.equal(store.task(id)!.planSource, 'message');
    assert.equal(store.task(id)!.status, 'review');
    assert.equal(store.task(id)!.codexVersion, 'codex-cli 0.154.0');
    store.ingest('local', [event({ kind: 'started', codexVersion: 'codex-cli 0.154.0' })]);
    assert.equal(store.task(id)!.planSource, null);
    assert.equal(store.task(id)!.milestones, null);
  } finally {
    store.close();
  }
});
