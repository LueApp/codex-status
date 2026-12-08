import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeReceipt } from './service-update.js';

const run = promisify(execFile);
const releaseOrigin = 'https://codex-status.lue-app.com';
const [version, device, relay, receipt] = process.argv.slice(2);
process.umask(0o077);
const directory = mkdtempSync(join(tmpdir(), 'codex-status-update-'));
let failure = 'Could not download the official release. Check the network connection on this PC.';
try {
  const download = async (file: string, limit: number) =>
    (
      await run(
        'curl',
        [
          '-q',
          '--proto',
          '=https',
          '-fsS',
          '--max-time',
          '30',
          '--max-filesize',
          String(limit),
          releaseOrigin + '/downloads/' + file,
        ],
        { maxBuffer: limit, encoding: 'buffer' },
      )
    ).stdout;
  const manifest = JSON.parse((await download('manifest.json', 4096)).toString());
  if (manifest.version !== version) {
    failure = 'The published version changed. Check for updates again.';
    throw new Error();
  }
  const source = await download('install.sh', 1024 * 1024);
  if (createHash('sha256').update(source).digest('hex') !== manifest.sha256) {
    failure =
      'The installer checksum did not match the official release. Check again before retrying.';
    throw new Error();
  }
  const installer = join(directory, 'install.sh');
  writeFileSync(installer, source);
  failure = 'Installation failed. Check the update service journal on this PC.';
  // The published installer verifies the runtime checksum and checks identity and idle state under lock.
  await run('bash', [installer, releaseOrigin, '--update', '', device, relay, version], {
    cwd: directory,
  });
  writeReceipt(receipt, { version, state: 'installed' });
} catch (error) {
  const stderr = String((error as { stderr?: string }).stderr ?? '');
  if (/Finish active (collector )?runs/.test(stderr))
    failure = 'Finish active runs on this PC before updating.';
  else if (stderr.includes('different paired PC'))
    failure = 'The pairing on this PC changed. Refresh the workspace.';
  else if (stderr.includes('version changed'))
    failure = 'The published or installed version changed. Check for updates again.';
  writeReceipt(receipt, { version, state: 'failed', message: failure });
  console.error(failure);
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
