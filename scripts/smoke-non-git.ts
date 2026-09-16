import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Spool } from '../src/collector/spool.js';
import { smokeEnvironment, smokeRuntime } from './codex-smoke-env.js';

const selected = smokeEnvironment(),
  runtime = smokeRuntime(selected.env, selected.source);
const dir = mkdtempSync(join(tmpdir(), 'codex-non-git-smoke-')),
  repo = join(dir, 'repo'),
  plain = join(dir, 'plain');
mkdirSync(repo);
mkdirSync(plain);
execFileSync('git', ['init', '-q', repo]);
const spoolPath = join(dir, 'spool.sqlite'),
  spool = new Spool(spoolPath);
const env = {
  ...selected.env,
  SPOOL_PATH: spoolPath,
  COLLECTOR_ID: 'non-git-smoke',
  COLLECTOR_TOKEN: 'fixture-smoke-collector-token-000000',
  MACHINE_NAME: 'isolated-smoke',
  DASHBOARD_URL: 'http://127.0.0.1:1',
  SYNC_SESSIONS: '0',
  CAPTURE_OUTPUT: '0',
};
async function run(
  mode: 'new' | 'resume',
  cwd: string,
  prompt: string,
  thread?: string,
  skip = false,
) {
  const args = [
    resolve('dist/collector/cli.js'),
    mode,
    ...(thread ? [thread] : []),
    '--cwd',
    cwd,
    '--no-progress-instructions',
    '--',
    '--sandbox',
    'read-only',
    ...(skip ? ['--skip-git-repo-check'] : []),
  ];
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', (d) => {
    error = (error + d.toString()).slice(-8000);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const timer = setTimeout(() => child.kill('SIGTERM'), 180000);
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', resolveExit);
  });
  clearTimeout(timer);
  return { code, error };
}
try {
  const first = await run(
    'new',
    repo,
    'Reply exactly RESUME_PROBE_READY. Remember LILY-63 for the next turn. Do not use tools, plugins, skills, or inspect files.',
  );
  assert.equal(first.code, 0, 'new session failed');
  const events = spool.batch();
  const threadEvent = events.find((e) => e.data.kind === 'thread');
  assert.ok(threadEvent?.data.kind === 'thread');
  const thread = threadEvent.data.threadId,
    taskId = threadEvent.taskId;
  const before = events.at(-1)!.seq;
  const denied = await run('resume', plain, 'Do not use tools. Reply READY.', thread);
  assert.equal(denied.code, 1);
  assert.match(denied.error, /--skip-git-repo-check/);
  assert.ok(!spool.batch().some((e) => e.seq > before && e.data.kind === 'started'));
  const resumed = await run(
    'resume',
    plain,
    'Reply RESUME_PROBE_OK followed by the token I asked you to remember. Do not use tools, plugins, skills, or inspect files.',
    thread,
    true,
  );
  assert.equal(resumed.code, 0, 'explicit non-Git resume failed');
  const all = spool.batch();
  assert.ok(all.every((e) => e.taskId === taskId));
  assert.ok(
    all.some(
      (e) =>
        e.data.kind === 'progress' &&
        e.data.text.includes('RESUME_PROBE_OK') &&
        e.data.text.includes('LILY-63'),
    ),
  );
  assert.ok(
    all.some(
      (e) => e.seq > before && e.data.kind === 'started' && e.data.workingDirectory === plain,
    ),
  );
  mkdirSync('artifacts', { recursive: true });
  writeFileSync(
    'artifacts/non-git-smoke.json',
    JSON.stringify(
      {
        runtime,
        newSessionPassed: true,
        defaultGitCheckRejected: true,
        explicitNonGitResumePassed: true,
        sameSession: true,
        sandbox: 'read-only',
        bypass: false,
      },
      null,
      2,
    ),
  );
  console.log(
    'Real Codex PASS: new session, default non-Git rejection, explicit non-Git resume in the same session, read-only sandbox retained. ' +
      runtime.version +
      ' (' +
      runtime.source +
      ').',
  );
} finally {
  spool.close();
  rmSync(dir, { recursive: true, force: true });
}
