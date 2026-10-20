import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ActiveSessionRpc } from '../src/collector/app-server.js';
import { runActive } from '../src/collector/active-runner.js';
import { Spool } from '../src/collector/spool.js';

test(
  'active transport rejects oversized messages and all pending requests immediately',
  {
    timeout: 10000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-active-response-'));
    writeFileSync(
      join(dir, 'codex'),
      `#!/usr/bin/env node
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === 'initialize' ? {} : { text: '界'.repeat(6 * 1024 * 1024) };
  process.stdout.write(JSON.stringify({ id: request.id, result }) + '\\n');
});
`,
      { mode: 0o700 },
    );
    const rpc = new ActiveSessionRpc();
    t.after(() => {
      rpc.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = dir + delimiter + originalPath;
      await rpc.connect();
    } finally {
      process.env.PATH = originalPath;
    }
    const results = await Promise.allSettled([
      rpc.request('thread/resume', { threadId: 'session' }),
      rpc.request('thread/read', { threadId: 'session' }),
    ]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected')
        assert.match(result.reason.message, /message exceeds the 16 MiB response limit/);
    }
    await assert.rejects(rpc.request('thread/read', {}), /disconnected/);
  },
);

test(
  'resuming execution requests metadata only and proceeds to a completed turn',
  {
    timeout: 10000,
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-active-resume-'));
    copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'codex'));
    chmodSync(join(dir, 'codex'), 0o700);
    const spool = new Spool(join(dir, 'spool.sqlite'));
    const keys = ['PATH', 'CODEX_STATUS_FIXTURE_CWD', 'CODEX_STATUS_FIXTURE_REQUIRE_EXCLUDE_TURNS'];
    const original = keys.map((key) => process.env[key]);
    try {
      process.env.PATH = dir + delimiter + process.env.PATH;
      process.env.CODEX_STATUS_FIXTURE_CWD = dir;
      process.env.CODEX_STATUS_FIXTURE_REQUIRE_EXCLUDE_TURNS = '1';
      await runActive({
        spool,
        cwd: dir,
        flags: ['--skip-git-repo-check', '--sandbox', 'read-only'],
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        prompt: 'Resume the saved session',
        data: {
          kind: 'created',
          title: 'Resume',
          objective: 'Resume',
          project: 'fixture',
          machine: 'test',
          demo: false,
        },
        redact: (s) => s,
        captureOutput: false,
        maxOutput: 4000,
        requestProgress: false,
      });
      const events = spool.batch();
      assert.ok(events.some((e) => e.data.kind === 'started'));
      assert.ok(events.some((e) => e.data.kind === 'turn-ended' && !e.data.failed));
      assert.ok(events.some((e) => e.data.kind === 'run-ended' && e.data.exitCode === 0));
      assert.ok(!events.some((e) => e.data.kind === 'error'));
    } finally {
      keys.forEach((key, i) => {
        if (original[i] === undefined) delete process.env[key];
        else process.env[key] = original[i];
      });
      spool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
