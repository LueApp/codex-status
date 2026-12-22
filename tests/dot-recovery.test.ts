import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Events, sessionUpdates, updates } from '../src/server/dot/events.js';
import type { StatusSource } from '../src/server/dot/status.js';
import { adapter } from '../src/server/dot/server.js';
import { localCall } from '../src/server/dot/connection.js';

function fixture(t: TestContext, name: typeof updates | typeof sessionUpdates) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-gap-'));
  const sub = {
    name,
    arguments: { project: 'fixture' },
    delivery: {
      mode: 'webhook',
      url: 'https://test.chatgpt.com/callback',
      secret: 'whsec_' + randomBytes(32).toString('base64'),
    },
  };
  let now = 1000000,
    last = 0,
    lookups = 0;
  const position = () => ({ last, paused: false });
  const next = (after: number) => {
    lookups++;
    const seq = after + 1;
    return seq <= last
      ? {
          seq,
          timestamp: new Date(now).toISOString(),
          data: { turn: 'turn-' + seq, status: 'finished' },
        }
      : undefined;
  };
  const source = {
    project: 'fixture',
    position,
    sessionPosition: position,
    nextSession: next,
    nextResult: next,
  } as unknown as StatusSource;
  const packets: { eventId: string; data: { turn: string } }[] = [];
  const handlers = { send: async () => 204, challenge: () => {} };
  const open = () =>
    new Events(
      source,
      join(dir, 'events.sqlite'),
      'owner',
      async (_, packet) => {
        const payload = JSON.parse(packet.body);
        if (payload.type === 'verification') {
          handlers.challenge();
          return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
        }
        packets.push(payload);
        return { status: await handlers.send(), body: '' };
      },
      () => now,
      () => {},
      name,
    );
  let events = open();
  t.after(() => {
    events.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get events() {
      return events;
    },
    sub,
    packets,
    handlers,
    advance: (ms: number) => {
      now += ms;
    },
    append: () => last++,
    get lookups() {
      return lookups;
    },
    restart: () => {
      events.close();
      events = open();
    },
  };
}
for (const name of [updates, sessionUpdates] as const) {
  test(
    name + ' preserves the unacknowledged terminal event through a prolonged outage and restart',
    async (t) => {
      const f = fixture(t, name);
      await f.events.subscribe(f.sub);
      f.append();
      f.handlers.send = async () => {
        if (f.packets.length === 1) throw Error('offline');
        return 503;
      };
      for (const delay of [0, 2000, 4000, 8000]) {
        f.advance(delay);
        await f.events.tick();
      }
      assert.equal(f.packets.length, 4);
      f.restart();
      f.append();
      const reads = f.lookups;
      for (let i = 0; i < 6; i++) {
        f.advance(2000);
        await f.events.tick();
      }
      assert.equal(f.packets.length, 4);
      assert.equal(f.lookups, reads);
      assert.equal(f.events.monitoring().active, true);
      f.handlers.send = async () => 202;
      f.advance(120000);
      await f.events.tick();
      await f.events.tick();
      await f.events.tick();
      assert.deepEqual(
        f.packets.map((e) => e.data.turn),
        [...Array(5).fill('turn-1'), 'turn-2'],
      );
      assert.equal(new Set(f.packets.map((e) => e.eventId)).size, 2);
    },
  );
}
test('a lost callback keeps only a same-receiver checkpoint across restart', async (t) => {
  const f = fixture(t, sessionUpdates);
  await f.events.subscribe(f.sub);
  f.append();
  f.handlers.send = async () => 410;
  await f.events.tick();
  assert.equal(f.events.monitoring().active, false);
  f.restart();
  f.append();
  f.handlers.send = async () => 200;
  await f.events.subscribe(f.sub);
  await f.events.tick();
  await f.events.tick();
  assert.deepEqual(
    f.packets.map((e) => e.data.turn),
    ['turn-1', 'turn-1', 'turn-2'],
  );
  assert.equal(f.packets[0].eventId, f.packets[1].eventId);
});
test('an old callback failure cannot cancel a newer verified lease', async (t) => {
  const f = fixture(t, sessionUpdates);
  await f.events.subscribe(f.sub);
  f.append();
  let resolve!: (code: number) => void;
  f.handlers.send = () =>
    new Promise<number>((done) => {
      resolve = done;
    });
  const old = f.events.tick();
  f.advance(100);
  await f.events.subscribe({
    ...f.sub,
    delivery: { ...f.sub.delivery, secret: 'whsec_' + randomBytes(32).toString('base64') },
  });
  resolve(410);
  await old;
  assert.equal(f.events.monitoring().active, true);
  f.handlers.send = async () => 200;
  await f.events.tick();
  await f.events.tick();
  assert.equal(f.packets.length, 2);
  assert.equal(f.packets[0].eventId, f.packets[1].eventId);
});
test('verified renewal crossing expiry recovers a missed finish without skipping the cursor', async (t) => {
  const f = fixture(t, sessionUpdates);
  await f.events.subscribe({ ...f.sub, ttlMs: 61000 });
  f.append();
  f.advance(60500);
  f.handlers.challenge = () => f.advance(1000);
  await f.events.subscribe(f.sub);
  await f.events.tick();
  assert.equal(f.packets.length, 1);
});
test('lost or truncated launch replies give a same-key status path, never launch again', async (t) => {
  for (const mode of ['offline', 'truncated', 'server']) {
    const ops: string[] = [];
    const stub = t.mock.method(globalThis, 'fetch', async (_: unknown, init: RequestInit) => {
      ops.push(JSON.parse(String(init.body)).op);
      if (mode === 'offline') throw Error('private-network-detail');
      return new Response('{"private":', { status: mode === 'server' ? 500 : 200 });
    });
    const call = localCall(1, 'fake');
    await assert.rejects(
      call({
        op: 'start_session',
        project: 'fixture',
        target: 'exact',
        key: 'one',
        prompt: 'test',
      }),
      { code: -32000, message: /unconfirmed.*get_session_status.*original target and key/i },
    );
    assert.deepEqual(ops, ['start_session']);
    stub.mock.restore();
  }
});

