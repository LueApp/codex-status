import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/stop.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, CODEX_STATUS_STOP_BROWSER: '1' },
});
process.exitCode = result.status ?? 1;
