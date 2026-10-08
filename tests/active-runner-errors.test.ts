import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Spool } from '../src/collector/spool.js';
import { Store } from '../src/server/store.js';

test(
  'App Server errors retain redacted details and distinguish retry notices from failures',
  { timeout: 20000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-status-errors-'));
    mkdirSync(join(dir, 'bin'));
    copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
    chmodSync(join(dir, 'bin', 'codex'), 0o700);
    const secret = 'fixture-private-error-secret';
    try {
      for (const [prompt, exitCode, attempts] of [
        ['COMPACT_404', 1, 1],
        ['TRANSIENT_ERROR', 0, 2],
        ['RETRY_NOTIFICATION', 0, 1],
        ['LEGACY_ERROR', 0, 1],
        ['EMPTY_ERROR', 0, 1],
      ] as const) {
        const calls = join(dir, `${prompt}.calls`);
        const spoolPath = join(dir, `${prompt}.sqlite`);
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            'src/collector/cli.ts',
            'new',
            '--cwd',
            dir,
            '--skip-git-repo-check',
            '--no-progress-instructions',
            '--prompt',
            prompt,
            '--',
            '--sandbox',
            'read-only',
          ],
          {
            env: {
              ...process.env,
              PATH: join(dir, 'bin') + ':' + process.env.PATH,
              CODEX_STATUS_FIXTURE_CWD: dir,
              CODEX_STATUS_FIXTURE_RECORD: calls,
              CODEX_STATUS_FIXTURE_SECRET: secret,
              COLLECTOR_ID: 'fixture',
              COLLECTOR_TOKEN: randomUUID(),
              SPOOL_PATH: spoolPath,
              DASHBOARD_URL: 'http://127.0.0.1:4310',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        assert.equal(code, exitCode, stderr);
        assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, attempts);
        const spool = new Spool(spoolPath);
        const store = new Store(join(dir, `${prompt}.server.sqlite`));
        try {
          const events = spool.batch();
          assert.ok(
            !JSON.stringify(events).includes(secret),
            'error details are redacted before upload',
          );
          store.ingest('fixture', events);
          const errors = events.filter((e) => e.data.kind === 'error');
          const notices = events.filter((e) => e.data.kind === 'notice');
          const task = store.task(events[0].taskId)!;
          if (prompt === 'COMPACT_404') {
            assert.equal(errors.length, 1);
            assert.match(
              errors[0].data.kind === 'error' ? errors[0].data.text : '',
              /remote compact task.*404/,
            );
            assert.equal(task.status, 'failed');
            assert.match(task.outcome ?? '', /remote compact task.*404/);
            assert.ok(
              notices.some(
                (e) => e.data.kind === 'notice' && e.data.text.includes('Upgrade Codex CLI'),
              ),
            );
            assert.ok(
              !notices.some((e) => e.data.kind === 'notice' && e.data.text.includes('Retrying')),
            );
          } else if (prompt === 'TRANSIENT_ERROR') {
            assert.equal(errors.length, 1);
            assert.equal(task.status, 'review');
            assert.ok(
              notices.some(
                (e) => e.data.kind === 'notice' && e.data.text.includes('Retrying (1/5)'),
              ),
            );
          } else if (prompt === 'RETRY_NOTIFICATION') {
            assert.equal(errors.length, 0);
            assert.ok(
              notices.some(
                (e) => e.data.kind === 'notice' && e.data.text.startsWith('Reconnecting;'),
              ),
            );
            assert.equal(task.status, 'review');
          } else {
            assert.equal(errors.length, 1);
            assert.equal(
              errors[0].data.kind === 'error' && errors[0].data.text,
              prompt === 'LEGACY_ERROR' ? 'Legacy error message' : 'Codex reported an error',
            );
          }
        } finally {
          spool.close();
          store.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