test('a monitor read failure cannot hide a successful launch receipt from MCP', async (t) => {
  const token = randomBytes(32).toString('base64url');
  const source = {
    project: 'fixture',
    canRequestPermissions: true,
    position: () => ({ last: 0, paused: false }),
  } as unknown as StatusSource;
  const watches = {
    monitoring() {
      throw Error('private database detail');
    },
  } as unknown as Events;
  let launches = 0;
  const receipt = {
    target: 'exact',
    key: 'one',
    turn: 'turn-one',
    turnStarted: true,
    state: 'running',
  };
  const app = adapter(source, token, undefined, {
    updates: watches,
    sessions: watches,
    valid: () => true,
    call: async (input) => {
      if (input.op === 'start_session') launches++;
      return receipt;
    },
  });
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { host: '127.0.0.1:undefined', 'x-internal-auth': token },
    payload: {
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'start_session', arguments: { target: 'exact', key: 'one', prompt: 'test' } },
    },
  });
  assert.equal(launches, 1);
  assert.ok(!response.body.includes('private database detail'));
  assert.deepEqual(JSON.parse(response.json().result.content[0].text), {
    ...receipt,
    monitoring: { active: false, unconfirmed: true },
  });
});

test('a confirmed delivery during renewal advances once without repeating the last event', async (t) => {
  const f = fixture(t, updates);
  await f.events.subscribe(f.sub);
  f.append();
  f.handlers.send = async () => {
    await f.events.subscribe(f.sub);
    return 204;
  };
  await f.events.tick();
  await f.events.tick();
  assert.equal(f.packets.length, 1);
});
test('a callback rejection never transfers missed turns to a different receiver or beyond retention', async (t) => {
  for (const changed of [true, false]) {
    const f = fixture(t, sessionUpdates);
    await f.events.subscribe(f.sub);
    f.append();
    f.handlers.send = async () => 403;
    await f.events.tick();
    assert.equal(f.events.monitoring().active, false);
    f.append();
    if (changed) f.sub.delivery.url += '-other';
    else f.advance(24 * 3600000 + 1);
    f.restart();
    await f.events.subscribe(f.sub);
    await f.events.tick();
    assert.equal(f.packets.length, 1);
  }
});
