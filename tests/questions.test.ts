import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SignJWT } from 'jose';
import { buildApp } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import type { Task } from '../src/shared/events.js';
import { RunQuestions } from '../src/collector/run-questions.js';
import { ActiveSessionRpc, AppServerRejection } from '../src/collector/app-server.js';
import { Executions } from '../src/server/execution.js';

test('a delayed collector confirmation credits only the original respondent once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const token = randomUUID();
  const question = {
    prompt: { questions: [{ question: 'Choose', options: null }] },
    finish: undefined as ((ok: boolean) => void) | undefined,
  };
  const channel = { record: {}, questions: new Map([[token, question]]), child: { send() {} } };
  const run = { controls: new Map([['run', channel]]) } as unknown as Executions;
  const credited: string[] = [];
  const answer = (sender: string) =>
    Executions.prototype.answer.call(run, 'run', { token, answers: [{ text: 'Example' }] }, () =>
      credited.push(sender),
    );
  const failed = answer('declined');
  question.finish!(false);
  await assert.rejects(failed, /no longer available/);
  const delayed = answer('original');
  const confirm = question.finish!;
  t.mock.timers.tick(10001);
  await assert.rejects(delayed, /did not confirm/);
  await assert.rejects(answer('retry'), /no longer available/);
  assert.deepEqual(credited, []);
  confirm(true);
  confirm(true);
  assert.deepEqual(credited, ['original']);
});

test('native requests are scoped to the active turn, can be withdrawn, and never reuse dashboard tokens', async () => {
  const rpc = new ActiveSessionRpc();
  const prompts: string[] = [];
  const closed: string[] = [];
  const replies: unknown[] = [];
  rpc.respond = async (id, payload) => {
    replies.push({ id, payload });
  };
  const queue = new RunQuestions(
    rpc,
    (s) => s,
    (message) => {
      if (message.type === 'question') prompts.push(message.prompt.token);
      else closed.push(message.token);
    },
  );
  const params = {
    threadId: 'a',
    turnId: 'b',
    questions: [{ id: 'q', header: 'Reply', question: 'Any details?', options: null }],
  };
  assert.equal(queue.open(1, params, 'a', 'old'), false);
  assert.equal(queue.open(1, params, 'a', 'b'), true);
  assert.equal(queue.open('2', params, 'a', 'b'), true);
  queue.resolved(1, 'unrelated');
  assert.deepEqual(closed, []);
  queue.resolved(1, 'a');
  assert.deepEqual(closed, [prompts[0]]);
  assert.equal(await queue.answer({ token: prompts[0], answers: [{ text: 'late' }] }), false);
  queue.open(1, params, 'a', 'b');
  assert.notEqual(prompts[0], prompts[2]);
  assert.equal(await queue.answer({ token: prompts[1], answers: [{ text: 'custom' }] }), true);
  assert.deepEqual(replies, [
    { id: '2', payload: { result: { answers: { q: { answers: ['custom'] } } } } },
  ]);
  queue.clear(true);
  assert.deepEqual(closed, prompts);
  assert.equal(await queue.answer({ token: prompts[2], answers: [{ text: 'too late' }] }), false);
});

test('a repeated async message has one selector and a failed steer can be retried only for its own turn', async () => {
  const rpc = new ActiveSessionRpc();
  const tokens: string[] = [];
  const receipts: boolean[] = [];
  const queue = new RunQuestions(
    rpc,
    (text) => text,
    (message) => {
      if (message.type === 'question') tokens.push(message.prompt.token);
      else receipts.push(message.answered);
    },
  );
  const message = {
    itemId: 'async-1',
    questions: [{ title: 'Which fruit?', options: ['Apple', 'Pear'] }],
  };
  assert.equal(queue.openMessage(message, 'thread-a', 'turn-a'), true);
  assert.equal(queue.openMessage(message, 'thread-a', 'turn-a'), false);
  const answer = { token: tokens[0], answers: [{ option: 1 }] };
  rpc.request = async () => {
    throw new AppServerRejection('Rejected before delivery');
  };
  assert.equal(await queue.answer(answer), false);
  rpc.request = async (method, params) => {
    assert.equal(method, 'turn/steer');
    assert.deepEqual(params, {
      threadId: 'thread-a',
      expectedTurnId: 'turn-a',
      input: [{ type: 'text', text: 'Which fruit?\nPear', text_elements: [] }],
    });
    return { turnId: 'turn-a' };
  };
  assert.equal(await queue.answer(answer), true);
  assert.deepEqual(receipts, [true]);
  assert.equal(await queue.answer(answer), false);
  assert.equal(tokens.length, 1);
});

