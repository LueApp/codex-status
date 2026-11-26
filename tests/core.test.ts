import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecAdapter, boundedLines } from '../src/collector/adapter.js';
import { makeRedactor, sanitize } from '../src/collector/redact.js';
import { Spool } from '../src/collector/spool.js';
import { Delivery } from '../src/collector/delivery.js';
import { Store } from '../src/server/store.js';
import { attention, connection, type EventData, type TaskEvent } from '../src/shared/events.js';

const created: EventData & { kind: 'created' } = {
  kind: 'created',
  title: 'Task',
  objective: 'An explicit objective',
  project: 'project',
  machine: 'machine',
  demo: false,
};
function event(taskId: string, seq: number, data: EventData): TaskEvent {
  return { id: randomUUID(), version: 1, taskId, seq, at: new Date().toISOString(), data };
}
test('duplicate delivery, payload conflicts and late events cannot change newer task state', () => {
  const s = new Store(':memory:');
  const id = randomUUID();
  const events = [
    event(id, 1, created),
    event(id, 2, { kind: 'progress', text: 'Implementing' }),
    event(id, 3, { kind: 'turn-ended', failed: false }),
  ];
  assert.equal(s.ingest('a', events), 3);
  assert.equal(s.ingest('a', events), 0);
  assert.equal(s.task(id)!.status, 'review');
  assert.equal(s.task(id)!.validation, null);
  assert.throws(() => s.ingest('a', [{ ...events[0], data: { ...created, title: 'Changed' } }]));
  assert.throws(() => s.ingest('b', [event(id, 4, { kind: 'progress', text: 'Hijack' })]));
  s.ingest('a', [
    event(id, 5, {
      kind: 'report',
      text: 'Accepted by user',
      status: 'completed',
      validation: 'Manually checked',
    }),
  ]);
  s.ingest('a', [event(id, 4, { kind: 'started' })]);
  assert.equal(s.task(id)!.status, 'completed');
  assert.equal(s.task(id)!.missingEvents, 1);
  s.close();
});
test('batch ingestion rolls back and event retention preserves duplicate identities', () => {
  const s = new Store(':memory:', 2),
    id = randomUUID();
  const initial = event(id, 1, created);
  assert.throws(() => s.ingest('a', [initial, event(randomUUID(), 2, { kind: 'started' })]));
  assert.equal(s.task(id), null);
  s.ingest('a', [
    initial,
    event(id, 2, { kind: 'started' }),
    event(id, 3, { kind: 'turn-ended', failed: false }),
  ]);
  assert.equal(s.timeline(id).events.length, 2);
  assert.equal(s.timeline(id).omitted, 1);
  assert.equal(s.ingest('a', [initial]), 0);
  assert.equal(s.timeline(id, 3, 1).events[0].seq, 2);
  s.close();
});
test('attention actions move a session ahead of newer sessions, even outside the snapshot limit', () => {
  const s = new Store(':memory:');
  try {
    const ids = Array.from({ length: 501 }, () => randomUUID());
    const at = (tick: number) => new Date(tick * 1000).toISOString();
    s.ingest(
      'a',
      ids.map((id, i) => ({ ...event(id, 1, created), at: at(i) })),
    );
    const first = () => s.snapshot(35000).tasks[0].id;
    assert.equal(first(), ids[500]);
    assert.ok(!s.snapshot(35000).tasks.some((task) => task.id === ids[0]));
    let tick = ids.length;
    const send = (id: string, data: EventData) =>
      s.ingest('a', [
        {
          ...event(id, s.task(id)!.lastSeq + 1, data),
          at: at(++tick),
        },
      ]);
    for (const action of [
      { kind: 'turn-ended', failed: false },
      { kind: 'started', request: 'Follow up' },
      { kind: 'user-message', text: 'Live input' },
      { kind: 'notice', attention: true, text: 'Stop requested' },
      { kind: 'run-ended', stopped: true, interrupted: false, exitCode: 0 },
    ] as const) {
      send(ids[0], action);
      assert.equal(first(), ids[0], action.kind);
      send(ids[500], { kind: 'user-message', text: 'Another session' });
      if (action.kind === 'turn-ended') {
        send(ids[0], { kind: 'run-ended', exitCode: 0, interrupted: false });
      }
      send(ids[0], { kind: 'progress', text: 'Routine update' });
      send(ids[0], { kind: 'notice', text: 'Reconnecting' });
      assert.equal(first(), ids[500]);
    }
  } finally {
    s.close();
  }
});
test('upgrading restores attention times from retained events and pruned run history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-attention-'));
  const path = join(dir, 'tasks.sqlite');
  let s = new Store(path, 3);
  try {
    const [review, live, pruned] = Array.from({ length: 3 }, () => randomUUID());
    const at = (tick: number) => new Date(tick * 1000).toISOString();
    const send = (id: string, seq: number, tick: number, data: EventData) =>
      s.ingest('a', [{ ...event(id, seq, data), at: at(tick) }]);
    for (const id of [review, live, pruned]) send(id, 1, 0, created);
    send(review, 2, 5, { kind: 'turn-ended', failed: false });
    send(review, 3, 10, { kind: 'run-ended', interrupted: false, exitCode: 0 });
    send(live, 2, 6, { kind: 'user-message', text: 'New input' });
    send(pruned, 2, 2, { kind: 'started' });
    for (let i = 3; i <= 5; i++) send(pruned, i, 10 + i, { kind: 'progress', text: 'Busy' });
    s.db.exec("UPDATE tasks SET json=json_remove(json,'$.attentionAt')");
    s.close();
    s = new Store(path, 3);
    assert.deepEqual(
      s.snapshot(35000).tasks.map((task) => [task.id, task.attentionAt]),
      [
        [live, at(6)],
        [review, at(5)],
        [pruned, at(2)],
      ],
    );
    assert.equal(s.task(review)!.endedAt, at(10));
    assert.equal(s.timeline(pruned).omitted, 2);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('heartbeat and task activity are independent; silence never declares a task stuck', () => {
  const s = new Store(':memory:'),
    id = randomUUID(),
    start = event(id, 1, created);
  s.ingest('a', [start]);
  s.heartbeat('a', 'machine', 10, 0, '2026-01-01T00:00:00.000Z');
  const snap = s.snapshot(35000),
    t = s.task(id)!;
  assert.equal(t.activityAt, start.at);
  assert.equal(t.status, 'running');
  assert.equal(
    connection(snap.collectors[0], Date.parse('2026-01-01T00:01:00Z'), 35000),
    'offline',
  );
  assert.equal(attention(t, snap.collectors[0], Date.parse('2026-01-01T00:01:00Z'), 35000), true);
  assert.equal(connection(undefined, Date.now(), 35000), 'unknown');
  s.ingest('a', [
    event(id, 2, {
      kind: 'command',
      itemId: 'x',
      command: 'npm test',
      output: 'success',
      truncated: false,
      status: 'completed',
      exitCode: 0,
    }),
  ]);
  assert.equal(s.task(id)!.validation, null);
  assert.equal(s.task(id)!.status, 'running');
  s.close();
});
test('exec adapter uses reported data and omits reasoning and command output by default', () => {
  const a = new ExecAdapter();
  assert.deepEqual(
    a.parse({ type: 'item.completed', item: { type: 'reasoning', text: 'private' } }),
    [],
  );
  assert.deepEqual(
    a.parse({
      type: 'item.updated',
      item: { type: 'todo_list', items: [{ text: 'Check files', completed: true }] },
    }),
    [{ kind: 'plan', milestones: [{ text: 'Check files', completed: true }] }],
  );
  const d = a.parse({
    type: 'item.completed',
    item: {
      id: 'i',
      type: 'command_execution',
      command: 'test',
      aggregated_output: 'private output',
      exit_code: 0,
      status: 'completed',
    },
  })[0];
  assert.equal(d.kind, 'command');
  if (d.kind === 'command') {
    assert.equal(d.output, '');
    assert.equal(d.truncated, true);
  }
  assert.deepEqual(a.parse({ type: 'turn.completed' }), [{ kind: 'turn-ended', failed: false }]);
  assert.deepEqual(a.parse({ type: 'future.new.event', payload: 'secret' }), []);
});
test('redaction runs before truncation, strips full secrets and supports local rules', () => {
  const redact = makeRedactor(['private-project'], ['my-secret-literal']);
  const raw = sanitize(
    {
      type: 'item.completed',
      item: {
        id: 'a',
        type: 'command_execution',
        command: 'private-project',
        aggregated_output:
          '-----BEGIN PRIVATE KEY-----\n123456\n-----END PRIVATE KEY-----\nmy-secret-literal\npassword=abcdef\nsk-abcdefghijklmnop',
        status: 'completed',
      },
    },
    redact,
  );
  const text = JSON.stringify(raw);
  for (const secret of ['123456', 'my-secret-literal', 'abcdef', 'sk-', 'private-project'])
    assert.ok(!text.includes(secret));
  const d = new ExecAdapter(true, 10).parse(raw)[0];
  if (d.kind === 'command') {
    assert.ok(d.output.length <= 10);
    assert.ok(d.truncated);
  }
});
test('JSONL framing bounds oversized lines and preserves split Unicode characters', async () => {
  const bytes = Buffer.from('你\nxxxxxxxxxxxxxxxx\nend\n');
  const stream = (async function* () {
    yield bytes.subarray(0, 1);
    yield bytes.subarray(1, 5);
    yield bytes.subarray(5);
  })();
  const lines = [];
  for await (const line of boundedLines(stream, 8)) lines.push(line);
  assert.deepEqual(lines, ['你', null, 'end']);
});
test('durable spool survives restart, preserves identities and bounds the queue with visible gaps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-spool-')),
    path = join(dir, 'spool.sqlite');
  try {
    let spool = new Spool(path, 4),
      id = spool.start(created);
    for (let i = 0; i < 10; i++) spool.enqueue(id, { kind: 'progress', text: `Update ${i}` });
    spool.enqueue(id, { kind: 'run-ended', exitCode: 0, interrupted: false });
    const before = spool.batch();
    assert.equal(before.length, 4);
    assert.ok(spool.stats().dropped > 0);
    spool.close();
    spool = new Spool(path, 4);
    assert.deepEqual(spool.batch(), before);
    const store = new Store(':memory:');
    store.ingest('a', before);
    assert.equal(store.task(id)!.status, 'review');
    assert.ok(store.task(id)!.missingEvents > 0);
    spool.ack(before.map((e) => e.id));
    assert.equal(spool.stats().queued, 0);
    spool.finish(id);
    store.close();
    spool.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('lost acknowledgment retries stable events and validates the whole acknowledgment', async () => {
  const spool = new Spool(':memory:');
  spool.start(created);
  let fail = true;
  const sent: string[] = [];
  const mock = (async (_url: unknown, options: RequestInit) => {
    const b = JSON.parse(String(options.body));
    sent.push(b.events[0].id);
    if (fail) {
      fail = false;
      throw new Error('Network lost after commit');
    }
    return Response.json({ acknowledged: b.events.map((e: TaskEvent) => e.id) });
  }) as typeof fetch;
  const delivery = new Delivery(
    spool,
    { url: 'http://127.0.0.1:4310', id: 'a', token: 't'.repeat(32), machine: 'm' },
    mock,
  );
  await assert.rejects(() => delivery.flush());
  assert.equal(spool.stats().queued, 1);
  await delivery.flush();
  assert.equal(spool.stats().queued, 0);
  assert.equal(sent[0], sent[1]);
  spool.close();
});
test('launcher lease loss reports interruption without resuming execution', () => {
  const s = new Spool(':memory:'),
    id = s.start(created);
  // Legacy launchers have no persisted process identity.
  s.db.prepare('DELETE FROM run_owners WHERE task=?').run(id);
  s.recover(Date.now() + 60000);
  const events = s.batch();
  assert.ok(events.some((e) => e.data.kind === 'notice'));
  assert.equal(events.at(-1)!.data.kind, 'run-ended');
  s.recover(Date.now() + 120000);
  assert.equal(s.batch().length, events.length);
  assert.ok(id);
  s.close();
});
test('creation is atomic and a persisted process exit cannot be reclassified after launcher crash', () => {
  const s = new Spool(':memory:');
  assert.throws(() => s.start({ ...created, title: 'x'.repeat(501) }));
  assert.equal(Number(s.db.prepare('SELECT COUNT(*) AS n FROM runs').get()!.n), 0);
  const id = s.start(created);
  s.enqueue(id, { kind: 'run-ended', exitCode: 0, interrupted: false });
  s.recover(Date.now() + 60000);
  assert.equal(s.batch().length, 2);
  s.close();
});
test('partial acknowledgments preserve every queued event and credentials never follow redirects', async () => {
  const s = new Spool(':memory:');
  s.start(created);
  let redirect: RequestRedirect | undefined;
  const d = new Delivery(
    s,
    { url: 'http://127.0.0.1:4310', id: 'a', token: 't'.repeat(32), machine: 'm' },
    (async (_url, init) => {
      redirect = init?.redirect;
      return Response.json({ acknowledged: [] });
    }) as typeof fetch,
  );
  await assert.rejects(() => d.flush());
  assert.equal(s.stats().queued, 1);
  assert.equal(redirect, 'error');
  assert.throws(
    () =>
      new Delivery(s, { url: 'http://example.com', id: 'a', token: 't'.repeat(32), machine: 'm' }),
  );
  s.close();
});
