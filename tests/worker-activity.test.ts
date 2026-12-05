import test from 'node:test';
import assert from 'node:assert/strict';
import { Spool } from '../src/collector/spool.js';
import { readActiveChildren, readWorkerActivity } from '../src/collector/worker-activity.js';
import { displayWorkerActivity } from '../src/web/worker-activity.js';
import type { WorkerActivity } from '../src/shared/sessions.js';

const now = Date.now();
const checkedAt = new Date(now).toISOString();

test('native status and estimates use latest turn, worker messages, redaction and original time', async () => {
  const calls: string[] = [];
  const rpc = {
    request: async (method: string, params: any) => {
      calls.push(method);
      assert.equal(params.threadId, 'worker');
      if (method === 'thread/turns/list') {
        assert.equal(params.limit, 1);
        assert.equal(params.sortDirection, 'desc');
        return { data: [{ id: 'current', status: 'interrupted', completedAt: null }] };
      }
      assert.equal(params.turnId, 'current');
      if (!params.cursor)
        return {
          data: [
            { turnId: 'old', item: { type: 'agentMessage', text: 'Time remaining: 100 hours' } },
            { turnId: 'current', item: { type: 'userMessage', text: 'Time remaining: 100 hours' } },
            {
              turnId: 'current',
              item: { type: 'agentMessage', text: '> Time remaining: 100 hours' },
            },
          ],
          nextCursor: 'next',
        };
      return {
        data: [
          {
            turnId: 'current',
            completedAtMs: now - 60000,
            item: {
              type: 'agentMessage',
              text: 'Private full narrative\nTime remaining: about 4–7 minutes if private passes',
            },
          },
        ],
      };
    },
  };
  const activity = await readWorkerActivity(
    rpc,
    { id: 'worker', status: { type: 'notLoaded' } },
    (s) => s.replace('private', 'checks'),
  );
  assert.equal(activity.state, 'open');
  assert.equal(activity.estimate?.text, 'about 4–7 minutes if checks passes');
  assert.equal(activity.estimate?.reportedAt, new Date(now - 60000).toISOString());
  assert.equal(displayWorkerActivity(activity, now).remaining, 'About 3–6 min');
  assert.equal(JSON.stringify(activity).includes('narrative'), false);
  assert.deepEqual(calls, ['thread/turns/list', 'thread/items/list', 'thread/items/list']);
});

test('terminal and unavailable records do not reuse estimates, and native waiting flags are shown', async () => {
  let calls = 0;
  for (const status of ['completed', 'failed', 'interrupted']) {
    const activity = await readWorkerActivity(
      {
        request: async () => {
          calls++;
          return { data: [{ id: 'turn', status, completedAt: Math.floor(now / 1000) }] };
        },
      },
      { id: 'worker' },
      (s) => s,
    );
    assert.equal(activity.state, status);
    assert.equal(displayWorkerActivity(activity, now).remaining, 'Turn ended');
  }
  assert.equal(calls, 3);
  for (const [activeFlag, expected] of [
    ['waitingOnApproval', 'waitingForApproval'],
    ['waitingOnUserInput', 'waitingForInput'],
  ]) {
    const activity = await readWorkerActivity(
      { request: async () => ({ data: [] }) },
      { id: 'worker', status: { type: 'active', activeFlags: [activeFlag] } },
      (s) => s,
    );
    assert.equal(activity.state, expected);
  }
  const noData = await readWorkerActivity(
    {
      request: async () => {
        throw Error('offline');
      },
    },
    { id: 'worker' },
    (s) => s,
  );
  assert.equal(noData.state, 'unknown');
  assert.equal(displayWorkerActivity(undefined, now).status, 'Status unavailable');
});

test('estimates expire, stale catalogs stop countdowns and missing timestamps stay unknown', () => {
  const a: WorkerActivity = {
    state: 'running',
    checkedAt,
    estimate: { text: '2 minutes', reportedAt: new Date(now - 121000).toISOString() },
  };
  assert.equal(displayWorkerActivity(a, now).remaining, 'Worker estimate overdue');
  assert.match(displayWorkerActivity(a, now + 200000).remaining, /refresh overdue/);
  assert.equal(
    displayWorkerActivity({ ...a, estimate: { text: '8 minutes', reportedAt: null } }, now)
      .remaining,
    'Worker reported “8 minutes”',
  );
  assert.equal(
    displayWorkerActivity({ ...a, estimate: undefined }, now).remaining,
    'No recent worker estimate',
  );
});

test(
  'only the live parent claim supplies child status, terminal evidence wins after the observation',
  { skip: process.platform !== 'linux' },
  async () => {
    const parent = 'fixture-parent',
      child = 'fixture-child';
    const spool = new Spool(':memory:');
    try {
      const task = spool.start({
        kind: 'created',
        title: 'Fixture',
        objective: 'Check children',
        project: 'fixture',
        machine: 'pc',
        demo: false,
      });
      spool.enqueue(task, { kind: 'thread', threadId: parent });
      const statuses = await readActiveChildren(
        {
          request: async (method, params: any) => {
            assert.equal(method, 'thread/list');
            assert.equal(params.parentThreadId, parent);
            return {
              data: [
                {
                  id: child,
                  parentThreadId: parent,
                  status: { type: 'active', activeFlags: ['waitingOnApproval'] },
                },
                { id: 'other', parentThreadId: 'foreign', status: { type: 'active' } },
                { id: 'idle', parentThreadId: parent, status: { type: 'idle' } },
              ],
            };
          },
        },
        parent,
      );
      assert.deepEqual(Object.keys(statuses), [child]);
      spool.recordActiveChildren(task, parent, statuses, now - 1000);
      const live = spool.liveChild(parent, child);
      assert.equal(live?.state, 'waitingForApproval');
      const rpc = {
        request: async (method: string) =>
          method === 'thread/turns/list'
            ? { data: [{ id: 't', status: 'interrupted', startedAt: (now - 10000) / 1000 }] }
            : { data: [] },
      };
      assert.equal(
        (await readWorkerActivity(rpc, { id: child }, (s) => s, live)).state,
        'waitingForApproval',
      );
      const ended = await readWorkerActivity(
        {
          request: async () => ({
            data: [{ id: 't', status: 'completed', completedAt: now / 1000 }],
          }),
        },
        { id: child },
        (s) => s,
        live,
      );
      assert.equal(ended.state, 'completed');
      assert.equal(spool.liveChild('wrong', child), undefined);
      spool.recordActiveChildren(task, parent, statuses, now - 65000);
      assert.equal(spool.liveChild(parent, child), undefined);
      spool.recordActiveChildren(task, parent, statuses, now);
      spool.finish(task);
      assert.equal(spool.liveChild(parent, child), undefined);
      assert.equal(spool.batch().length, 2);
    } finally {
      spool.close();
    }
  },
);