test('turn end wins over a late matching steer acknowledgement or native write', async () => {
  for (const native of [false, true]) {
    const rpc = new ActiveSessionRpc();
    const closed: boolean[] = [];
    let token = '';
    const queue = new RunQuestions(
      rpc,
      (s) => s,
      (message) => {
        if (message.type === 'question') token = message.prompt.token;
        else closed.push(message.answered);
      },
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    rpc.respond = () => gate;
    rpc.request = async () => {
      await gate;
      return { turnId: 'turn' };
    };
    if (native)
      queue.open(
        1,
        {
          threadId: 'thread',
          turnId: 'turn',
          questions: [{ id: 'field', header: '', question: 'Which sample?' }],
        },
        'thread',
        'turn',
      );
    else
      queue.openMessage(
        { itemId: 'sample', questions: [{ title: 'Which sample?' }] },
        'thread',
        'turn',
      );
    const answer = { token, answers: [{ text: 'First' }] };
    const pending = queue.answer(answer);
    assert.equal(await queue.answer(answer), false);
    queue.clear();
    release();
    assert.equal(await pending, false);
    assert.deepEqual(closed, [false]);
    assert.equal(await queue.answer(answer), false);
  }
});

test('only the operator can answer the matching live execution once; refresh, redaction, optional questions and stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-status-questions-'));
  copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'codex'));
  chmodSync(join(dir, 'codex'), 0o700);
  const originalPath = process.env.PATH;
  process.env.PATH = dir + ':' + originalPath;
  const secret = randomUUID(),
    spoolPath = join(dir, 'spool.sqlite');
  const pc = await buildApp({
    mode: 'local',
    dbPath: ':memory:',
    viewerPassword: secret,
    sessionSecret: secret,
    collectors: { local: secret },
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: secret,
      spoolPath,
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:1',
    },
  });
  const spool = new Spool(spoolPath);
  const login = await pc.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: secret },
  });
  const headers = { authorization: 'Bearer ' + login.json().session };
  const viewer = await new SignJWT({ role: 'viewer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('codex-status')
    .setAudience('viewer')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));
  const ids = [randomUUID(), randomUUID()];
  const tasks = async () => {
    const events = spool.batch();
    if (events.length) {
      pc.store.ingest('local', events);
      spool.ack(events.map((e) => e.id));
    }
    return (await pc.app.inject({ url: '/api/snapshot', headers })).json().tasks as Task[];
  };
  async function waitFor(check: (all: Task[]) => boolean) {
    for (let i = 0; i < 160; i++) {
      const all = await tasks();
      if (check(all)) return all;
      await delay(100);
    }
    assert.fail('Execution did not reach the expected question state');
  }
  const submit = (id: string, payload: unknown, auth: Record<string, string> = headers) =>
    pc.app.inject({
      method: 'POST',
      url: `/api/executions/${id}/answer`,
      headers: auth,
      payload: payload as object,
    });
  const stop = (id: string) =>
    pc.app.inject({ method: 'POST', url: `/api/executions/${id}/stop`, headers, payload: {} });
  try {
    for (const [i, id] of ids.entries()) {
      const res = await pc.app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: {
          id,
          mode: 'new',
          cwd: dir,
          skipGitRepoCheck: true,
          prompt: i ? 'NATIVE_QUESTIONS_OPTIONAL' : 'NATIVE_QUESTIONS',
        },
      });
      assert.equal(res.statusCode, 200);
    }
    const pending = await waitFor((all) => all.filter((t) => t.questionControl).length === 2);
    const first = pending.find((t) => t.questionControl?.executionId === ids[0])!;
    const other = pending.find((t) => t.questionControl?.executionId === ids[1])!;
    assert.equal(first.status, 'needs_input');
    assert.equal(other.status, 'running');
    assert.equal(
      (await pc.app.inject({ url: '/api/tasks/' + first.id, headers })).json().questionControl
        .token,
      first.questionControl!.token,
    );
    assert.ok(!JSON.stringify(pending).includes('sk-fixture'));
    const body = {
      token: first.questionControl!.token,
      answers: [{ option: 1 }, { text: 'My own answer' }, { text: 'private fixture value' }],
    };
    assert.equal((await submit(ids[0], body, {})).statusCode, 401);
    assert.equal(
      (await submit(ids[0], body, { authorization: 'Bearer ' + viewer })).statusCode,
      403,
    );
    assert.equal((await submit(ids[1], body)).statusCode, 409);
    assert.equal((await submit(ids[0], { ...body, answers: [{ option: 0 }] })).statusCode, 409);
    assert.equal(
      (
        await submit(ids[0], {
          ...body,
          answers: [{ text: 'not an option' }, ...body.answers.slice(1)],
        })
      ).statusCode,
      409,
    );
    const results = await Promise.all([submit(ids[0], body), submit(ids[0], body)]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    await waitFor((all) =>
      all.some((t) => t.id === first.id && t.status === 'review' && !t.questionControl),
    );
    assert.ok(!JSON.stringify(pc.store.timeline(first.id)).includes('private fixture value'));
    assert.equal((await submit(ids[0], body)).statusCode, 409);
    assert.equal((await stop(ids[1])).statusCode, 200);
    await waitFor((all) =>
      all.some((t) => t.id === other.id && t.status === 'stopped' && !t.questionControl),
    );
    assert.equal(
      (await submit(ids[1], { ...body, token: other.questionControl!.token })).statusCode,
      409,
    );
    for (const mode of ['LIVE', 'ENDED', 'PROSE']) {
      const id = randomUUID();
      ids.push(id);
      const launch = await pc.app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: {
          id,
          mode: 'new',
          cwd: dir,
          skipGitRepoCheck: true,
          title: 'Async ' + mode,
          prompt: 'ASYNC_CHOICE_' + mode,
        },
      });
      assert.equal(launch.statusCode, 200);
      const found = (
        await waitFor((all) =>
          all.some(
            (t) =>
              t.title === 'Async ' + mode &&
              (mode === 'LIVE' ? !!t.questionControl : t.status === 'review'),
          ),
        )
      ).find((t) => t.title === 'Async ' + mode)!;
      if (mode === 'LIVE') {
        assert.equal(found.status, 'running');
        const q = found.questionControl!;
        assert.equal(q.blocking, false);
        assert.deepEqual(
          q.questions[0].options?.map((o) => o.label),
          ['Apple', 'Pear'],
        );
        const submission = { token: q.token, answers: [{ option: 1 }] };
        assert.equal((await submit(id, submission)).statusCode, 200);
        const ended = (
          await waitFor((all) => all.some((t) => t.id === found.id && t.status === 'review'))
        ).find((t) => t.id === found.id)!;
        assert.equal(ended.latestProgress, 'Received Pear');
        assert.equal(ended.replyQuestion, undefined);
        assert.equal((await submit(id, submission)).statusCode, 409);
      } else {
        assert.equal(found.questionControl, undefined);
        assert.deepEqual(
          found.replyQuestion?.questions[0]?.options,
          mode === 'ENDED' ? ['Apple', 'Pear'] : undefined,
        );
      }
    }
  } finally {
    await Promise.all(ids.map(stop));
    process.env.PATH = originalPath;
    await pc.app.close();
    spool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a mismatched, missing or lost asynchronous acknowledgement cannot confirm or repeat delivery', async () => {
  for (const response of [{ turnId: 'other' }, {}, new Error('Timed out')]) {
    const rpc = new ActiveSessionRpc();
    let calls = 0,
      token = '';
    const receipts: boolean[] = [];
    rpc.request = async () => {
      calls++;
      if (response instanceof Error) throw response;
      return response;
    };
    const live = new RunQuestions(
      rpc,
      (s) => s,
      (message) => {
        if (message.type === 'question') token = message.prompt.token;
        else receipts.push(message.answered);
      },
    );
    live.openMessage(
      { itemId: 'item', questions: [{ title: 'Continue?', options: ['Yes'] }] },
      'thread',
      'turn',
    );
    const input = { token, answers: [{ option: 0 }] };
    assert.equal(await live.answer(input), false);
    assert.equal(await live.answer(input), false);
    assert.equal(calls, 1);
    assert.deepEqual(receipts, [false]);
  }
});
