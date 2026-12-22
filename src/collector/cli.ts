import { parseArgs } from 'node:util';
import { hostname } from 'node:os';
import { basename, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionOwned, Spool, SpoolFull } from './spool.js';
import { Delivery } from './delivery.js';
import { configuredRedactor, sanitize } from './redact.js';
import { resumeMetadata } from './exec-runner.js';
import { runActive } from './active-runner.js';
import { SessionCatalog } from './catalog.js';
import { historyJobSchema } from '../shared/sessions.js';
import { modelIdSchema, effortSchema, serviceTierSchema } from '../shared/models.js';
import { workingDirectory, DirectoryError } from './working-directory.js';
import { promptTitle } from '../shared/titles.js';

const maxPrompt = 256 * 1024;

// The launcher may still be writing when the child opens the nonblocking pipe.
// Wait for EOF and decode once, even when a character spans two chunks.
async function pipedPrompt() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxPrompt) throw new Error('Prompt exceeds 256 KiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function main() {
  process.umask(0o077);
  const command = process.argv[2];
  if (!['daemon', 'new', 'resume', 'run', 'report', 'status', 'retry-delivery'].includes(command)) {
    console.log(
      'Usage: npm run collector -- new --prompt-file FILE [--title TITLE] -- [exec flags] | resume SESSION_ID --prompt-file FILE -- [exec flags] | daemon | status | retry-delivery --task ID --hold BATCH_ID | report --task ID --text TEXT. run is an alias for new; --prompt TEXT or piped stdin can replace --prompt-file. Plan/progress instructions are included by default; --no-progress-instructions disables them for a run.',
    );
    return;
  }
  const argv = process.argv.slice(3),
    sep = argv.indexOf('--');
  const codexFlags = sep < 0 ? [] : argv.slice(sep + 1);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    args: sep < 0 ? argv : argv.slice(0, sep),
    options: {
      title: { type: 'string' },
      objective: { type: 'string' },
      project: { type: 'string' },
      cwd: { type: 'string', short: 'C' },
      prompt: { type: 'string' },
      model: { type: 'string', short: 'm' },
      'reasoning-effort': { type: 'string' },
      'service-tier': { type: 'string' },
      'dangerously-bypass-approvals-and-sandbox': { type: 'boolean' },
      'skip-git-repo-check': { type: 'boolean' },
      'prompt-file': { type: 'string' },
      'no-progress-instructions': { type: 'boolean' },
      task: { type: 'string' },
      hold: { type: 'string' },
      text: { type: 'string' },
      status: { type: 'string' },
      validation: { type: 'string' },
      stage: { type: 'string' },
    },
  });
  if (command === 'resume' ? positionals.length !== 1 : positionals.length !== 0)
    throw new Error(
      'Resume requires exactly one Codex session ID; other commands take named options',
    );
  if (values['dangerously-bypass-approvals-and-sandbox'])
    codexFlags.push('--dangerously-bypass-approvals-and-sandbox');
  if (values['skip-git-repo-check']) codexFlags.push('--skip-git-repo-check');
  if (values.model) codexFlags.push('--model', modelIdSchema.parse(values.model));
  if (values['service-tier'])
    codexFlags.push(
      '-c',
      `service_tier=${JSON.stringify(serviceTierSchema.parse(values['service-tier']))}`,
    );
  if (values['reasoning-effort'])
    codexFlags.push(
      '-c',
      `model_reasoning_effort=${JSON.stringify(effortSchema.parse(values['reasoning-effort']))}`,
    );
  const redact = configuredRedactor();
  const spool = new Spool(resolve(process.env.SPOOL_PATH ?? './data/collector.sqlite'));
  const machine = redact(process.env.MACHINE_NAME ?? hostname()).slice(0, 500);
  const collectorId = process.env.COLLECTOR_ID ?? '';
  const delivery = new Delivery(spool, {
    url: process.env.DASHBOARD_URL ?? 'http://127.0.0.1:4310',
    id: collectorId,
    token: process.env.COLLECTOR_TOKEN ?? '',
    machine,
    cfClientId: process.env.CF_ACCESS_CLIENT_ID,
    cfClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  });
  try {
    if (command === 'status') {
      console.log(JSON.stringify({ ...spool.stats(), holds: spool.holds(collectorId) }));
      return;
    }
    if (command === 'retry-delivery') {
      if (!values.task || !values.hold || !spool.retry(collectorId, values.task, values.hold)) {
        console.error(
          'Select a current delivery hold using --task and --hold from collector status.',
        );
        process.exitCode = 1;
        return;
      }
      console.log('Delivery retry queued. The daemon will resend the original events.');
      return;
    }
    if (command === 'report') {
      if (!values.task || !values.text) throw new Error('Provide --task and --text');
      if (values.status && !['running', 'needs_input', 'completed'].includes(values.status))
        throw new Error('Invalid report status');
      spool.enqueue(
        values.task,
        sanitize(
          {
            kind: 'report',
            text: values.text,
            status: values.status as 'running' | 'needs_input' | 'completed' | undefined,
            validation: values.validation,
            stage: values.stage,
          },
          redact,
        ),
      );
      console.log('Local report queued. It records your assessment; it does not control Codex.');
      return;
    }
    if (command === 'daemon') {
      const catalog =
        process.env.SYNC_SESSIONS === '0'
          ? null
          : new SessionCatalog(machine, redact, undefined, spool);
      let stopping = false,
        failures = 0,
        heartbeatAt = 0,
        catalogAt = 0,
        historyAt = 0;
      let catalogBusy = false;
      let background: Promise<void> | null = null;
      const syncCatalog = async () => {
        if (!catalog || catalogBusy) return;
        catalogBusy = true;
        try {
          for await (const page of catalog.scan()) {
            if (stopping) break;
            await delivery.post('/api/ingest/sessions', page);
          }
        } catch {
          console.error('Session catalog sync unavailable; existing saved entries remain visible.');
          catalog.close();
        } finally {
          catalogBusy = false;
        }
      };
      const readHistory = async () => {
        if (!catalog || catalogBusy) return;
        catalogBusy = true;
        try {
          const body = (await (await delivery.post('/api/ingest/history/poll', {})).json()) as {
            jobs: unknown[];
          };
          for (const value of body.jobs) {
            if (stopping) break;
            const job = historyJobSchema.parse(value);
            let page = null,
              error = null;
            try {
              page = await catalog.history(
                job.sessionId,
                job.cursor,
                process.env.CAPTURE_OUTPUT === '1',
                Math.min(8000, Number(process.env.MAX_OUTPUT_CHARS ?? 4000)),
              );
            } catch (cause) {
              error =
                cause instanceof Error ? cause.message.slice(0, 500) : 'Stored history unavailable';
            }
            await delivery.post('/api/ingest/history/result', { id: job.id, page, error });
          }
        } catch {
          /* Unacknowledged history jobs become eligible for retry after their lease. */
        } finally {
          catalogBusy = false;
        }
      };
      for (const signal of ['SIGINT', 'SIGTERM'])
        process.once(signal, () => {
          stopping = true;
        });
      console.log('Collector running; outbound delivery and heartbeats enabled.');
      let full = false;
      while (!stopping) {
        try {
          try {
            spool.recover();
            full = false;
          } catch (error) {
            // Protected backlog can prevent recording a lost lease. Keep
            // draining deliverable rows so recovery can make room.
            if (!(error instanceof SpoolFull)) throw error;
            if (!full) console.error('Collector spool full. Check delivery holds on this machine.');
            full = true;
          }
          if (Date.now() >= heartbeatAt) {
            await delivery.heartbeat();
            heartbeatAt = Date.now() + 10000;
          }
          const sent = await delivery.flush();
          if (failures) console.log('Backend connection restored.');
          failures = 0;
          if (catalog && Date.now() >= catalogAt && !catalogBusy) {
            catalogAt = Date.now() + 60000;
            background = syncCatalog();
          }
          if (catalog && Date.now() >= historyAt && !catalogBusy) {
            historyAt = Date.now() + 3000;
            background = readHistory();
          }
          await delay(sent ? 20 : 1000);
        } catch {
          if (!failures)
            console.error(
              'Backend delivery unavailable. Events remain queued locally; check connection and authentication.',
            );
          failures++;
          // Heartbeats have their own schedule and never stand in for task activity.
          await delay(Math.min(10000, 500 * 2 ** Math.min(failures, 5)) + Math.random() * 500);
        }
      }
      catalog?.close();
      await background;
      return;
    }
    if (values.prompt !== undefined && values['prompt-file'])
      throw new Error('Choose one prompt source');
    if (!values.prompt && !values['prompt-file'] && process.stdin.isTTY)
      throw new Error('Provide --prompt, --prompt-file, or piped stdin');
    const prompt =
      values.prompt ??
      (values['prompt-file']
        ? readFileSync(resolve(values['prompt-file']), 'utf8')
        : await pipedPrompt());
    if (!prompt.trim() || Buffer.byteLength(prompt) > maxPrompt)
      throw new Error('Provide a nonempty prompt up to 256 KiB');
    const session =
      command === 'resume'
        ? await resumeMetadata(
            positionals[0],
            resolve(process.env.SPOOL_PATH ?? './data/collector.sqlite'),
          ).catch(() => {
            throw new DirectoryError(
              'Cannot resolve the exact saved Codex thread on this machine. Check its native ID and original directory.',
            );
          })
        : null;
    const cwd = await workingDirectory(values.cwd ?? session?.cwd ?? process.cwd(), true);
    if (process.env.CODEX_STATUS_DOT_PERMISSION === 'standalone' && session && session.cwd !== cwd)
      throw new DirectoryError('The session directory changed. Refresh the saved laptop sessions.');
    await runActive({
      spool,
      cwd,
      flags: codexFlags,
      sessionId: session?.id,
      prompt,
      requestProgress:
        !values['no-progress-instructions'] && process.env.CODEX_STATUS_PROGRESS !== '0',
      redact,
      data: {
        kind: 'created',
        title: (
          redact(values.title?.trim() || session?.title || '') ||
          promptTitle(redact(prompt)) ||
          'Codex task'
        ).slice(0, 500),
        objective: values.objective ?? 'Objective not provided',
        project: values.project ?? basename(cwd),
        machine,
        demo: false,
      },
      captureOutput: process.env.CAPTURE_OUTPUT === '1',
      maxOutput: Math.min(8000, Math.max(0, Number(process.env.MAX_OUTPUT_CHARS ?? 4000))),
    });
  } finally {
    spool.close();
  }
}
main().catch((error) => {
  if (error instanceof SessionOwned && process.env.CODEX_STATUS_ASSIGNED_GROUP) {
    process.exitCode = 75;
    return;
  }
  if (error instanceof DirectoryError || error instanceof SpoolFull) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  console.error(
    'Collector stopped: check arguments, configuration, redaction rules and local storage. No credentials were logged.',
  );
  process.exitCode = 1;
});
