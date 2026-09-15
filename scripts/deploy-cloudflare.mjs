// Intended for the owner's Cloudflare Git build. Tests use --dry-run only.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'ACCOUNT_DB', '--remote', '--config', generated],
      { stdio: 'inherit' },
    );
    execFileSync('npx', ['wrangler', 'deploy', '--config', generated], { stdio: 'inherit' });
  }
} finally {
  rmSync(generated, { force: true });
}
