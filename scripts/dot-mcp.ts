import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { fixture } from './dot-mcp/demo.js';
import { Events, hash } from '../src/server/dot/events.js';
import { adapter } from '../src/server/dot/server.js';
import { reference, StatusSource } from '../src/server/dot/status.js';

process.umask(0o077);
const help = `node --import tsx scripts/dot-mcp.ts demo [--port 43127]
node --import tsx scripts/dot-mcp.ts block
node --import tsx scripts/dot-mcp.ts serve --db /absolute/dashboard.sqlite --group UUID --project alias [--events] [--port 43127]
See docs/dot-mcp.md. Demo and block only use a private synthetic database.`;

async function main() {
  const {
    values: v,
    positionals: [cmd, extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      group: { type: 'string' },
      project: { type: 'string' },
      port: { type: 'string', default: '43127' },
      events: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (v.help || !cmd) {
    console.info(help);
    return;
  }
  const live = cmd === 'serve';
  if (
    extra ||
    (!live && (!['demo', 'block'].includes(cmd) || v.db || v.group || v.project || v.events))
  )
    throw Error('Usage');
  const group = live ? z.uuid().parse(v.group) : 'sandbox';
  const project = live ? reference.parse(v.project) : 'demo';
  const port = z.coerce.number().int().min(1024).max(65535).parse(v.port);
  if (live && (!v.db || !isAbsolute(v.db))) throw Error('Provide an absolute dashboard path');
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  if (!isAbsolute(state)) throw Error('Use an absolute state directory');
  const dir = join(
    state,
    'codex-status/dot-mcp',
    live ? hash(group, project, realpathSync(v.db!)) : 'demo',
  );
  mkdirSync(dir, { mode: 0o700, recursive: true });
  function checkPrivate(path: string, directory = false) {
    const s = lstatSync(path);
    if (
      s.uid !== process.getuid!() ||
      s.mode & 0o077 ||
      !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1)
    )
      throw Error('Unsafe adapter state permissions');
  }
  checkPrivate(dir, true);
  const path = live ? realpathSync(v.db!) : join(dir, 'demo.sqlite');
  if (!live) {
    if (existsSync(path)) checkPrivate(path);
    fixture(path, cmd === 'block');
    if (cmd === 'block') return;
  }
  const source = new StatusSource(path, group, project);
  if (!source.status()) throw Error('Check group and source');
  const key = join(dir, 'client.key'),
    db = join(dir, 'subscriptions.sqlite');
  if (!existsSync(key))
    writeFileSync(key, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
  checkPrivate(key);
  if (existsSync(db)) checkPrivate(db);
  const token = readFileSync(key, 'utf8');
  const events =
    !live || v.events ? new Events(source, db, hash(path, group, project, token)) : undefined;
  const app = adapter(source, token, events);
  const address = await app.listen({ host: '127.0.0.1', port });
  console.info(
    `${address}/mcp · ${project} · ${events ? 'status + events' : 'status only'}\nX-Internal-Auth: file:${key}`,
  );
  let tick: Promise<void> | undefined;
  const poll = events
    ? setInterval(() => {
        if (!tick)
          tick = events
            .tick()
            .catch(() => console.error('Delivery check failed'))
            .finally(() => {
              tick = undefined;
            });
      }, 2000)
    : undefined;
  async function stop() {
    clearInterval(poll);
    await app.close();
    await tick;
    events?.close();
    source.close();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch((e) => {
  console.error(
    'Could not start adapter.',
    e instanceof z.ZodError ? 'Invalid arguments' : e.code || e.message,
    help,
  );
  process.exitCode = 1;
});
