import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SignJWT } from 'jose';
import { buildApp } from '../src/server/app.js';
import { allowedRemoteRequest } from '../src/shared/remote.js';
import type { EventData } from '../src/shared/events.js';
import type { SummaryState } from '../src/shared/run-summary.js';

test('operator-generated handoffs cite the latest run, deduplicate calls and survive reopening the service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-summary-'));
  const keyFile = join(dir, 'key'),
    taskId = randomUUID();
  const headers = { authorization: '' };
  let calls = 0,
    valid = true;
  let wire = '';
  let finish: (() => void) | undefined;
  const claim = { text: 'Checks passed', events: [6] };
  const config = {
    mode: 'local' as const,
    dbPath: join(dir, 'test.sqlite'),
    viewerPassword: randomUUID(),
    sessionSecret: randomUUID(),
    collectors: { local: randomUUID() },
    runSummary: {
      keyFile,
      model: 'fixture',
      fetch: async (url: RequestInfo | URL, options?: RequestInit) => {
        calls++;
        assert.equal(url, 'https://api.openai.com/v1/responses');
        wire = String(options?.body);
        assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer fixture-key');
        await new Promise<void>((r) => {
          finish = r;
        });
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({
                    title: claim,
                    outcome: valid ? claim : { ...claim, events: [1] },
                    changes: [],
                    checks: [claim],
                    nextAction: [],
                  }),
                },
              ],
            },
          ],
        });
      },
    },
  };
  let pc = await buildApp(config);
  let seq = 0;
  const add = (data: EventData) =>
    pc.store.ingest('local', [
      { id: randomUUID(), taskId, seq: ++seq, version: 1, at: new Date().toISOString(), data },
    ]);
  const path = '/api/tasks/' + taskId + '/summary';
  const request = (method: 'GET' | 'POST' = 'GET', at = seq, h = headers) =>
    pc.app.inject({ method, url: path + '?seq=' + at, headers: h });
  async function settled() {
    for (let i = 0; i < 100; i++) {
      const value = (await request()).json<SummaryState>();
      if (value.status !== 'generating') return value;
      await delay(10);
    }
    throw new Error('Summary did not settle');
  }
  async function release() {
    for (let i = 0; !finish && i < 100; i++) await delay(10);
    assert.ok(finish);
    finish();
    finish = undefined;
  }
  try {
    const login = await pc.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: config.viewerPassword },
    });
    headers.authorization = 'Bearer ' + login.json().session;
    add({
      kind: 'created',
      title: 'Old title',
      objective: 'Old objective',
      project: 'p',
      machine: 'm',
      demo: false,
    });
    add({ kind: 'started', request: 'Earlier run private context' });
    assert.equal((await request('POST')).statusCode, 409);
    add({ kind: 'run-ended', exitCode: 0, interrupted: false });
    add({ kind: 'started', request: 'Run the checks' });
    add({ kind: 'progress', text: 'password=private_value' });
    add({
      kind: 'command',
      itemId: 'cmd',
      command: 'npm test',
      output: 'private command output',
      status: 'completed',
      exitCode: 0,
      truncated: false,
    });
    add({ kind: 'run-ended', exitCode: 0, interrupted: false });
    add({ kind: 'report', text: 'Post-run verification', validation: 'Checks passed' });
    assert.ok(allowedRemoteRequest('GET', path));
    assert.ok(allowedRemoteRequest('POST', path));
    assert.ok((await pc.app.inject({ url: '/api/auth', headers })).json().canSummarizeRuns);
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.sessionSecret));
    for (const m of ['GET', 'POST'] as const)
      assert.equal((await request(m, seq, { authorization: 'Bearer ' + viewer })).statusCode, 403);
    assert.equal((await request()).json().status, 'idle');
    await request('POST');
    assert.equal((await settled()).status, 'failed');
    assert.equal(calls, 0);
    writeFileSync(keyFile, 'fixture-key');
    await Promise.all([request('POST'), request('POST')]);
    await release();
    const saved = await settled();
    assert.equal(saved.status, 'ready');
    assert.equal(calls, 1);
    assert.deepEqual(
      saved.evidence.map((e) => e.seq),
      [6],
    );
    assert.match(wire, /Run the checks/);
    assert.match(wire, /Post-run verification/);
    assert.match(wire, /REDACTED/);
    assert.doesNotMatch(wire, /Earlier run|private_value|private command output/);
    assert.equal(JSON.parse(wire).store, false);
    assert.doesNotMatch(JSON.stringify(JSON.parse(wire).text.format.schema), /minLength|maxLength/);
    assert.equal(pc.store.task(taskId)?.title, 'Old title');
    await pc.app.close();
    pc = await buildApp(config);
    assert.deepEqual((await request('POST')).json(), saved);
    assert.equal(calls, 1);
    add({ kind: 'review', action: 'done' });
    assert.equal((await request('POST', seq - 1)).statusCode, 409);
    valid = false;
    await request('POST');
    await release();
    assert.equal((await settled()).status, 'failed');
    valid = true;
    await request('POST');
    add({ kind: 'started', request: 'New run while generation is pending' });
    await release();
    assert.equal((await request('POST')).statusCode, 409);
    add({ kind: 'run-ended', exitCode: 0, interrupted: false });
    assert.equal((await request()).json().status, 'idle');
  } finally {
    finish?.();
    await pc.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
