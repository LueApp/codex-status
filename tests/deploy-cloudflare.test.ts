import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

test('production deploy supplies the OAuth pair privately and still supports inherited secrets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-status-deploy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync('wrangler.remote.jsonc', join(dir, 'wrangler.remote.jsonc'));
  writeFileSync(
    join(dir, 'npx'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args.includes('deploy')) {
  const i = args.indexOf('--secrets-file');
  if (process.env.GITHUB_CLIENT_SECRET && !args.includes('--dry-run')) {
    assert.ok(i >= 0);
    const file = args[i + 1];
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
      GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET
    });
    assert.ok(!args.join(' ').includes(process.env.GITHUB_CLIENT_SECRET));
  } else assert.equal(i, -1);
  console.log('deploy checked');
  if (process.env.FAIL_DEPLOY) process.exit(1);
}
`,
    { mode: 0o700 },
  );
  const run = (id: string, secret: string, fail = '', args: string[] = []) => {
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/deploy-cloudflare.mjs'), ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: dir + delimiter + process.env.PATH,
          TMPDIR: dir,
          CODEX_STATUS_D1_DATABASE_ID: '00000000-0000-0000-0000-000000000000',
          GITHUB_CLIENT_ID: id,
          GITHUB_CLIENT_SECRET: secret,
          FAIL_DEPLOY: fail,
        },
      },
    );
    assert.deepEqual(readdirSync(dir).sort(), ['npx', 'wrangler.remote.jsonc']);
    if (secret) assert.ok(!(result.stdout + result.stderr).includes(secret));
    return result;
  };
  assert.equal(run('fixture-id', 'fixture-secret').status, 0);
  assert.equal(run('', '').status, 0);
  assert.equal(run('fixture-id', 'fixture-secret', '', ['--dry-run']).status, 0);
  assert.match(run('', 'fixture-secret').stderr, /both GitHub OAuth build secrets/);
  const failed = run('fixture-id', 'fixture-secret', '1');
  assert.match(failed.stdout, /deploy checked/);
  assert.equal(failed.status, 1);
});
