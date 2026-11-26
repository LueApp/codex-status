// Intended for the owner's Cloudflare Git build. Tests use --dry-run only.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const id = process.env.CODEX_STATUS_D1_DATABASE_ID;
if (!id || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))
  throw new Error(
    'Set CODEX_STATUS_D1_DATABASE_ID to the D1 database ID in Cloudflare Build variables.',
  );
const generated = '.wrangler.remote.generated.jsonc';
const source = readFileSync('wrangler.remote.jsonc', 'utf8');
if (!source.includes('REPLACE_WITH_CLOUDFLARE_D1_DATABASE_ID'))
  throw new Error('D1 template placeholder is missing');
writeFileSync(generated, source.replace('REPLACE_WITH_CLOUDFLARE_D1_DATABASE_ID', id), {
  mode: 0o600,
});
let secretsDir;
try {
  if (process.argv.includes('--dry-run')) {
    execFileSync(
      'npx',
      [
        'wrangler',
        'deploy',
        '--dry-run',
        '--config',
        generated,
        '--outdir',
        'artifacts/account-worker',
      ],
      { stdio: 'inherit' },
    );
  } else {
    const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET } = process.env;
    if (Boolean(GITHUB_CLIENT_ID) !== Boolean(GITHUB_CLIENT_SECRET))
      throw new Error(
        'Configure both GitHub OAuth build secrets together or inherit both from the Worker.',
      );
    const deploy = ['wrangler', 'deploy', '--config', generated];
    if (GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET) {
      secretsDir = mkdtempSync(join(tmpdir(), 'codex-status-deploy-'));
      const file = join(secretsDir, 'oauth.json');
      writeFileSync(file, JSON.stringify({ GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET }), {
        flag: 'wx',
        mode: 0o600,
      });
      deploy.push('--secrets-file', file);
    }
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'ACCOUNT_DB', '--remote', '--config', generated],
      { stdio: 'inherit' },
    );
    execFileSync('npx', deploy, { stdio: 'inherit' });
  }
} finally {
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
  rmSync(generated, { force: true });
}
