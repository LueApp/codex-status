import {
  mkdtempSync,
  mkdirSync,
  cpSync,
  readFileSync,
  writeFileSync,
  rmSync,
  createReadStream,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = process.cwd(),
  out = resolve('site-dist'),
  stage = mkdtempSync(join(tmpdir(), 'codex-status-distribution-'));
try {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'downloads'), { recursive: true });
  cpSync('web-dist', out, { recursive: true });
  cpSync('docs/guide.html', join(out, 'guide.html'));
  cpSync('docs/guide.css', join(out, 'guide.css'));
  for (const name of ['package.json', 'package-lock.json']) cpSync(name, join(stage, name));
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage,
    stdio: 'pipe',
  });
  cpSync('dist', join(stage, 'dist'), { recursive: true });
  cpSync('web-dist', join(stage, 'web-dist'), { recursive: true });
  cpSync('native-dist', join(stage, 'native-dist'), { recursive: true });
  mkdirSync(join(stage, 'scripts'));
  for (const name of [
    'configure-machine.mjs',
    'install-machine.sh',
    'update-machine.mjs',
    'codex-status-coordinate.mjs',
    'codex-status-report.mjs',
  ])
    cpSync(join('scripts', name), join(stage, 'scripts', name));
  const archivePath = join(out, 'downloads', 'runtime.tar.gz');
  execFileSync(
    'tar',
    [
      '-czf',
      archivePath,
      'dist',
      'web-dist',
      'native-dist',
      'node_modules',
      'scripts',
      'package.json',
      'package-lock.json',
    ],
    { cwd: stage, stdio: 'pipe' },
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
  const runtimeHash = hash.digest('hex');
  const source = `#!/usr/bin/env bash
# Codex Status: checksummed Linux user-service installer. No sudo.
# Website/port/pairing-hash arguments contain no dashboard or Codex credentials.
# CODEX_STATUS_ARGUMENTS
set -euo pipefail
umask 077
install_tmp="$(mktemp -d)"
trap 'rm -rf "$install_tmp"' EXIT
command -v curl >/dev/null || { echo 'Install curl first.' >&2; exit 1; }
curl -q --connect-timeout 15 --max-time 300 --noproxy "\${NO_PROXY:-\${no_proxy:-}},127.0.0.1,localhost,::1" -fsS "\${1:?Website origin is required}/downloads/runtime.tar.gz" -o "$install_tmp/runtime.tar.gz"
printf '%s  %s\\n' '${runtimeHash}' "$install_tmp/runtime.tar.gz" | sha256sum -c -
tar -xzf "$install_tmp/runtime.tar.gz" -C "$install_tmp"
if [[ "\${2:-}" == --update ]]; then
  node "$install_tmp/scripts/update-machine.mjs" "\${5:-$1}" "\${3:-}" "\${4:-}" "\${6:-}"
else
  bash "$install_tmp/scripts/install-machine.sh" "\${1:-}" "\${2:-}" "\${3:-}"
fi
`;
  writeFileSync(join(out, 'downloads', 'install.sh'), source);
  writeFileSync(
    join(out, 'downloads', 'manifest.json'),
    JSON.stringify(
      {
        version: JSON.parse(readFileSync('package.json', 'utf8')).version,
        sha256: createHash('sha256').update(source).digest('hex'),
        runtimeSha256: runtimeHash,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(out, '_headers'),
    `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:* https:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'\n/downloads/*\n  Cache-Control: no-cache\n`,
  );
  console.log(
    `Static website and checksummed installer and runtime archive built in site-dist/ (${Math.round(statSync(archivePath).size / 1024)} KiB runtime).`,
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
