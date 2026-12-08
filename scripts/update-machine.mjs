// Called by the verified installer on the PC where the service is installed.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const [origin, expectedPort, expectedDevice, expectedVersion] = process.argv.slice(2);
const root = process.env.CODEX_STATUS_INSTALL_ROOT;
const config = root ? join(root, 'config') : join(homedir(), '.config/codex-status');
const app = root ? join(root, 'app') : join(homedir(), '.local/lib/codex-status');
const locks = [];
function lockDatabase(path) {
  const file = resolve(app, path);
  if (!existsSync(file)) throw new Error('Cannot verify active runs in the installed database.');
  const db = new DatabaseSync(file, { timeout: 3000 });
  locks.push(db);
  // Prevent a new execution from being claimed between the idle check and restart.
  db.exec('BEGIN IMMEDIATE');
  return db;
}

try {
  const service = parseEnv(readFileSync(join(config, 'service.env'), 'utf8'));
  const collector = parseEnv(readFileSync(join(config, 'collector.env'), 'utf8'));
  if (expectedPort && String(service.PORT || 4310) !== expectedPort)
    throw new Error('The selected port does not match the installed service on this PC.');
  const db = lockDatabase(service.DB_PATH);
  if (expectedVersion) {
    const { newerVersion } = await import('../dist/shared/service-version.js');
    const installed = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version;
    const staged = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version;
    if (staged !== expectedVersion || !newerVersion(staged, installed))
      throw new Error('The published or installed version changed. Check for updates again.');
  }
  if (
    expectedDevice &&
    !db
      .prepare(
        "SELECT 1 FROM remote_control WHERE json_extract(json,'$.deviceId')=? AND json_extract(json,'$.relayUrl')=?",
      )
      .get(expectedDevice, origin)
  )
    throw new Error('This installer targets a different paired PC.');
  const activeTask = db
    .prepare(
      "SELECT 1 FROM tasks WHERE collector=? AND NOT coalesce(json_extract(json,'$.demo'),0) AND json_extract(json,'$.endedAt') IS NULL LIMIT 1",
    )
    .get(service.LOCAL_COLLECTOR_ID || 'local');
  const hasTable = (name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const activeExecution =
    hasTable('executions') &&
    db
      .prepare(
        "SELECT 1 FROM executions WHERE json_extract(json,'$.status') IN ('starting','running') LIMIT 1",
      )
      .get();
  const activeCreation =
    hasTable('coord_creations') &&
    db
      .prepare(
        "SELECT 1 FROM coord_creations WHERE state IN ('allocating','recovering','work-authorized') LIMIT 1",
      )
      .get();
  if (activeTask || activeExecution || activeCreation)
    throw new Error('Finish active runs on this PC before updating.');
  for (const path of new Set([collector.SPOOL_PATH, service.SPOOL_PATH].filter(Boolean))) {
    if (lockDatabase(path).prepare('SELECT 1 FROM runs WHERE active=1 LIMIT 1').get())
      throw new Error('Finish active collector runs on this PC before updating.');
  }
  const result = spawnSync(
    'bash',
    [fileURLToPath(new URL('install-machine.sh', import.meta.url))],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error('The machine service installer did not complete.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const db of locks) db.close();
}
