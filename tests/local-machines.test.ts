import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAccountOverview } from './overview-harness.js';
import { loopbackAddress, matchesAccountMachine } from '../src/web/local-machines.js';
import { directApiClient, localMachineClient } from '../src/web/api-client.js';

test('matching requires the paired ID, owner, and relay instead of a PC name', () => {
  const id = 'a'.repeat(32),
    identity = { id, ownerId: 'alice', relayUrl: 'https://relay.test' };
  assert.equal(matchesAccountMachine(identity, 'alice', 'https://relay.test', id), true);
  assert.equal(matchesAccountMachine(identity, 'bob', 'https://relay.test', id), false);
  assert.equal(matchesAccountMachine(identity, 'alice', 'https://other.test', id), false);
  assert.equal(
    matchesAccountMachine(identity, 'alice', 'https://relay.test', 'b'.repeat(32)),
    false,
  );
  assert.equal(matchesAccountMachine(undefined, 'alice', 'https://relay.test', id), false);
  assert.equal(loopbackAddress('http://localhost:4310'), true);
  assert.equal(loopbackAddress('http://user@localhost:4310'), false);
  assert.equal(loopbackAddress('https://remote-pc.test'), false);
});

test('overview uses the verified local PC even with its relay offline and falls back without guessing', async (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'https://relay.test' },
  });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32),
    address = 'http://127.0.0.1:4310';
  const account = {
    configured: true,
    user: { id: 'alice', login: 'alice' },
    machines: [
      { id: a, name: 'Same name', online: false },
      { id: b, name: 'Same name', online: true },
    ],
  };
  let identity: any = { id: a, ownerId: 'alice', relayUrl: 'https://relay.test' };
  let localOnline = true;
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, options?: RequestInit) => {
    const url = String(input);
    paths.push(url);
    if (url === '/remote/account') return Response.json(account);
    if (url.startsWith(address)) {
      if (!localOnline) throw new Error('Local unavailable');
      if (url.endsWith('/api/auth'))
        return Response.json({
          authenticated: true,
          remote: false,
          mode: 'local',
          machine: 'Old hostname',
          accountMachine: identity,
        });
      assert.equal(new Headers(options?.headers).get('X-Codex-Expected-Machine'), a);
      return Response.json({ tasks: [{ id: 'local-task' }], revision: 1 });
    }
    if (url.endsWith('/api/auth'))
      return Response.json({ authenticated: true, remote: true, mode: 'local' });
    return Response.json({ tasks: [{ id: 'remote-task' }], revision: 1 });
  });
  const first = await loadAccountOverview(undefined, undefined, [address]);
  assert.equal(first.machines[0].connection, 'local');
  assert.equal(first.machines[0].online, true);
  assert.equal(first.machines[0].auth!.machine, 'Same name');
  assert.equal(first.machines[1].connection, 'remote');
  assert.ok(!paths.some((path) => path.includes(`/remote/machines/${a}/`)));
  account.machines[0].name = 'Renamed Office';
  assert.equal(
    (await loadAccountOverview(first, undefined, [address])).machines[0].auth!.machine,
    'Renamed Office',
  );
  account.machines[0].online = true;
  localOnline = false;
  assert.equal(
    (await loadAccountOverview(first, undefined, [address])).machines[0].connection,
    'remote',
  );
  localOnline = true;
  identity = { ...identity, ownerId: 'someone-else' };
  assert.equal(
    (await loadAccountOverview(first, undefined, [address])).machines[0].connection,
    'remote',
  );
  identity = undefined;
  assert.equal(
    (await loadAccountOverview(first, undefined, [address])).machines[0].connection,
    'remote',
  );
});

test('a failed local mutation is never retried through the relay', async (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'https://relay.test' },
  });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    calls.push(String(url));
    assert.equal(new Headers(options.headers).get('X-Codex-Expected-Machine'), 'a'.repeat(32));
    return Response.json({ error: 'Wrong machine' }, { status: 409 });
  });
  const client = localMachineClient(
    directApiClient(
      'http://127.0.0.1:4310',
      () => 'local-token',
      () => {},
    ),
    'a'.repeat(32),
  );
  await assert.rejects(client.api('/api/executions', { method: 'POST' }), /Wrong machine/);
  assert.deepEqual(calls, ['http://127.0.0.1:4310/api/executions']);
});

test('a verified local snapshot retains its deadline when the caller supplies a cancellation signal', async (t) => {
  const deadline = new AbortController(),
    caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 10000);
    return deadline.signal;
  });
  const client = localMachineClient(
    {
      ...directApiClient(
        'http://localhost:4310',
        () => '',
        () => {},
      ),
      request: async (_path, options) => {
        const signal = options!.signal!;
        await new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
        return Response.json({});
      },
    },
    'a'.repeat(32),
  );
  const result = client.api('/api/snapshot', { signal: caller.signal });
  deadline.abort(new Error('Snapshot timed out'));
  await assert.rejects(result, /Snapshot timed out/);
  assert.equal(caller.signal.aborted, false);
});
